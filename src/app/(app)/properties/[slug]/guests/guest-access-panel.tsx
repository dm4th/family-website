"use client";

import { useActionState, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ConfirmButton } from "@/components/confirm-button";
import { FormStatus } from "@/components/form-status";
import { Eyebrow } from "@/components/shell";
import { StaySelect } from "@/components/stay-select";
import type { StayOption } from "@/lib/calendar";
import {
  grantGuestAccess,
  revokeGuestAccess,
  setGuestStay,
  type GrantGuestState,
} from "./actions";

const initial: GrantGuestState = { status: "idle" };

export type GuestGrantRow = {
  profileId: string;
  fullName: string | null;
  email: string;
  /** The stay they're on, if a host picked one. */
  stay: StayOption | null;
};

/**
 * Member-facing "Add a guest" surface for a single property (PRD 15 §4). Lists
 * current guests, lets any member grant access by email, and revoke. Rendered
 * only for members/admins (never guests).
 */
export function GuestAccessPanel({
  propertyId,
  propertySlug,
  propertyName,
  guests,
  stays,
}: {
  propertyId: string;
  propertySlug: string;
  propertyName: string;
  guests: GuestGrantRow[];
  /** This property's current and upcoming stays. */
  stays: StayOption[];
}) {
  return (
    <div className="flex flex-col gap-5">
      <p className="text-sm text-foreground-muted">
        Guests can sign in and see only this property: its details, contacts,
        photos, and availability. They can&apos;t see the family directory,
        other properties, or who else is staying. Pick a stay and they&apos;ll
        see its dates too.
      </p>

      {guests.length === 0 ? (
        <p className="text-sm italic text-foreground-subtle">
          No guests have access yet.
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-border border-y border-border">
          {guests.map((g) => (
            <GuestRow
              key={g.profileId}
              guest={g}
              propertyId={propertyId}
              propertySlug={propertySlug}
              stays={stays}
            />
          ))}
        </ul>
      )}

      <AddGuestForm
        propertyId={propertyId}
        propertySlug={propertySlug}
        propertyName={propertyName}
        stays={stays}
      />
    </div>
  );
}

function GuestRow({
  guest,
  propertyId,
  propertySlug,
  stays,
}: {
  guest: GuestGrantRow;
  propertyId: string;
  propertySlug: string;
  stays: StayOption[];
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [saving, startSaving] = useTransition();
  const { stay } = guest;
  // A past or cancelled stay isn't offered to new guests, but stays on theirs.
  const options =
    stay && !stays.some((s) => s.id === stay.id) ? [stay, ...stays] : stays;
  const fieldId = `guest-stay-${guest.profileId}`;

  function save(formData: FormData) {
    startSaving(async () => {
      const res = await setGuestStay(
        propertyId,
        guest.profileId,
        propertySlug,
        String(formData.get("booking_id") ?? ""),
      );
      if (res.error) {
        toast.error(res.error);
        return;
      }
      toast.success("Stay saved.");
      setEditing(false);
      router.refresh();
    });
  }

  return (
    <li className="flex flex-col gap-3 py-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate text-sm text-foreground">
            {guest.fullName ?? "Invited guest"}
          </div>
          <div className="truncate text-xs text-foreground-subtle">
            {guest.email}
          </div>
          {stay && (
            <div className="text-xs text-foreground-muted">Stay: {stay.label}</div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {!editing && options.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setEditing(true)}
            >
              {stay ? "Change Stay" : "Pick a Stay"}
            </Button>
          )}
          <ConfirmButton
            triggerVariant="ghost"
            triggerSize="sm"
            triggerClassName="text-destructive hover:text-destructive"
            title="Revoke this guest's access?"
            description={`${guest.fullName ?? guest.email} will no longer be able to see this property.`}
            confirmLabel="Revoke Access"
            pendingLabel="Revoking…"
            destructive
            successMessage="Guest access revoked."
            errorTitle="Couldn't revoke access"
            onConfirm={async () => {
              await revokeGuestAccess(propertyId, guest.profileId, propertySlug);
              router.refresh();
            }}
          >
            Revoke
          </ConfirmButton>
        </div>
      </div>
      {editing && (
        <form action={save} className="flex flex-col gap-2">
          <Label htmlFor={fieldId}>Which stay?</Label>
          <StaySelect id={fieldId} stays={options} defaultValue={stay?.id} />
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setEditing(false)}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={saving}>
              {saving ? "Saving…" : "Save Stay"}
            </Button>
          </div>
        </form>
      )}
    </li>
  );
}

function AddGuestForm({
  propertyId,
  propertySlug,
  propertyName,
  stays,
}: {
  propertyId: string;
  propertySlug: string;
  propertyName: string;
  stays: StayOption[];
}) {
  const action = grantGuestAccess.bind(null, propertyId, propertySlug);
  const [state, formAction, isPending] = useActionState(action, initial);
  const done = state.status === "granted" || state.status === "invited";

  return (
    <form
      action={formAction}
      key={done ? "reset" : "stable"}
      className="flex flex-col gap-4 rounded-md border border-dashed border-accent-bronze/40 bg-surface/60 p-4"
    >
      <Eyebrow>Add a guest</Eyebrow>
      <div className="flex flex-col gap-2">
        <Label htmlFor="guest-email" className="sr-only">
          Guest email
        </Label>
        <Input
          id="guest-email"
          name="email"
          type="email"
          required
          placeholder="guest@example.com"
          autoComplete="off"
        />
      </div>
      {stays.length > 0 && (
        <div className="flex flex-col gap-2">
          <Label htmlFor="guest-stay">Which stay? (optional)</Label>
          <StaySelect id="guest-stay" stays={stays} />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <FormStatus
          tone={state.status === "error" ? "error" : "success"}
          className="text-xs"
        >
          {state.status === "granted"
            ? `${state.email} now has access to ${propertyName}.`
            : state.status === "invited"
              ? `Invited ${state.email}. They'll appear here once they sign in.`
              : state.status === "error"
                ? state.message
                : null}
        </FormStatus>
        <Button type="submit" size="sm" disabled={isPending} className="ml-auto">
          {isPending ? "Adding…" : "Add Guest"}
        </Button>
      </div>
    </form>
  );
}
