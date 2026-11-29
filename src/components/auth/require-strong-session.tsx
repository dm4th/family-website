import * as React from "react";

import { createClient } from "@/lib/supabase/server";
import { BriefingPanel } from "@/components/shell";
import { ConfirmIdentity } from "./confirm-identity";
import { SetUpAuthenticatorPrompt } from "./set-up-authenticator-prompt";
import { StrongSessionIdleGuard } from "./strong-session-idle-guard";

/**
 * Step-up boundary for vault pages (PRD 44). Wrap anything that needs a strong
 * session:
 *
 *   <RequireStrongSession>
 *     <VaultContents />
 *   </RequireStrongSession>
 *
 * Three outcomes:
 *   - strong session: the children render, inside an idle guard that asks
 *     again after 15 quiet minutes;
 *   - not strong, account HAS an authenticator app: "Confirm it's you" with a
 *     passkey button and a code entry;
 *   - not strong, account has NO authenticator app: nothing to confirm with
 *     yet (a passkey alone never unlocks a vault), so the person sees why the
 *     app is needed and where to set it up. A consumer can replace that
 *     explanation with its own via `noAuthenticator` (40 s4 and 42 do).
 *
 * In the last two cases the children are never rendered, so no vault query
 * even runs. This is the UX layer: the guarantee is each consumer's RLS
 * calling public.is_strong_session(), and this boundary asks the same function.
 */
export async function RequireStrongSession({
  children,
  idleGuard = true,
  noAuthenticator,
}: {
  children: React.ReactNode;
  /** Set false on a page that should not re-prompt after 15 idle minutes. */
  idleGuard?: boolean;
  /**
   * Shown in place of the step-up prompt when the account has no verified
   * authenticator app. Defaults to the shared explanation.
   */
  noAuthenticator?: React.ReactNode;
}) {
  const supabase = await createClient();
  const [
    {
      data: { user },
    },
    { data: strong },
    { data: hasApp },
  ] = await Promise.all([
    supabase.auth.getUser(),
    supabase.rpc("is_strong_session"),
    supabase.rpc("has_verified_authenticator"),
  ]);

  if (!user) return null;

  if (strong !== true) {
    if (hasApp !== true) {
      return (
        <>
          {noAuthenticator ?? (
            <BriefingPanel className="max-w-xl">
              <SetUpAuthenticatorPrompt />
            </BriefingPanel>
          )}
        </>
      );
    }
    return (
      <BriefingPanel className="max-w-xl">
        <ConfirmIdentity userId={user.id} />
      </BriefingPanel>
    );
  }

  if (!idleGuard) return <>{children}</>;
  return <StrongSessionIdleGuard userId={user.id}>{children}</StrongSessionIdleGuard>;
}
