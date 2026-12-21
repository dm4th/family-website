// Emails about a vault (PRD 42). SERVER ONLY. The audit log is the record; the
// "new browser" email is also retried until it goes out.

import { headers } from "next/headers";

import type { RenderedEmail } from "@/lib/email/booking-emails";
import {
  financeGranteeNewDeviceEmail,
  financeNewDeviceEmail,
} from "@/lib/email/finance-email";
import { sendEmail } from "@/lib/email/resend";
import { FINANCE_PATH } from "./shared";
import type { Vault } from "./vault";

export async function financeUrl(): Promise<string> {
  const configured = process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, "");
  if (configured) return `${configured}${FINANCE_PATH}`;
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host");
  return `${h.get("x-forwarded-proto") ?? "https"}://${host}${FINANCE_PATH}`;
}

/** Never throws. True when the email was accepted for sending. */
export async function notify(
  to: string | undefined,
  email: RenderedEmail,
): Promise<boolean> {
  if (!to) return false;
  const result = await sendEmail({ to: [to], ...email });
  if (!result.ok && !result.skipped) {
    console.error("[finance] a notice could not be sent");
  }
  return result.ok;
}

/** The Auth sign-in address. profiles.email is not used: members can edit it. */
export async function ownEmail(vault: Vault): Promise<string | undefined> {
  const { data } = await vault.supabase.auth.getUser();
  return data.user?.email;
}

export async function nameOf(vault: Vault, profileId: string): Promise<string | null> {
  const { data } = await vault.supabase
    .from("profiles")
    .select("full_name, email")
    .eq("id", profileId)
    .maybeSingle<{ full_name: string | null; email: string }>();
  return data ? data.full_name?.trim() || data.email : null;
}

/**
 * Is this browser one we know? If its "new browser" email hasn't gone out yet
 * and is due, send it to the person and to everyone who shares with them.
 * A failed email doesn't lock anyone out: it comes due again on a later visit.
 */
export async function checkBrowser(vault: Vault, hash: string): Promise<boolean> {
  const { data, error } = await vault.supabase.rpc(
    "claim_personal_finance_device_notice",
    { p_device_hash: hash },
  );
  if (error) {
    console.error("[finance] could not check a browser", error.code);
    return false;
  }
  const claim = data as { known: boolean; due: boolean; owner_emails: string[] };
  if (!claim.due) return claim.known;

  const url = await financeUrl();
  const sent = [notify(await ownEmail(vault), financeNewDeviceEmail({ url }))];
  if (claim.owner_emails.length > 0) {
    const granteeName =
      (await nameOf(vault, vault.userId)) ?? "Someone you share with";
    const email = financeGranteeNewDeviceEmail({ granteeName, url });
    sent.push(...claim.owner_emails.map((to) => notify(to, email)));
  }
  if ((await Promise.all(sent)).every(Boolean)) {
    const { error: confirmError } = await vault.supabase.rpc(
      "confirm_personal_finance_device_notice",
      { p_device_hash: hash },
    );
    if (confirmError) {
      console.error("[finance] could not confirm a notice", confirmError.code);
    }
  }
  return true;
}
