"use server";

import { randomBytes, randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";

import {
  financeGranteeNewDeviceEmail,
  financeNewDeviceEmail,
  financeShareEmail,
} from "@/lib/email/finance-email";
import type { RenderedEmail } from "@/lib/email/booking-emails";
import { sendEmail } from "@/lib/email/resend";
import { encryptedSize } from "@/lib/personal-finance/file-crypto";
import {
  deviceHash,
  encryptName,
  newDek,
  sealShare,
  wrapDek,
} from "@/lib/personal-finance/keys";
import {
  FINANCE_BUCKET,
  FINANCE_PATH,
  MAX_FINANCE_BYTES,
  financeMimeFromName,
  financeSectionLabel,
  isFinanceSection,
  type FinanceSection,
} from "@/lib/personal-finance/shared";
import {
  DEVICE_COOKIE,
  DOCUMENT_COLUMNS,
  REFUSAL_MESSAGES,
  loadShares,
  mayDecrypt,
  openVault,
  openVaultForDevice,
  unlockDocument,
  type DocumentRow,
  type Vault,
} from "@/lib/personal-finance/vault";

// Logging rule for this file: ids and error codes only. Never a file name, a
// key, or a request payload.

type Failure = { ok: false; message: string };
type ActionResult = { ok: true } | Failure;

/** Same as the trust vault: long enough to load, short enough not to linger. */
const OPEN_URL_TTL_SECONDS = 60 * 5;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function requireVault(): Promise<{ ok: true; vault: Vault } | Failure> {
  const opened = await openVault();
  if (!opened.ok) return { ok: false, message: REFUSAL_MESSAGES[opened.reason] };
  return opened;
}

// ── Notices ─────────────────────────────────────────────────────────────────

async function financeUrl(): Promise<string> {
  const configured = process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, "");
  if (configured) return `${configured}${FINANCE_PATH}`;
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host");
  return `${h.get("x-forwarded-proto") ?? "https"}://${host}${FINANCE_PATH}`;
}

/** Best effort, like every email here. The audit log is the record. */
async function notify(to: string | undefined, email: RenderedEmail) {
  if (!to) return;
  const result = await sendEmail({ to: [to], ...email });
  if (!result.ok && !result.skipped) {
    console.error("[finance] a notice could not be sent");
  }
}

/** The Auth sign-in address. profiles.email is not used: members can edit it. */
async function ownEmail(vault: Vault): Promise<string | undefined> {
  const { data } = await vault.supabase.auth.getUser();
  return data.user?.email;
}

async function nameOf(vault: Vault, profileId: string): Promise<string | null> {
  const { data } = await vault.supabase
    .from("profiles")
    .select("full_name, email")
    .eq("id", profileId)
    .maybeSingle<{ full_name: string | null; email: string }>();
  return data ? data.full_name?.trim() || data.email : null;
}

// ── Devices ─────────────────────────────────────────────────────────────────

/**
 * Announce this browser: remember it, log it, and email the person (and
 * anyone who shares their finances with them). The page shows nothing until
 * this has happened.
 */
export async function registerFinanceDevice(): Promise<ActionResult> {
  const opened = await openVaultForDevice();
  if (!opened.ok) return { ok: false, message: REFUSAL_MESSAGES[opened.reason] };
  const { vault } = opened;

  const jar = await cookies();
  const existing = jar.get(DEVICE_COOKIE)?.value;
  const token =
    existing && /^[\w-]{43}$/.test(existing)
      ? existing
      : randomBytes(32).toString("base64url");

  const { data, error } = await vault.supabase.rpc(
    "register_personal_finance_device",
    { p_device_hash: deviceHash(vault.ring.current, vault.userId, token) },
  );
  if (error) {
    console.error("[finance] device registration failed", error.code);
    return { ok: false, message: "We couldn't open your finances. Please try again." };
  }

  jar.set(DEVICE_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: FINANCE_PATH,
    maxAge: 60 * 60 * 24 * 400,
  });

  const result = data as { is_new: boolean; owner_emails: string[] };
  if (result.is_new) {
    const url = await financeUrl();
    await notify(await ownEmail(vault), financeNewDeviceEmail({ url }));
    if (result.owner_emails.length > 0) {
      const granteeName =
        (await nameOf(vault, vault.userId)) ?? "Someone you share with";
      for (const to of result.owner_emails) {
        await notify(to, financeGranteeNewDeviceEmail({ granteeName, url }));
      }
    }
  }

  revalidatePath(FINANCE_PATH);
  return { ok: true };
}

