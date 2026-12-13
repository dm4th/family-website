"use client";

import { useActionState, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FormStatus } from "@/components/form-status";
import { createClient } from "@/lib/supabase/client";
import { strongSignInErrorMessage } from "@/lib/auth/strong-session";
import {
  sendMagicLink,
  signInWithGoogle,
  type LoginState,
} from "./actions";

const initialState: LoginState = { status: "idle" };

export function LoginForm({
  initialError,
  defaultEmail = "",
  afterSignIn = "/",
}: {
  initialError?: string;
  /** Prefilled from an invitation link's ?email= (PRD 39). Editable. */
  defaultEmail?: string;
  /** Where a passkey sign-in lands: home, or an agent's consent page (PRD 43). */
  afterSignIn?: string;
}) {
  const [state, formAction, isPending] = useActionState(
    sendMagicLink,
    initialState,
  );

  // Passkey sign-in (PRD 44) runs entirely in the browser: the WebAuthn
  // ceremony needs the device, and the browser client writes the session
  // cookies itself. The middleware then applies the same deactivation and
  // guest gates as any other sign-in on the next request.
  const [passkeyPending, startPasskey] = useTransition();
  const [passkeyError, setPasskeyError] = useState<string | null>(null);

  function signInWithPasskey() {
    setPasskeyError(null);
    startPasskey(async () => {
      const supabase = createClient();
      const { data, error } = await supabase.auth.signInWithPasskey();
      if (error || !data?.session) {
        setPasskeyError(strongSignInErrorMessage(error));
        return;
      }
      window.location.assign(afterSignIn);
    });
  }

  if (state.status === "sent") {
    return (
      <div className="space-y-3">
        <p className="eyebrow text-accent-bronze">Sent</p>
        <h2 className="font-display text-xl leading-tight text-foreground">
          Check your inbox.
        </h2>
        <p className="text-sm leading-relaxed text-foreground-muted">
          We sent a sign-in link to{" "}
          <span className="text-foreground">{state.email}</span>. Open it on any
          device to come inside.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <form action={signInWithGoogle}>
        <Button type="submit" variant="outline" size="lg" className="w-full">
          Continue with Google
        </Button>
      </form>

      <div className="relative">
        <div className="absolute inset-0 flex items-center" aria-hidden>
          <span className="w-full border-t border-border" />
        </div>
        <div className="relative flex justify-center text-xs">
          <span className="eyebrow bg-surface-raised px-3 text-foreground-subtle">
            or by email
          </span>
        </div>
      </div>

      <form action={formAction} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="email" className="text-foreground-muted">
            Email address
          </Label>
          <Input
            id="email"
            name="email"
            type="email"
            required
            autoComplete="email"
            placeholder="you@example.com"
            defaultValue={defaultEmail}
            className="h-10"
          />
        </div>
        <Button
          type="submit"
          size="lg"
          className="w-full"
          disabled={isPending}
        >
          {isPending ? "Sending…" : "Send Sign-In Link"}
        </Button>
        <FormStatus tone="error">
          {state.status === "error"
            ? state.message
            : initialError
              ? initialError
              : null}
        </FormStatus>
      </form>

      {/* Passkey sign-in (PRD 44). Offered to everyone who has been here
          before; left off the invitation arrival, where the person cannot
          have one yet and a third choice would only slow them down. The email
          link stays the primary action because it works for everybody. */}
      {!defaultEmail && (
        <div className="space-y-2 border-t border-border pt-5">
          <Button
            type="button"
            variant="outline"
            size="lg"
            className="w-full"
            onClick={signInWithPasskey}
            disabled={passkeyPending}
          >
            {passkeyPending ? "Waiting…" : "Sign In with a Passkey"}
          </Button>
          <p className="text-xs leading-relaxed text-foreground-subtle">
            Face ID, fingerprint or your screen lock, if you have set one up
            under Sign-In Security.
          </p>
          <FormStatus tone="error">{passkeyError}</FormStatus>
        </div>
      )}
    </div>
  );
}
