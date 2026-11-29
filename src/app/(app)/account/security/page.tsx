import { notFound } from "next/navigation";

import { resolveViewer } from "@/lib/guest";
import { isStrongSession } from "@/lib/auth/strong-session-server";
import { PageIntro } from "@/components/shell";
import { SecuritySettings } from "./security-settings";

export const dynamic = "force-dynamic";

export const metadata = { title: "Sign-In Security" };

type SearchParams = Promise<{ recovered?: string }>;

/**
 * Account -> Sign-In Security (PRD 44). Advisory mode: this is account
 * governance, so it reads like a short memo, not a settings dashboard.
 * Open to every member and guest. The authenticator app is what makes a
 * session strong; passkeys are a quicker sign-in for the whole site and count
 * as strong only once the app exists (decided on PR #69).
 */
export default async function AccountSecurityPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const [viewer, strong, { recovered }] = await Promise.all([
    resolveViewer(),
    isStrongSession(),
    searchParams,
  ]);
  if (!viewer) notFound();

  return (
    <div className="flex flex-col gap-10">
      <PageIntro
        mode="advisory"
        eyebrow="Your account"
        title="Sign-In Security"
        context="An authenticator app opens the private areas of the site. A passkey makes signing in quicker."
      />
      <SecuritySettings
        strong={strong}
        justRecovered={recovered === "1"}
      />
    </div>
  );
}