// ── Upload ──────────────────────────────────────────────────────────────────

/** Rows whose file never arrived: tidy them, and any stray object, after a day. */
async function clearAbandonedUploads(vault: Vault) {
  const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data } = await vault.supabase
    .from("personal_finance_documents")
    .select("id, storage_path")
    .eq("owner_id", vault.userId)
    .is("uploaded_at", null)
    .lt("created_at", dayAgo)
    .returns<{ id: string; storage_path: string }[]>();
  if (!data?.length) return;
  const { error } = await vault.supabase.storage
    .from(FINANCE_BUCKET)
    .remove(data.map((d) => d.storage_path));
  if (error) return; // The rows stay, so the next upload tries again.
  await vault.supabase
    .from("personal_finance_documents")
    .delete()
    .in("id", data.map((d) => d.id))
    .is("uploaded_at", null);
}

export type BeginUploadResult =
  | { ok: true; documentId: string; storagePath: string; dek: string }
  | Failure;

/**
 * Step 1 of 2. Make the document's row and its data key, and hand the key to
 * the owner's browser, which encrypts the file and sends it straight to
 * Storage. Only the wrapped key is stored.
 */
export async function beginFinanceUpload(input: {
  section: FinanceSection;
  name: string;
  sizeBytes: number;
  replacesId?: string;
}): Promise<BeginUploadResult> {
  const gate = await requireVault();
  if (!gate.ok) return gate;
  const { vault } = gate;
  if (vault.isGuest) {
    return { ok: false, message: "Guests can view shared finances, but not add to them." };
  }

  const name = String(input.name).trim().slice(0, 300);
  const mime = financeMimeFromName(name);
  if (!isFinanceSection(input.section) || !name) {
    return { ok: false, message: "That file couldn't be added." };
  }
  if (!mime) {
    return {
      ok: false,
      message: "Only PDFs, photos, and Word, Excel or CSV files can be added.",
    };
  }
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes <= 0) {
    return { ok: false, message: "That file is empty." };
  }
  if (input.sizeBytes > MAX_FINANCE_BYTES) {
    return { ok: false, message: "That file is too large." };
  }
  if (input.replacesId !== undefined && !UUID.test(input.replacesId)) {
    return { ok: false, message: "That document couldn't be found." };
  }

  await clearAbandonedUploads(vault);

  const id = randomUUID();
  const storagePath = randomUUID();
  const dek = newDek();
  const { error } = await vault.supabase
    .from("personal_finance_documents")
    .insert({
      id,
      owner_id: vault.userId,
      section: input.section,
      name_ciphertext: encryptName(dek, name, id),
      wrapped_dek: wrapDek(vault.ring.current, dek, {
        id,
        ownerId: vault.userId,
        section: input.section,
      }),
      kek_version: vault.ring.current.version,
      storage_path: storagePath,
      mime_type: mime,
      size_bytes: input.sizeBytes,
      replaces_id: input.replacesId ?? null,
    });
  if (error) {
    console.error("[finance] could not start an upload", error.code);
    return { ok: false, message: "We couldn't add that file. Please try again." };
  }
  return { ok: true, documentId: id, storagePath, dek: dek.toString("base64") };
}

