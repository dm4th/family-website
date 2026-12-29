// The My Finances gate and reads (PRD 42). SERVER ONLY.
//
// Every page render and server action goes through openVault(). RLS is what
// keeps other people out; this adds the two things only the server can check:
// that it holds the master key, and that this browser has been announced.

import { cookies } from "next/headers";

import { isStrongSession } from "@/lib/auth/strong-session-server";
import { resolveViewer } from "@/lib/guest";
import { createClient } from "@/lib/supabase/server";
import type { FinanceEventKind } from "@/lib/db/schema";
import {
  decryptName,
  deviceHash,
  isShareSealed,
  loadKekRing,
  unwrapDek,
  type KekRing,
} from "./keys";
import { checkBrowser } from "./notices";
import type { FinanceSection } from "./shared";

export const DEVICE_COOKIE = "finance_device";

export type Vault = {
  supabase: Awaited<ReturnType<typeof createClient>>;
  ring: KekRing;
  userId: string;
  /** Guests can be shared with, but have no vault of their own. */
  isGuest: boolean;
};

export type VaultRefusal = "signed-out" | "no-key" | "not-strong" | "new-device";

export const REFUSAL_MESSAGES: Record<VaultRefusal, string> = {
  "signed-out": "Please sign in and try again.",
  "no-key": "My Finances isn't set up on this copy of the site.",
  "not-strong": "Please reload the page and confirm it's you.",
  "new-device": "Please reload the page and try again.",
};

/** Everything except the device check, which registration itself needs to skip. */
export async function openVaultForDevice(): Promise<
  { ok: true; vault: Vault } | { ok: false; reason: VaultRefusal }
> {
  const viewer = await resolveViewer();
  if (!viewer) return { ok: false, reason: "signed-out" };
  const ring = loadKekRing();
  if (!ring) return { ok: false, reason: "no-key" };
  if (!(await isStrongSession())) return { ok: false, reason: "not-strong" };
  return {
    ok: true,
    vault: {
      supabase: await createClient(),
      ring,
      userId: viewer.userId,
      isGuest: viewer.isGuest,
    },
  };
}

export async function openVault(): Promise<
  { ok: true; vault: Vault } | { ok: false; reason: VaultRefusal }
> {
  const opened = await openVaultForDevice();
  if (!opened.ok) return opened;

  // Nothing is decrypted for a browser that isn't in the log, and an email
  // about it that hasn't gone out yet is tried again here.
  const { vault } = opened;
  const cookie = (await cookies()).get(DEVICE_COOKIE)?.value;
  const known =
    cookie &&
    (await checkBrowser(vault, deviceHash(vault.ring.current, vault.userId, cookie)));
  if (!known) return { ok: false, reason: "new-device" };
  return opened;
}

// ── Reads ───────────────────────────────────────────────────────────────────

export type ShareRow = {
  id: string;
  owner_id: string;
  grantee_id: string;
  section: FinanceSection | null;
  seal: string;
  kek_version: number;
};

/** The shares the caller can see (made or received) whose seals check out. */
export async function loadShares(vault: Vault): Promise<ShareRow[]> {
  const { data, error } = await vault.supabase
    .from("personal_finance_shares")
    .select("id, owner_id, grantee_id, section, seal, kek_version")
    .order("created_at")
    .returns<ShareRow[]>();
  if (error) throw new Error("could not load finance shares");
  return data.filter((s) => {
    const ok = isShareSealed(
      vault.ring,
      { ownerId: s.owner_id, granteeId: s.grantee_id, section: s.section },
      s.seal,
      s.kek_version,
    );
    // Either a bad rotation or a row nobody made through the site.
    if (!ok) console.error(`[finance] share ${s.id} has a bad seal`);
    return ok;
  });
}

/** May the caller's server decrypt this section of this person's vault? */
export function mayDecrypt(
  vault: Vault,
  shares: ShareRow[],
  ownerId: string,
  section: string,
): boolean {
  if (ownerId === vault.userId) return true;
  return shares.some(
    (s) =>
      s.owner_id === ownerId &&
      s.grantee_id === vault.userId &&
      (s.section === null || s.section === section),
  );
}

export const DOCUMENT_COLUMNS =
  "id, owner_id, section, name_ciphertext, wrapped_dek, kek_version, storage_path, mime_type, size_bytes, uploaded_at, superseded_at";

export type DocumentRow = {
  id: string;
  owner_id: string;
  section: FinanceSection;
  name_ciphertext: string;
  wrapped_dek: string;
  kek_version: number;
  storage_path: string;
  mime_type: string;
  size_bytes: number;
  uploaded_at: string;
  superseded_at: string | null;
};

/** The row's data key and file name. Throws when the row has been tampered with. */
export function unlockDocument(ring: KekRing, row: DocumentRow) {
  const dek = unwrapDek(ring, row.wrapped_dek, row.kek_version, {
    id: row.id,
    ownerId: row.owner_id,
    section: row.section,
  });
  return { dek, name: decryptName(dek, row.name_ciphertext, row.id) };
}

/** What the page shows. Holds no key and no storage path. */
export type FinanceDocument = {
  id: string;
  ownerId: string;
  section: FinanceSection;
  name: string;
  mime: string;
  sizeBytes: number;
  uploadedAt: string;
  /** An earlier version, kept for the owner. */
  superseded: boolean;
};

export async function loadDocuments(
  vault: Vault,
  shares: ShareRow[],
): Promise<FinanceDocument[]> {
  const { data, error } = await vault.supabase
    .from("personal_finance_documents")
    .select(DOCUMENT_COLUMNS)
    .not("uploaded_at", "is", null)
    .order("uploaded_at", { ascending: false })
    .returns<DocumentRow[]>();
  if (error) throw new Error("could not load finance documents");

  return data
    .filter((row) => mayDecrypt(vault, shares, row.owner_id, row.section))
    .map((row) => {
      let name = "A file we can't unlock";
      try {
        name = unlockDocument(vault.ring, row).name;
      } catch {
        console.error(`[finance] document ${row.id} can't be unlocked`);
      }
      return {
        id: row.id,
        ownerId: row.owner_id,
        section: row.section,
        name,
        mime: row.mime_type,
        sizeBytes: row.size_bytes,
        uploadedAt: row.uploaded_at,
        superseded: row.superseded_at !== null,
      };
    });
}

export type FinanceEventRow = {
  id: string;
  event: FinanceEventKind;
  actor_id: string | null;
  document_id: string | null;
  item_id: string | null;
  section: string | null;
  grantee_id: string | null;
  created_at: string;
};

/** The page leads with the latest few; older pages are longer. */
export const RECENT_EVENTS = 20;
const OLDER_EVENTS = 100;

/** One page of the log, newest first. Page 0 is the latest. */
export async function loadEvents(
  vault: Vault,
  page: number,
): Promise<{ events: FinanceEventRow[]; hasOlder: boolean }> {
  const size = page === 0 ? RECENT_EVENTS : OLDER_EVENTS;
  const from = page === 0 ? 0 : RECENT_EVENTS + (page - 1) * OLDER_EVENTS;
  const { data, error } = await vault.supabase
    .from("personal_finance_events")
    .select("id, event, actor_id, document_id, item_id, section, grantee_id, created_at")
    .order("created_at", { ascending: false })
    .order("id")
    .range(from, from + size) // One extra row, to know whether there are more.
    .returns<FinanceEventRow[]>();
  if (error) throw new Error("could not load finance activity");
  return { events: data.slice(0, size), hasOlder: data.length > size };
}
