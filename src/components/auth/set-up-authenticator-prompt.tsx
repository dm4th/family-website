import Link from "next/link";

import { Button } from "@/components/ui/button";
import { Eyebrow } from "@/components/shell";

/**
 * The default explanation <RequireStrongSession> shows to someone with no
 * authenticator app (PRD 44). Vault PRDs (40 s4, 42) pass their own wording
 * through the boundary's `noAuthenticator` prop; this is the plain fallback.
 */
export function SetUpAuthenticatorPrompt() {
  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-2">
        <Eyebrow>One-time setup</Eyebrow>
        <h2 className="font-display text-2xl leading-tight text-foreground">
          Set up an authenticator app to open this.
        </h2>
      </header>
      <div className="flex flex-col gap-3 text-sm leading-relaxed text-foreground-muted">
        <p>
          This part of the site holds private family records, so an emailed
          sign-in link isn&rsquo;t enough to open it. Neither is a passkey by
          itself, because anyone who got into your email could add one.
        </p>
        <p>
          An authenticator app on your phone is what unlocks it. On an iPhone
          the built-in Passwords app does the job. Setup takes a couple of
          minutes, and after that Face ID or your fingerprint is all you need.
        </p>
      </div>
      <Button asChild className="self-start">
        <Link href="/account/security">Set Up Authenticator App</Link>
      </Button>
    </div>
  );
}