/**
 * Step 2 of 2. Check that the whole encrypted file arrived, then finish it.
 * Finishing, retiring a replaced version and the audit row are one database
 * transaction.
 */
export async function finishFinanceUpload(documentId: string): Promise<ActionResult> {
  const gate = await requireVault();
  if (!gate.ok) return gate;
  const { supabase, userId } = gate.vault;

  const { data: doc } = await supabase
    .from("personal_finance_documents")
    .select("id, storage_path, size_bytes")
    .eq("id", documentId)
    .eq("owner_id", userId)
    .is("uploaded_at", null)
    .maybeSingle<{ id: string; storage_path: string; size_bytes: number }>();
  if (!doc) return { ok: false, message: "That upload couldn't be found." };

  const { data: info } = await supabase.storage
    .from(FINANCE_BUCKET)
    .info(doc.storage_path);
  if (info?.size !== encryptedSize(doc.size_bytes)) {
    return {
      ok: false,
      message: "The file didn't arrive in one piece. Please add it again.",
    };
  }

  const { error } = await supabase.rpc("finish_personal_finance_upload", {
    p_document_id: doc.id,
  });
  if (error) {
    console.error("[finance] could not finish an upload", error.code);
    return { ok: false, message: "We couldn't add that file. Please try again." };
  }
  revalidatePath(FINANCE_PATH);
  return { ok: true };
}

// ── Open ────────────────────────────────────────────────────────────────────

export type OpenDocumentResult =
  | { ok: true; url: string; dek: string; name: string; mime: string }
  | Failure;

/**
 * Hand over one document: a five-minute link to the encrypted file, and the
 * key to it. The view is logged first, and an open that can't be logged
 * doesn't happen.
 */
export async function openFinanceDocument(
  documentId: string,
): Promise<OpenDocumentResult> {
  const gate = await requireVault();
  if (!gate.ok) return gate;
  const { vault } = gate;

  const [{ data: row }, shares] = await Promise.all([
    vault.supabase
      .from("personal_finance_documents")
      .select(DOCUMENT_COLUMNS)
      .eq("id", documentId)
      .not("uploaded_at", "is", null)
      .maybeSingle<DocumentRow>(),
    loadShares(vault),
  ]);
  if (!row || !mayDecrypt(vault, shares, row.owner_id, row.section)) {
    return { ok: false, message: "That document couldn't be found." };
  }

  let unlocked: ReturnType<typeof unlockDocument>;
  try {
    unlocked = unlockDocument(vault.ring, row);
  } catch {
    console.error(`[finance] document ${row.id} can't be unlocked`);
    return { ok: false, message: "We couldn't unlock that document." };
  }

  const { error: auditError } = await vault.supabase
    .from("personal_finance_events")
    .insert({
      owner_id: row.owner_id,
      actor_id: vault.userId,
      event: "viewed",
      document_id: row.id,
      section: row.section,
    });
  if (auditError) {
    console.error("[finance] could not log a view", auditError.code);
    return {
      ok: false,
      message:
        "We couldn't record this view, so the document wasn't opened. Please try again.",
    };
  }

  const { data: signed } = await vault.supabase.storage
    .from(FINANCE_BUCKET)
    .createSignedUrl(row.storage_path, OPEN_URL_TTL_SECONDS);
  if (!signed?.signedUrl) {
    return { ok: false, message: "We couldn't open that document. Please try again." };
  }
  return {
    ok: true,
    url: signed.signedUrl,
    dek: unlocked.dek.toString("base64"),
    name: unlocked.name,
    mime: row.mime_type,
  };
}

// ── Remove ──────────────────────────────────────────────────────────────────

/**
 * Remove a document for good. The stored file goes first, so a failure leaves
 * a visible row to retry. Deleting the row destroys the only copy of its key
 * and logs the removal in the same transaction.
 */
