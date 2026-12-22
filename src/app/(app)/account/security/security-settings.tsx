"use client";

import { useCallback, useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { BriefingPanel, Eyebrow } from "@/components/shell";
import { ConfirmButton } from "@/components/confirm-button";
import { FormStatus } from "@/components/form-status";
import { createClient } from "@/lib/supabase/client";
import { formatLongDate } from "@/lib/dates";
import {
  confirmWithCode,
  strongSignInErrorMessage,
} from "@/lib/auth/strong-session";

type Passkey = {
  id: string;
  friendly_name?: string;
  created_at: string;
  last_used_at?: string;
};

type Enrollment = { factorId: string; qr: string; secret: string };

/** A sensible default label so a new passkey isn't listed as "Unnamed". */
function guessDeviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android phone";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows computer";
  return "This device";
}

export function SecuritySettings({
  strong,
  justRecovered,
}: {
  /** Server-computed is_strong_session() for this request. */
  strong: boolean;
  /** Arrived here straight after using a recovery code. */
  justRecovered: boolean;
}) {
  const router = useRouter();
  const supabase = useMemo(() => createClient(), []);
  const [pending, startTransition] = useTransition();

  const [loaded, setLoaded] = useState(false);
  const [passkeys, setPasskeys] = useState<Passkey[]>([]);
  const [passkeysAvailable, setPasskeysAvailable] = useState(true);
  const [authenticatorId, setAuthenticatorId] = useState<string | null>(null);
  // False when the app exists but its first recovery codes were never made:
  // passkeys don't open the private areas until they are (PRD 44).
  const [passkeysCount, setPasskeysCount] = useState(true);
  const [isAal2, setIsAal2] = useState(false);
  const [codesLeft, setCodesLeft] = useState<number | null>(null);

  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  const [appError, setAppError] = useState<string | null>(null);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [unlockCode, setUnlockCode] = useState("");
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [enrollCode, setEnrollCode] = useState("");
  const [freshCodes, setFreshCodes] = useState<string[] | null>(null);

  const load = useCallback(async () => {
    const [list, factors, aal, remaining, trusted] = await Promise.all([
      supabase.auth.passkey.list(),
      supabase.auth.mfa.listFactors(),
      supabase.auth.mfa.getAuthenticatorAssuranceLevel(),
      supabase.rpc("recovery_codes_remaining"),
      supabase.rpc("passkey_trusted_since"),
    ]);
    setPasskeysCount(trusted.error !== null || trusted.data !== null);
    setPasskeysAvailable(!list.error);
    setPasskeys(list.data ?? []);
    setAuthenticatorId(factors.data?.totp?.[0]?.id ?? null);
    setIsAal2(aal.data?.currentLevel === "aal2");
    setCodesLeft(typeof remaining.data === "number" ? remaining.data : null);
    setLoaded(true);
  }, [supabase]);

  useEffect(() => {
    // Initial fetch of account state from the Auth API (an external system).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  // Once an authenticator app exists, Supabase requires a fresh code (aal2)
  // before passkeys or the app itself can be changed. Say so up front rather
  // than letting each button fail.
  const needsCode = loaded && authenticatorId !== null && !isAal2;

  function refresh() {
    startTransition(async () => {
      await load();
      router.refresh();
    });
  }

  // ---------------------------------------------------------------- unlock
  function submitUnlock(e: React.FormEvent) {
    e.preventDefault();
    setUnlockError(null);
    startTransition(async () => {
      const result = await confirmWithCode(supabase, unlockCode);
      setUnlockCode("");
      if (!result.ok) {
        setUnlockError(result.message);
        return;
      }
      await load();
      router.refresh();
    });
  }

  // -------------------------------------------------------------- passkeys
  function addPasskey() {
    setPasskeyError(null);
    startTransition(async () => {
      const { data, error } = await supabase.auth.registerPasskey();
      if (error || !data) {
        setPasskeyError(strongSignInErrorMessage(error));
        return;
      }
      if (!data.friendly_name) {
        await supabase.auth.passkey.update({
          passkeyId: data.id,
          friendlyName: guessDeviceName(),
        });
      }
      toast.success("Passkey added.");
      await load();
    });
  }

  function saveRename(e: React.FormEvent) {
    e.preventDefault();
    if (!renaming) return;
    const name = renaming.name.trim();
    if (!name) return;
    setPasskeyError(null);
    startTransition(async () => {
      const { error } = await supabase.auth.passkey.update({
        passkeyId: renaming.id,
        friendlyName: name.slice(0, 60),
      });
      if (error) {
        setPasskeyError(strongSignInErrorMessage(error));
        return;
      }
      setRenaming(null);
      await load();
    });
  }

  async function removePasskey(id: string) {
    const { error } = await supabase.auth.passkey.delete({ passkeyId: id });
    if (error) throw new Error(strongSignInErrorMessage(error));
    await load();
  }

  // ----------------------------------------------------- authenticator app
  function startEnrollment() {
    setAppError(null);
    setFreshCodes(null);
    startTransition(async () => {
      // A half-finished earlier attempt leaves an unverified factor behind,
      // which would block a new one. Clear those first.
      const { data: existing } = await supabase.auth.mfa.listFactors();
      for (const f of existing?.all ?? []) {
        if (f.factor_type === "totp" && f.status !== "verified") {
          await supabase.auth.mfa.unenroll({ factorId: f.id });
        }
      }
      const { data, error } = await supabase.auth.mfa.enroll({
        factorType: "totp",
        friendlyName: "Authenticator app",
      });
      if (error || !data || data.type !== "totp") {
        setAppError(strongSignInErrorMessage(error));
        return;
      }
      setEnrollCode("");
      setEnrollment({
        factorId: data.id,
        qr: data.totp.qr_code,
        secret: data.totp.secret,
      });
    });
  }

  function cancelEnrollment() {
    const current = enrollment;
    setEnrollment(null);
    setAppError(null);
    if (current) {
      void supabase.auth.mfa.unenroll({ factorId: current.factorId });
    }
  }

  function finishEnrollment(e: React.FormEvent) {
    e.preventDefault();
    if (!enrollment) return;
    setAppError(null);
    startTransition(async () => {
      const { error } = await supabase.auth.mfa.challengeAndVerify({
        factorId: enrollment.factorId,
        code: enrollCode.replace(/\D/g, ""),
      });
      if (error) {
        setEnrollCode("");
        setAppError(strongSignInErrorMessage(error));
        return;
      }
      setEnrollment(null);
      // The session is aal2 from here, which is what lets it mint codes.
      const { data: codes, error: codesError } = await supabase.rpc(
        "generate_recovery_codes",
      );
      if (codesError || !Array.isArray(codes)) {
        setAppError(
          "Your authenticator app is set up, but the recovery codes couldn't be created. Use the button below to create them.",
        );
      } else {
        setFreshCodes(codes as string[]);
      }
      await load();
      router.refresh();
    });
  }

  function regenerateCodes() {
    setAppError(null);
    startTransition(async () => {
      const { data, error } = await supabase.rpc("generate_recovery_codes");
      if (error || !Array.isArray(data)) {
        setAppError(strongSignInErrorMessage(error));
        return;
      }
      setFreshCodes(data as string[]);
      await load();
    });
  }

  async function removeAuthenticator() {
    if (!authenticatorId) return;
    const { error } = await supabase.auth.mfa.unenroll({
      factorId: authenticatorId,
    });
    if (error) throw new Error(strongSignInErrorMessage(error));
    setFreshCodes(null);
    await load();
    router.refresh();
  }

  async function copyCodes() {
    if (!freshCodes) return;
    try {
      await navigator.clipboard.writeText(freshCodes.join("\n"));
      toast.success("Recovery codes copied.");
    } catch {
      toast.error("Couldn't copy. Please write them down instead.");
    }
  }

  // ---------------------------------------------------------------- render
  return (
    <div className="flex max-w-3xl flex-col gap-8">
      <p
        className="border-l-2 border-accent-advisory pl-4 text-sm leading-relaxed text-foreground-muted"
        role="status"
      >
        {!loaded
          ? "Checking your account…"
          : justRecovered && !authenticatorId
            ? "Your old authenticator app has been removed and your other devices were signed out. Set up a new one below to finish."
            : strong
              ? "You're signed in the strong way right now. The private areas of the site will open for you."
              : authenticatorId
                ? "Your authenticator app is set up. The private areas will ask you to confirm with a passkey or a code from the app."
                : passkeys.length > 0
                  ? "You have a passkey, which makes signing in quicker. It doesn't open the private areas by itself. For those, set up an authenticator app below."
                  : "Nothing is set up yet. To open the private areas of the site, set up an authenticator app below. It takes a couple of minutes."}
      </p>

      {needsCode && (
        <BriefingPanel>
          <form onSubmit={submitUnlock} className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Eyebrow>Before you change anything</Eyebrow>
              <p className="text-sm leading-relaxed text-foreground-muted">
                Because this account has an authenticator app, changes on this
                page need a current code from it.
              </p>
            </div>
            <div className="flex flex-wrap items-end gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="unlock-code" className="text-foreground-muted">
                  6-digit code
                </Label>
                <Input
                  id="unlock-code"
                  value={unlockCode}
                  onChange={(e) => setUnlockCode(e.target.value)}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={7}
                  placeholder="123456"
                  className="w-36 tracking-[0.2em]"
                />
              </div>
              <Button
                type="submit"
                variant="outline"
                disabled={
                  pending || unlockCode.replace(/\D/g, "").length !== 6
                }
              >
                Confirm Code
              </Button>
            </div>
            <FormStatus tone="error">{unlockError}</FormStatus>
          </form>
        </BriefingPanel>
      )}

      {/* ---------------------------------------------- authenticator app */}
      <BriefingPanel>
        <div className="flex flex-col gap-5">
          <header className="flex flex-col gap-2">
            <Eyebrow>Opens the private areas</Eyebrow>
            <h2 className="font-display text-2xl leading-tight text-foreground">
              Authenticator app
            </h2>
            <p className="text-sm leading-relaxed text-foreground-muted">
              An app on your phone shows a 6-digit code that changes every 30
              seconds. This is what unlocks the private areas of the site,
              such as the trust documents. On an iPhone, the built-in
              Passwords app does this, so there is nothing to install. Google
              Authenticator, Microsoft Authenticator and 1Password work too.
            </p>
            <p className="text-sm leading-relaxed text-foreground-muted">
              Once it&rsquo;s set up, nobody can add a passkey or change these
              settings with only your email. They would need a code from your
              phone as well. Any passkeys you added before are removed when you
              set this up, so add yours again afterwards. From then on, a
              passkey (Face ID or your fingerprint) is all you need day to day.
            </p>
          </header>

          {enrollment ? (
            <form onSubmit={finishEnrollment} className="flex flex-col gap-5">
              <ol className="flex list-decimal flex-col gap-4 pl-5 text-sm leading-relaxed text-foreground">
                <li>
                  Open your authenticator app and choose to add an account.
                </li>
                <li>
                  Scan this square with your phone&rsquo;s camera.
                  <div className="mt-3 flex flex-wrap items-start gap-5">
                    {/* The QR is a data: SVG from Supabase Auth; next/image adds nothing here. */}
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={enrollment.qr}
                      alt="QR code to scan with your authenticator app"
                      width={176}
                      height={176}
                      className="rounded-md border border-border bg-white p-2"
                    />
                    <p className="max-w-xs text-sm text-foreground-muted">
                      Can&rsquo;t scan it? Type this key into the app instead:
                      <span className="mt-1 block break-all font-mono text-foreground">
                        {enrollment.secret}
                      </span>
                    </p>
                  </div>
                </li>
                <li>
                  <Label htmlFor="enroll-code">
                    Enter the 6-digit code the app shows now
                  </Label>
                  <Input
                    id="enroll-code"
                    value={enrollCode}
                    onChange={(e) => setEnrollCode(e.target.value)}
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={7}
                    placeholder="123456"
                    className="mt-2 w-36 tracking-[0.2em]"
                  />
                </li>
              </ol>
              <p className="text-sm text-foreground-subtle">
                Finishing this signs out your other devices, so they will ask
                for a fresh sign-in link.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="submit"
                  disabled={
                    pending || enrollCode.replace(/\D/g, "").length !== 6
                  }
                >
                  {pending ? "Checking…" : "Finish Setup"}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={cancelEnrollment}
                  disabled={pending}
                >
                  Cancel
                </Button>
              </div>
            </form>
          ) : !loaded ? (
            <p className="text-sm italic text-foreground-subtle">Loading…</p>
          ) : authenticatorId ? (
            <div className="flex flex-wrap items-center gap-3 border-y border-border py-3">
              <div className="min-w-0 flex-1">
                <div className="text-sm text-foreground">
                  Authenticator app is set up
                </div>
                <div className="text-xs text-foreground-subtle">
                  {codesLeft === null
                    ? "Recovery codes: unknown"
                    : codesLeft === 0
                      ? "No recovery codes left"
                      : `${codesLeft} recovery ${codesLeft === 1 ? "code" : "codes"} left`}
                </div>
              </div>
              <ConfirmButton
                triggerVariant="outline"
                disabled={pending || needsCode}
                title="Create new recovery codes?"
                description="Your old recovery codes will stop working. You will see the new ones once, so have a pen or a password manager ready."
                confirmLabel="Create New Codes"
                pendingLabel="Creating…"
                errorTitle="Couldn't create recovery codes"
                onConfirm={regenerateCodes}
              >
                New Recovery Codes
              </ConfirmButton>
              <ConfirmButton
                triggerClassName="text-destructive hover:text-destructive"
                disabled={pending || needsCode}
                title="Remove your authenticator app?"
                description="Its codes will stop working here, and the private areas of the site will stay closed until you set one up again. A passkey alone will not open them."
                confirmLabel="Remove"
                pendingLabel="Removing…"
                destructive
                successMessage="Authenticator app removed."
                errorTitle="Couldn't remove the authenticator app"
                onConfirm={removeAuthenticator}
              >
                Remove
              </ConfirmButton>
            </div>
          ) : (
            <Button
              type="button"
              variant="outline"
              className="self-start"
              onClick={startEnrollment}
              disabled={pending}
            >
              Set Up Authenticator App
            </Button>
          )}

          <FormStatus tone="error">{appError}</FormStatus>

          {freshCodes && (
            <div className="flex flex-col gap-4 border-t border-border pt-5">
              <div className="flex flex-col gap-2">
                <Eyebrow>Save these now</Eyebrow>
                <h3 className="text-base font-medium text-foreground">
                  Your recovery codes
                </h3>
                <p className="text-sm leading-relaxed text-foreground-muted">
                  If you ever lose the phone with your authenticator app, one
                  of these codes lets you set up a new one. Each code works
                  once. <strong>We can&rsquo;t show them again</strong>, so
                  print this page, write them down, or save them in a password
                  manager. Keep them somewhere other than your phone.
                </p>
              </div>
              <ul className="grid grid-cols-2 gap-x-8 gap-y-2 font-mono text-base text-foreground sm:max-w-sm">
                {freshCodes.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" onClick={copyCodes}>
                  Copy Codes
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => window.print()}
                >
                  Print
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setFreshCodes(null);
                    refresh();
                  }}
                >
                  I&rsquo;ve Saved Them
                </Button>
              </div>
            </div>
          )}
        </div>
      </BriefingPanel>

      {/* ------------------------------------------------------- passkeys */}
      <BriefingPanel>
        <div className="flex flex-col gap-5">
          <header className="flex flex-col gap-2">
            <Eyebrow>Quicker sign-in</Eyebrow>
            <h2 className="font-display text-2xl leading-tight text-foreground">
              Passkeys
            </h2>
            <p className="text-sm leading-relaxed text-foreground-muted">
              A passkey lets you sign in with Face ID, your fingerprint or your
              device&rsquo;s screen lock, with no email link to wait for. Add
              one on each device you use.
            </p>
            <p className="text-sm leading-relaxed text-foreground-muted">
              {authenticatorId && !passkeysCount
                ? "To let passkeys open the private areas, make new recovery codes above. That removes any passkeys listed here, and you can add yours again straight after. Until then, use a code from your authenticator app."
                : authenticatorId
                  ? "Because your authenticator app is set up, signing in with a passkey also opens the private areas."
                  : "A passkey alone doesn't open the private areas, because anyone who got into your email could add one of their own. Set up the authenticator app above first, and after that your passkey is all you need."}
            </p>
          </header>

          {!passkeysAvailable ? (
            <p className="text-sm italic text-foreground-subtle">
              Passkeys aren&rsquo;t available right now. Email links and your
              authenticator app still work.
            </p>
          ) : !loaded ? (
            <p className="text-sm italic text-foreground-subtle">Loading…</p>
          ) : passkeys.length === 0 ? (
            <p className="text-sm italic text-foreground-subtle">
              No passkeys yet.
            </p>
          ) : (
            <ul className="flex flex-col divide-y divide-border border-y border-border">
              {passkeys.map((p) => (
                <li
                  key={p.id}
                  className="flex flex-wrap items-center gap-3 py-3"
                >
                  {renaming?.id === p.id ? (
                    <form
                      onSubmit={saveRename}
                      className="flex min-w-0 flex-1 flex-wrap items-center gap-2"
                    >
                      <Label htmlFor={`rename-${p.id}`} className="sr-only">
                        Passkey name
                      </Label>
                      <Input
                        id={`rename-${p.id}`}
                        value={renaming.name}
                        onChange={(e) =>
                          setRenaming({ id: p.id, name: e.target.value })
                        }
                        maxLength={60}
                        autoFocus
                        className="max-w-64"
                      />
                      <Button type="submit" size="sm" disabled={pending}>
                        Save
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setRenaming(null)}
                      >
                        Cancel
                      </Button>
                    </form>
                  ) : (
                    <>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm text-foreground">
                          {p.friendly_name || "Passkey"}
                        </div>
                        <div className="text-xs text-foreground-subtle">
                          Added {formatLongDate(p.created_at) ?? p.created_at}
                          {p.last_used_at
                            ? ` · Last used ${formatLongDate(p.last_used_at) ?? p.last_used_at}`
                            : " · Not used yet"}
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={pending || needsCode}
                        onClick={() =>
                          setRenaming({
                            id: p.id,
                            name: p.friendly_name ?? "",
                          })
                        }
                      >
                        Rename
                      </Button>
                      <ConfirmButton
                        triggerClassName="text-destructive hover:text-destructive"
                        disabled={pending || needsCode}
                        title="Remove this passkey?"
                        description={`"${p.friendly_name || "Passkey"}" will stop working for sign-in. You can add it again later from that device.`}
                        confirmLabel="Remove"
                        pendingLabel="Removing…"
                        destructive
                        successMessage="Passkey removed."
                        errorTitle="Couldn't remove this passkey"
                        onConfirm={() => removePasskey(p.id)}
                      >
                        Remove
                      </ConfirmButton>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}

          {passkeysAvailable && (
            <div className="flex flex-col gap-2">
              <Button
                type="button"
                className="self-start"
                onClick={addPasskey}
                disabled={pending || !loaded || needsCode}
              >
                {passkeys.length > 0 ? "Add Another Passkey" : "Add a Passkey"}
              </Button>
              <FormStatus tone="error">{passkeyError}</FormStatus>
            </div>
          )}
        </div>
      </BriefingPanel>

      <p className="text-sm leading-relaxed text-foreground-subtle">
        Lost a device? Ask a family administrator to reset your sign-in
        security. A reset removes your passkeys and authenticator app so you
        can set them up again, and you get an email whenever it happens. It
        never lets anyone else into your account.
      </p>
    </div>
  );
}
