// Strong sign-in, shared client-safe pieces (PRD 44).
//
// A "strong session" is one proven with more than an inbox: a passkey sign-in
// or a verified authenticator-app code. The single source of truth is the SQL
// function public.is_strong_session(); nothing here re-derives it from the
// token, so the UI can never disagree with what RLS will allow.

import type { SupabaseClient } from "@supabase/supabase-js";

/** Vault pages re-ask "is it still you?" after this long without activity. */
export const STRONG_SESSION_IDLE_MS = 15 * 60 * 1000;

/** sessionStorage key for the last moment the person touched a vault page. */
export const STRONG_SESSION_ACTIVITY_KEY = "strong-session:last-activity";

type AuthErrorLike = { name?: string; code?: string; message?: string } | null;

/**
 * Turn a Supabase / WebAuthn error into one calm sentence. The raw messages
 * are written for developers ("NotAllowedError: The operation either timed
 * out or was not allowed"), and the eldest generation reads these.
 */
export function strongSignInErrorMessage(error: AuthErrorLike): string {
  const name = error?.name ?? "";
  const code = error?.code ?? "";
  const message = (error?.message ?? "").toLowerCase();

  if (message.includes("does not support webauthn")) {
    return "This browser can't use passkeys. Try your phone, or use an authenticator app instead.";
  }
  if (
    name === "NotAllowedError" ||
    code === "ERROR_CEREMONY_ABORTED" ||
    message.includes("not allowed") ||
    message.includes("timed out") ||
    message.includes("abort")
  ) {
    return "That was cancelled or took too long. Try again when you're ready.";
  }
  if (name === "InvalidStateError" || message.includes("already registered")) {
    return "This device already has a passkey for your account.";
  }
  if (name === "SecurityError" || message.includes("origin")) {
    return "Passkeys only work on the family site's own address. Open the site at its usual address and try again.";
  }
  if (code === "insufficient_aal" || message.includes("aal2")) {
    return "Enter a code from your authenticator app first, then try again.";
  }
  if (code === "mfa_verification_failed" || message.includes("invalid totp")) {
    return "That code didn't match. Check the app and enter the newest code.";
  }
  if (message.includes("too many attempts")) {
    return "Too many attempts. Try again in an hour.";
  }
  if (message.includes("passkey") && message.includes("disabled")) {
    return "Passkeys aren't switched on yet. Use an authenticator app for now.";
  }
  return "That didn't work. Please try again in a moment.";
}

export type ConfirmResult = { ok: true } | { ok: false; message: string };

/**
 * Confirm with a passkey. This is a full passkey sign-in, so it replaces the
 * current session with a new one. If the passkey chosen belongs to a different
 * account (a shared family computer), we refuse to silently switch accounts:
 * the caller gets `wrongAccount` and should sign out.
 */
export async function confirmWithPasskey(
  supabase: SupabaseClient,
  expectedUserId?: string,
): Promise<ConfirmResult | { ok: false; message: string; wrongAccount: true }> {
  const { data, error } = await supabase.auth.signInWithPasskey();
  if (error || !data?.session) {
    return { ok: false, message: strongSignInErrorMessage(error) };
  }
  if (expectedUserId && data.session.user.id !== expectedUserId) {
    return {
      ok: false,
      wrongAccount: true,
      message: "That passkey belongs to a different account.",
    };
  }
  // A passkey sign-in can succeed and still not count, if the authenticator
  // app was never confirmed (PRD 44 follow-up). Ask the database, and say so.
  const { data: strong, error: strongError } =
    await supabase.rpc("is_strong_session");
  if (strongError) {
    return { ok: false, message: strongSignInErrorMessage(strongError) };
  }
  if (strong !== true) {
    return {
      ok: false,
      message:
        "Your passkey worked, but it can't open this area yet. Enter a code from your authenticator app instead. Then, under Sign-In Security, make new recovery codes and add your passkey again.",
    };
  }
  return { ok: true };
}

/** Confirm with a 6-digit code from the authenticator app. */
export async function confirmWithCode(
  supabase: SupabaseClient,
  code: string,
): Promise<ConfirmResult> {
  const digits = code.replace(/\D/g, "");
  if (digits.length !== 6) {
    return { ok: false, message: "Enter the 6-digit code from your app." };
  }
  const { data: factors, error: listError } =
    await supabase.auth.mfa.listFactors();
  const factor = factors?.totp?.[0];
  if (listError || !factor) {
    return {
      ok: false,
      message: "No authenticator app is set up on this account yet.",
    };
  }
  const { error } = await supabase.auth.mfa.challengeAndVerify({
    factorId: factor.id,
    code: digits,
  });
  if (error) return { ok: false, message: strongSignInErrorMessage(error) };
  return { ok: true };
}

/** Mark "the person is here right now" for the idle re-prompt. */
export function touchStrongSessionActivity(now: number = Date.now()) {
  try {
    window.sessionStorage.setItem(STRONG_SESSION_ACTIVITY_KEY, String(now));
  } catch {
    // Private mode / storage disabled: the in-memory timer still works.
  }
}

/** Milliseconds since the last recorded vault activity, or null if none. */
export function strongSessionIdleFor(now: number = Date.now()): number | null {
  try {
    const raw = window.sessionStorage.getItem(STRONG_SESSION_ACTIVITY_KEY);
    const last = raw ? Number(raw) : NaN;
    return Number.isFinite(last) ? now - last : null;
  } catch {
    return null;
  }
}
