"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Eyebrow } from "@/components/shell";
import { FormStatus } from "@/components/form-status";
import { createClient } from "@/lib/supabase/client";
import {
  confirmWithCode,
  confirmWithPasskey,
  strongSignInErrorMessage,
  touchStrongSessionActivity,
} from "@/lib/auth/strong-session";

/**
 * "Confirm it's you" (PRD 44): the step-up panel shown by
 * <RequireStrongSession> and by the idle guard, for an account that has an
 * authenticator app. Offers a passkey first (Face ID is all it takes once the
 * app exists), a code from the app second, and a recovery code for a lost
 * phone. If the app has gone since the page loaded, it points at setup
 * instead: a passkey alone cannot make a session strong.
 *
 * On success it refreshes the route so the server re-checks
 * is_strong_session() and renders the protected content.
 */
export function ConfirmIdentity({
  userId,
  reason = "step-up",
  onConfirmed,
}: {
  /** The signed-in account. A passkey for anyone else is refused. */
  userId: string;
  reason?: "step-up" | "idle";
  onConfirmed?: () => void;
}) {
  const router = useRouter();
  const supabase = useMemo(() => createClient(), []);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [showRecovery, setShowRecovery] = useState(false);
  // null while loading; the code entry only appears once we know there is an
  // authenticator app to check it against.
  const [hasAuthenticator, setHasAuthenticator] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    supabase.auth.mfa.listFactors().then(({ data }) => {
      if (!cancelled) setHasAuthenticator((data?.totp?.length ?? 0) > 0);
    });
    return () => {
      cancelled = true;
    };
  }, [supabase]);

  function done() {
    touchStrongSessionActivity();
    onConfirmed?.();
    router.refresh();
  }

  function handlePasskey() {
    setError(null);
    startTransition(async () => {
      const result = await confirmWithPasskey(supabase, userId);
      if (result.ok) return done();
      if ("wrongAccount" in result) {
        // Never leave the browser quietly signed in as someone else.
        await supabase.auth.signOut();
        window.location.assign(
          `/login?error=${encodeURIComponent(
            "That passkey belongs to a different account. Please sign in again.",
          )}`,
        );
        return;
      }
      setError(result.message);
    });
  }

  function submitCode(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    startTransition(async () => {
      const result = await confirmWithCode(supabase, code);
      if (result.ok) return done();
      setCode("");
      setError(result.message);
    });
  }

  function submitRecovery(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    startTransition(async () => {
      const { data, error: rpcError } = await supabase.rpc(
        "redeem_recovery_code",
        { p_code: recoveryCode },
      );
      if (rpcError) {
        setError(strongSignInErrorMessage(rpcError));
        return;
      }
      if (data !== true) {
        setError("That recovery code didn't match, or it was already used.");
        return;
      }
      // The old authenticator app is gone; the next step is setting up a new
      // one, which is what makes the session strong again.
      window.location.assign("/account/security?recovered=1");
    });
  }

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-2">
        <Eyebrow>{reason === "idle" ? "Still there?" : "One more step"}</Eyebrow>
        <h2 className="font-display text-2xl leading-tight text-foreground">
          Confirm it&rsquo;s you.
        </h2>
        <p className="text-sm leading-relaxed text-foreground-muted">
          {reason === "idle"
            ? "This page has been open for a while without any activity, so we've put it away. Confirm it's you to bring it back."
            : "This part of the site holds private family records. An emailed sign-in link isn't enough to open it, so please confirm with your passkey or a code from your authenticator app."}
        </p>
      </header>

      <div className="flex flex-col gap-5">
        {hasAuthenticator && (
          <Button
            type="button"
            size="lg"
            className="w-full sm:w-auto sm:self-start"
            onClick={handlePasskey}
            disabled={pending}
          >
            {pending ? "Waiting…" : "Use a Passkey"}
          </Button>
        )}

        {hasAuthenticator && (
          <form
            onSubmit={submitCode}
            className="flex flex-col gap-3 border-t border-border pt-5"
          >
            <div className="space-y-1.5">
              <Label htmlFor="strong-code" className="text-foreground-muted">
                Or enter the 6-digit code from your authenticator app
              </Label>
              <Input
                id="strong-code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9 ]*"
                maxLength={7}
                placeholder="123456"
                className="max-w-40 tracking-[0.2em]"
              />
            </div>
            <Button
              type="submit"
              variant="outline"
              className="self-start"
              disabled={pending || code.replace(/\D/g, "").length !== 6}
            >
              Confirm Code
            </Button>
          </form>
        )}

        {hasAuthenticator === false && (
          <p className="text-sm leading-relaxed text-foreground-muted">
            This account has no authenticator app, and a passkey alone
            can&rsquo;t open the private areas.{" "}
            <Link
              href="/account/security"
              className="text-accent-advisory underline underline-offset-4"
            >
              Set up an authenticator app
            </Link>
            , then come back here.
          </p>
        )}

        <FormStatus tone="error">{error}</FormStatus>

        {hasAuthenticator && (
          <div className="border-t border-border pt-4">
            {showRecovery ? (
              <form onSubmit={submitRecovery} className="flex flex-col gap-3">
                <div className="space-y-1.5">
                  <Label
                    htmlFor="strong-recovery"
                    className="text-foreground-muted"
                  >
                    Recovery code
                  </Label>
                  <Input
                    id="strong-recovery"
                    value={recoveryCode}
                    onChange={(e) => setRecoveryCode(e.target.value)}
                    autoComplete="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    placeholder="ABCDE-FGHJK"
                    className="max-w-56 font-mono uppercase"
                  />
                  <p className="text-sm leading-relaxed text-foreground-subtle">
                    Using a recovery code removes your old authenticator app
                    and signs out your other devices. You will set up a new
                    one straight after.
                  </p>
                </div>
                <Button
                  type="submit"
                  variant="outline"
                  className="self-start"
                  disabled={pending || recoveryCode.trim().length < 10}
                >
                  Use Recovery Code
                </Button>
              </form>
            ) : (
              <button
                type="button"
                onClick={() => setShowRecovery(true)}
                className="text-sm text-foreground-muted underline underline-offset-4 hover:text-foreground"
              >
                Lost your phone? Use a recovery code
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
