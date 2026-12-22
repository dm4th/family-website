"use client";

import { useActionState, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ConfirmIdentity } from "@/components/auth/confirm-identity";
import { ConfirmButton } from "@/components/confirm-button";
import { FormStatus } from "@/components/form-status";
import { generationShort } from "@/lib/generations";
import {
  changeMemberRole,
  resetStrongSignIn,
  setMemberActivation,
  type MemberActionState,
} from "./actions";
import { ROLE_LABELS } from "@/lib/role-labels";

const initial: MemberActionState = { status: "idle" };

export type MemberRow = {
  id: string;
  full_name: string | null;
  email: string;
  role: "admin" | "member" | "guest";
  family_branch: string | null;
  generation: number | null;
  deactivated_at: string | null;
  /** Null when they've never been through (or past) the welcome flow. */
  onboarded_at?: string | null;
  /** True when a `people` row is linked to them (PRD 39). */
  in_tree?: boolean;
  /** Strong sign-in enrolled (PRD 44). Counts only, from the admin RPC. */
  has_authenticator?: boolean;
  passkey_count?: number;
};

/** "2 passkeys · Authenticator app", or null when nothing is enrolled. */
function strongSignInSummary(row: MemberRow): string | null {
  const parts: string[] = [];
  const n = row.passkey_count ?? 0;
  if (n > 0) parts.push(`${n} ${n === 1 ? "passkey" : "passkeys"}`);
  if (row.has_authenticator) parts.push("Authenticator app");
  return parts.length ? parts.join(" · ") : null;
}

/**
 * What's still unfinished about a member's own setup (PRD 39). Surfaced on the
 * roster because the failure mode is invisible otherwise: the member we lost
 * looked like an ordinary row with a blank name for weeks. Guests are exempt —
 * they have no tree to be in.
 */
function onboardingGap(row: MemberRow): string | null {
  if (row.role === "guest") return null;
  if (!row.full_name?.trim() || !row.family_branch) return "No name yet";
  if (row.generation == null) return "No generation";
  if (row.in_tree === false) return "Not in the tree";
  return null;
}

/**
 * Where the signed-in admin's own session stands for a sign-in reset or a
 * change to who is an administrator (PRD 44): strong and ready, has an
 * authenticator app but needs to confirm, or has no app yet. The database
 * enforces it; this only shapes the prompt.
 */
export type ResetAccess = "ready" | "confirm" | "setup";

export function MembersSection({
  members,
  currentUserId,
  resetAccess,
}: {
  members: MemberRow[];
  currentUserId: string;
  resetAccess: ResetAccess;
}) {
  if (members.length === 0) {
    return (
      <p className="text-sm italic text-foreground-subtle">
        No members yet.
      </p>
    );
  }
  return (
    <ul className="flex flex-col divide-y divide-border border-y border-border">
      {members.map((m) => (
        <li key={m.id} className="py-4">
          <MemberRowEditor
            row={m}
            isSelf={m.id === currentUserId}
            currentUserId={currentUserId}
            resetAccess={resetAccess}
          />
        </li>
      ))}
    </ul>
  );
}

