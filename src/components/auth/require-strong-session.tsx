import * as React from "react";

import { createClient } from "@/lib/supabase/server";
import { BriefingPanel } from "@/components/shell";
import { ConfirmIdentity } from "./confirm-identity";
import { StrongSessionIdleGuard } from "./strong-session-idle-guard";

/**
 * Step-up boundary for vault pages (PRD 44). Wrap anything that needs a strong
 * session:
 *
 *   <RequireStrongSession>
 *     <VaultContents />
 *   </RequireStrongSession>
 *
 * If the session is strong the children render, inside an idle guard that
 * asks again after 15 quiet minutes. If it is not, the children are never
 * rendered (so no vault query even runs) and the person sees "Confirm it's
 * you" with a passkey button and an authenticator-code entry.
 *
 * This is the UX layer. The guarantee is each consumer's RLS calling
 * public.is_strong_session(); this boundary asks the very same function.
 */
export async function RequireStrongSession({
  children,
  idleGuard = true,
}: {
  children: React.ReactNode;
  /** Set false on a page that should not re-prompt after 15 idle minutes. */
  idleGuard?: boolean;
}) {
  const supabase = await createClient();
  const [
    {
      data: { user },
    },
    { data: strong },
  ] = await Promise.all([
    supabase.auth.getUser(),
    supabase.rpc("is_strong_session"),
  ]);

  if (!user) return null;

  if (strong !== true) {
    return (
      <BriefingPanel className="max-w-xl">
        <ConfirmIdentity userId={user.id} />
      </BriefingPanel>
    );
  }

  if (!idleGuard) return <>{children}</>;
  return <StrongSessionIdleGuard userId={user.id}>{children}</StrongSessionIdleGuard>;
}
