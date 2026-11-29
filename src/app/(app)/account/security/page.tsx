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
 * Open to every member and guest. Passkeys are a better sign-in for the whole
 * site, not only for the vaults.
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
        context="Stronger ways to prove it's really you than an emailed link. The private areas of the site ask for one of these."
      />
      <SecuritySettings
        strong={strong}
        justRecovered={recovered === "1"}
      />
    </div>
  );
}