function MemberRowEditor({
  row,
  isSelf,
  currentUserId,
  resetAccess,
}: {
  row: MemberRow;
  isSelf: boolean;
  currentUserId: string;
  resetAccess: ResetAccess;
}) {
  const router = useRouter();
  const [showStepUp, setShowStepUp] = useState(false);
  const roleAction = changeMemberRole.bind(null, row.id);
  const [state, formAction, isPending] = useActionState(roleAction, initial);
  // The refused role change this row has already confirmed for, so the panel
  // closes once and opens again only if a later save is refused.
  const [confirmedFor, setConfirmedFor] = useState<MemberActionState | null>(
    null,
  );
  const roleNeedsStepUp =
    state.status === "error" &&
    state.needsStrong === true &&
    state !== confirmedFor;
  const stepUpOpen = !isSelf && (showStepUp || roleNeedsStepUp);
  const reactivateNeedsStepUp =
    row.role === "admin" &&
    row.deactivated_at !== null &&
    resetAccess !== "ready";
  const name = row.full_name ?? row.email;
  const gap = onboardingGap(row);
  const strongSummary = strongSignInSummary(row);

  return (
    <div className="flex flex-wrap items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="text-sm text-foreground">
            {row.full_name ?? "Unnamed"}
          </span>
          <span className="text-xs text-foreground-subtle">{row.email}</span>
          {row.deactivated_at && (
            <Badge variant="outline">Deactivated</Badge>
          )}
          {!row.deactivated_at && gap && (
            <Badge variant="outline" title="This member hasn't finished setting up">
              {gap}
            </Badge>
          )}
        </div>
        <div className="mt-1 text-xs text-foreground-subtle">
          {[
            row.family_branch,
            row.generation ? generationShort(row.generation) : null,
          ]
            .filter(Boolean)
            .join(" · ") || "—"}
        </div>
        {strongSummary && (
          <div className="mt-1 text-xs text-foreground-subtle">
            Sign-in: {strongSummary}
          </div>
        )}
      </div>

      <form action={formAction} className="flex items-center gap-2">
        <select
          name="role"
          defaultValue={row.role}
          disabled={isPending || isSelf}
          className="h-8 rounded-md border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <option value="admin">{ROLE_LABELS.admin}</option>
          <option value="member">{ROLE_LABELS.member}</option>
          <option value="guest">{ROLE_LABELS.guest}</option>
        </select>
        <Button
          type="submit"
          size="sm"
          variant="outline"
          disabled={isPending || isSelf}
        >
          {isPending ? "…" : "Save"}
        </Button>
      </form>

      {/* Never on your own row: getting yourself back in is what recovery
          codes are for, and the RPC refuses a self-reset outright. */}
      {strongSummary && !isSelf && resetAccess === "ready" && (
        <ConfirmButton
          triggerVariant="ghost"
          triggerSize="sm"
          title="Reset sign-in security?"
          description={`Use this when ${name} has lost a phone or computer. It removes their passkeys, authenticator app and recovery codes, and signs them out everywhere. They sign back in with an email link and set these up again. ${name} and the other administrators are told by email. It does not give you access to anything of theirs.`}
          confirmLabel="Reset"
          pendingLabel="Resetting…"
          destructive
          successMessage="Sign-in security reset."
          errorTitle="Couldn't reset sign-in security"
          onConfirm={async () => {
            await resetStrongSignIn(row.id);
            router.refresh();
          }}
        >
          Reset Sign-In
        </ConfirmButton>
      )}
      {strongSummary && !isSelf && resetAccess !== "ready" && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-expanded={showStepUp}
          onClick={() => setShowStepUp((v) => !v)}
        >
          Reset Sign-In
        </Button>
      )}

      {reactivateNeedsStepUp ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={isSelf}
          aria-expanded={stepUpOpen}
          onClick={() => setShowStepUp((v) => !v)}
        >
          Reactivate
        </Button>
      ) : (
        <ConfirmButton
          triggerVariant={row.deactivated_at ? "outline" : "ghost"}
          triggerSize="sm"
          triggerClassName={
            row.deactivated_at ? undefined : "text-destructive hover:text-destructive"
          }
          disabled={isSelf}
          title={row.deactivated_at ? "Reactivate this member?" : "Deactivate this member?"}
          description={
            row.deactivated_at
              ? `${name} will appear in the directory again and regain access to the site.`
              : `${name} won't appear in the directory and will lose access to the site until reactivated.`
          }
          confirmLabel={row.deactivated_at ? "Reactivate" : "Deactivate"}
          pendingLabel={row.deactivated_at ? "Reactivating…" : "Deactivating…"}
          destructive={!row.deactivated_at}
          successMessage={
            row.deactivated_at ? "Member reactivated." : "Member deactivated."
          }
          errorTitle="Couldn't update this member"
          onConfirm={async () => {
            await setMemberActivation(row.id, !row.deactivated_at);
            router.refresh();
          }}
        >
          {row.deactivated_at ? "Reactivate" : "Deactivate"}
        </ConfirmButton>
      )}

      <FormStatus tone="error" className="basis-full text-xs">
        {state.status === "error" && state !== confirmedFor
          ? state.message
          : null}
      </FormStatus>

      {stepUpOpen && resetAccess === "confirm" && (
        <div className="basis-full border-t border-border pt-4">
          <p className="mb-3 text-sm text-foreground-subtle">
            Resetting a member&apos;s sign-in security, or changing who is an
            administrator, needs a check that it&apos;s really you. Confirm
            below, then try again.
          </p>
          <ConfirmIdentity
            userId={currentUserId}
            onConfirmed={() => {
              setShowStepUp(false);
              setConfirmedFor(state);
            }}
          />
        </div>
      )}
      {stepUpOpen && resetAccess === "setup" && (
        <p className="basis-full border-t border-border pt-4 text-sm text-foreground-subtle">
          Only an administrator with their own authenticator app can reset a
          member&apos;s sign-in security or change who is an administrator.{" "}
          <Link
            href="/account/security"
            className="text-foreground underline underline-offset-4"
          >
            Set up yours
          </Link>{" "}
          first, or ask another administrator.
        </p>
      )}
    </div>
  );
}
