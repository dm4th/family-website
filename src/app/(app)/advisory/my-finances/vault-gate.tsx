import Link from "next/link";

import { RequireStrongSession } from "@/components/auth/require-strong-session";
import { Button } from "@/components/ui/button";
import {
  BriefingPanel,
  PanelBody,
  PanelEyebrow,
  PanelHeader,
  PanelTitle,
} from "@/components/shell";
import {
  REFUSAL_MESSAGES,
  loadShares,
  openVault,
  type ShareRow,
  type Vault,
  type VaultRefusal,
} from "@/lib/personal-finance/vault";
import type { StatementSection } from "@/lib/personal-finance/statements";
import { RegisterDevice } from "./register-device";

/** Every My Finances page sits inside this. Nothing in it renders before then. */
export function FinanceGate({ children }: { children: React.ReactNode }) {
  return (
    <RequireStrongSession noAuthenticator={<FinancesNeedAuthenticator />}>
      {children}
    </RequireStrongSession>
  );
}

function FinancesNeedAuthenticator() {
  return (
    <BriefingPanel className="max-w-2xl">
      <PanelHeader>
        <PanelEyebrow>One-time setup</PanelEyebrow>
        <PanelTitle>Your finances need an authenticator app.</PanelTitle>
      </PanelHeader>
      <PanelBody>
        <div className="flex max-w-prose flex-col gap-4 text-base leading-relaxed text-foreground-muted">
          <p>
            That&rsquo;s as well as your usual sign-in. A passkey alone
            isn&rsquo;t enough here, because anyone who got into your email
            could add one of their own. With an authenticator app set up,
            nobody can add a passkey without a code from it.
          </p>
          <p>
            On an iPhone, the built-in Passwords app does the job. Setup takes
            a couple of minutes, and after that Face ID opens this page.
          </p>
        </div>
        <Button asChild className="self-start">
          <Link href="/account/security">Set Up Authenticator App</Link>
        </Button>
      </PanelBody>
    </BriefingPanel>
  );
}

export function VaultRefused({ reason }: { reason: VaultRefusal }) {
  return (
    <BriefingPanel className="max-w-2xl">
      {reason === "new-device" ? (
        <RegisterDevice />
      ) : (
        <p className="text-base text-foreground-muted">{REFUSAL_MESSAGES[reason]}</p>
      )}
    </BriefingPanel>
  );
}

export type StatementAccess = {
  vault: Vault;
  shares: ShareRow[];
  ownerId: string;
  /** Null for one's own. */
  ownerName: string | null;
  /** The sections asked for that the caller may read. Never empty. */
  sections: StatementSection[];
};

/** Whose statement a page shows, or what to show instead. */
export async function openStatement(
  owner: string | string[] | undefined,
  wanted: StatementSection[],
): Promise<{ ok: true; access: StatementAccess } | { ok: false; instead: React.ReactNode }> {
  const opened = await openVault();
  if (!opened.ok) return { ok: false, instead: <VaultRefused reason={opened.reason} /> };
  const { vault } = opened;
  const shares = await loadShares(vault);
  const ownerId = typeof owner === "string" ? owner : vault.userId;
  if (ownerId === vault.userId && !vault.isGuest) {
    return {
      ok: true,
      access: { vault, shares, ownerId, ownerName: null, sections: wanted },
    };
  }

  const sections = wanted.filter((section) =>
    shares.some(
      (s) =>
        s.owner_id === ownerId &&
        s.grantee_id === vault.userId &&
        (s.section === null || s.section === section),
    ),
  );
  const { data: owners } = await vault.supabase.rpc("personal_finance_shared_owners");
  const shared = ((owners ?? []) as { owner_id: string; full_name: string | null }[]).find(
    (o) => o.owner_id === ownerId,
  );
  if (!shared || sections.length === 0) {
    return {
      ok: false,
      instead: (
        <BriefingPanel className="max-w-2xl">
          <p className="text-base text-foreground-muted">
            That isn&rsquo;t shared with you right now.
          </p>
        </BriefingPanel>
      ),
    };
  }
  return {
    ok: true,
    access: {
      vault,
      shares,
      ownerId,
      ownerName: shared.full_name?.trim() || "A family member",
      sections,
    },
  };
}

export function ViewNotRecorded() {
  return (
    <BriefingPanel className="max-w-2xl">
      <p className="text-base text-foreground-muted">
        We couldn&rsquo;t record this view, so the statement wasn&rsquo;t
        opened. Please reload the page to try again.
      </p>
    </BriefingPanel>
  );
}