export async function deleteFinanceDocument(documentId: string): Promise<ActionResult> {
  const gate = await requireVault();
  if (!gate.ok) return gate;
  const { supabase, userId } = gate.vault;

  const { data: doc } = await supabase
    .from("personal_finance_documents")
    .select("id, storage_path")
    .eq("id", documentId)
    .eq("owner_id", userId)
    .maybeSingle<{ id: string; storage_path: string }>();
  if (!doc) return { ok: false, message: "That document couldn't be found." };

  // An empty result means "already gone" or "not allowed", which look the
  // same here, so look for the object before trusting it.
  const bucket = supabase.storage.from(FINANCE_BUCKET);
  const { data: removed, error: removeError } = await bucket.remove([doc.storage_path]);
  if (removeError || !removed?.length) {
    const { data: listing, error: listError } = await bucket.list("", {
      limit: 1,
      search: doc.storage_path,
    });
    if (listError || listing.some((o) => o.name === doc.storage_path)) {
      return {
        ok: false,
        message:
          "We couldn't remove the stored file, so nothing was deleted. Please try again.",
      };
    }
  }

  const { data: gone, error } = await supabase
    .from("personal_finance_documents")
    .delete()
    .eq("id", doc.id)
    .select("id");
  if (error || !gone?.length) {
    return {
      ok: false,
      message: "The file was removed but its record wasn't. Please try again.",
    };
  }
  revalidatePath(FINANCE_PATH);
  return { ok: true };
}

// ── Shares ──────────────────────────────────────────────────────────────────

export async function addFinanceShare(
  granteeId: string,
  section: FinanceSection | null,
): Promise<ActionResult> {
  const gate = await requireVault();
  if (!gate.ok) return gate;
  const { vault } = gate;
  if (section !== null && !isFinanceSection(section)) {
    return { ok: false, message: "Choose what to share." };
  }
  if (granteeId === vault.userId) {
    return { ok: false, message: "These are already yours." };
  }
  const granteeName = await nameOf(vault, granteeId);
  if (!granteeName) return { ok: false, message: "That person couldn't be found." };

  const { error } = await vault.supabase.from("personal_finance_shares").insert({
    owner_id: vault.userId,
    grantee_id: granteeId,
    section,
    seal: sealShare(vault.ring.current, {
      ownerId: vault.userId,
      granteeId,
      section,
    }),
    kek_version: vault.ring.current.version,
  });
  if (error?.code === "23505") {
    return { ok: false, message: `That's already shared with ${granteeName}.` };
  }
  if (error) {
    console.error("[finance] could not add a share", error.code);
    return { ok: false, message: "We couldn't share that. Please try again." };
  }

  await notify(
    await ownEmail(vault),
    financeShareEmail({
      change: "added",
      granteeName,
      sectionLabel: section && financeSectionLabel(section),
      url: await financeUrl(),
    }),
  );
  revalidatePath(FINANCE_PATH);
  return { ok: true };
}

export async function removeFinanceShare(shareId: string): Promise<ActionResult> {
  const gate = await requireVault();
  if (!gate.ok) return gate;
  const { vault } = gate;

  const { data, error } = await vault.supabase
    .from("personal_finance_shares")
    .delete()
    .eq("id", shareId)
    .eq("owner_id", vault.userId)
    .select("grantee_id, section")
    .returns<{ grantee_id: string; section: string | null }[]>();
  if (error) {
    console.error("[finance] could not remove a share", error.code);
    return { ok: false, message: "We couldn't remove that access. Please try again." };
  }
  // Already gone is done.
  const share = data[0];
  if (share) {
    await notify(
      await ownEmail(vault),
      financeShareEmail({
        change: "revoked",
        granteeName: (await nameOf(vault, share.grantee_id)) ?? "Someone",
        sectionLabel: share.section && financeSectionLabel(share.section),
        url: await financeUrl(),
      }),
    );
  }
  revalidatePath(FINANCE_PATH);
  return { ok: true };
}
