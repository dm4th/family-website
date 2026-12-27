"use client";

import { useActionState } from "react";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ConfirmButton } from "@/components/confirm-button";
import { FormStatus } from "@/components/form-status";
import { OpenedWith, keepTyped, useOpened } from "@/components/opened-with";
import type { PropertyContactKind } from "@/lib/db/schema";
import {
  addPropertyContact,
  deletePropertyContact,
  updatePropertyContact,
  type ContactFormState,
  type ContactValues,
} from "../contacts/actions";

const initial: ContactFormState = { status: "idle" };

export type ContactRow = { id: string } & ContactValues;

/**
 * Wording for the three homes a contact can have (PRD 36). Phrased as places
 * on the page rather than as a taxonomy, because that's the question the
 * person filling this in is actually answering.
 */
const KIND_OPTIONS: { value: PropertyContactKind; label: string }[] = [
  { value: "emergency", label: "Emergencies, at the top of the page" },
  { value: "on_the_ground", label: "Contacts on the ground" },
  { value: "service", label: "The service directory" },
];

export function ContactsEditor({
  propertyId,
  propertySlug,
  contacts,
}: {
  propertyId: string;
  propertySlug: string;
  contacts: ContactRow[];
}) {
  return (
    <div className="flex flex-col gap-6">
      {contacts.length === 0 ? (
        <p className="text-sm italic text-foreground-subtle">
          No contacts yet. Add one below.
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-border border-y border-border">
          {contacts.map((c) => (
            <li key={c.id} className="py-4">
              <ContactRowForm contact={c} propertySlug={propertySlug} />
            </li>
          ))}
        </ul>
      )}

      <div className="rounded-md border border-dashed border-accent-bronze/40 bg-surface/60 p-4">
        <p className="eyebrow mb-4 text-accent-bronze">Add a contact</p>
        <AddContactForm
          propertyId={propertyId}
          propertySlug={propertySlug}
        />
      </div>
    </div>
  );
}

function AddContactForm({
  propertyId,
  propertySlug,
}: {
  propertyId: string;
  propertySlug: string;
}) {
  const action = addPropertyContact.bind(null, propertyId, propertySlug);
  const [state, formAction, isPending] = useActionState(action, initial);

  return (
    <form
      action={formAction}
      key={state.status === "saved" ? "reset" : "stable"}
      className="flex flex-col gap-4"
    >
      <ContactFieldsGrid disabled={isPending} />
      <div className="flex items-center justify-end gap-3">
        <FormStatus tone="error">
          {state.status === "error" ? state.message : null}
        </FormStatus>
        <Button type="submit" size="sm" disabled={isPending}>
          {isPending ? "Adding…" : "Add Contact"}
        </Button>
      </div>
    </form>
  );
}

function ContactRowForm({
  contact,
  propertySlug,
}: {
  contact: ContactRow;
  propertySlug: string;
}) {
  const updateAction = updatePropertyContact.bind(
    null,
    contact.id,
    propertySlug,
  );
  const [state, formAction, isPending] = useActionState(updateAction, initial);
  const router = useRouter();
  const { id, ...values } = contact;
  const opened = useOpened(
    values,
    state.status === "saved" ? state.values : null,
  );

  return (
    <form {...keepTyped(formAction)} className="flex flex-col gap-3">
      <OpenedWith values={opened.values} />
      <ContactFieldsGrid
        key={opened.version}
        defaultValues={opened.values}
        disabled={isPending}
        idPrefix={id}
      />
      <div className="flex items-center justify-between gap-3">
        <ConfirmButton
          triggerVariant="ghost"
          triggerSize="sm"
          triggerClassName="text-destructive hover:text-destructive"
          disabled={isPending}
          title="Delete this contact?"
          description={`"${contact.label}" will be removed from the property. This can't be undone.`}
          confirmLabel="Delete Contact"
          pendingLabel="Deleting…"
          destructive
          successMessage="Contact deleted."
          errorTitle="Couldn't delete the contact"
          onConfirm={async () => {
            await deletePropertyContact(contact.id, propertySlug);
            router.refresh();
          }}
        >
          Delete
        </ConfirmButton>
        <div className="flex items-center gap-3">
          <FormStatus tone={state.status === "error" ? "error" : "success"}>
            {state.status === "error"
              ? state.message
              : state.status === "saved"
                ? "Saved."
                : null}
          </FormStatus>
          <Button type="submit" size="sm" disabled={isPending}>
            {isPending ? "Saving…" : "Save"}
          </Button>
        </div>
      </div>
    </form>
  );
}

function ContactFieldsGrid({
  defaultValues,
  disabled,
  idPrefix,
}: {
  defaultValues?: ContactValues;
  disabled?: boolean;
  idPrefix?: string;
}) {
  const k = (s: string) => (idPrefix ? `${idPrefix}-${s}` : s);
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <FieldInline label="Label" htmlFor={k("label")}>
        <Input
          id={k("label")}
          name="label"
          required
          disabled={disabled}
          defaultValue={defaultValues?.label ?? ""}
          placeholder="Caretaker / Plumber / Emergency…"
        />
      </FieldInline>
      <FieldInline label="Shows up in" htmlFor={k("kind")}>
        <select
          id={k("kind")}
          name="kind"
          disabled={disabled}
          defaultValue={defaultValues?.kind ?? "on_the_ground"}
          className="h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {KIND_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </FieldInline>
      <FieldInline label="Name" htmlFor={k("name")}>
        <Input
          id={k("name")}
          name="name"
          disabled={disabled}
          defaultValue={defaultValues?.name ?? ""}
        />
      </FieldInline>
      <FieldInline label="Phone" htmlFor={k("phone")}>
        <Input
          id={k("phone")}
          name="phone"
          type="tel"
          disabled={disabled}
          defaultValue={defaultValues?.phone ?? ""}
        />
      </FieldInline>
      <FieldInline label="Email" htmlFor={k("email")}>
        <Input
          id={k("email")}
          name="email"
          type="email"
          disabled={disabled}
          defaultValue={defaultValues?.email ?? ""}
        />
      </FieldInline>
      <FieldInline
        label="Notes"
        htmlFor={k("notes")}
        className="sm:col-span-2"
      >
        <Input
          id={k("notes")}
          name="notes"
          disabled={disabled}
          defaultValue={defaultValues?.notes ?? ""}
        />
      </FieldInline>
    </div>
  );
}

function FieldInline({
  label,
  htmlFor,
  className,
  children,
}: {
  label: string;
  htmlFor: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`flex flex-col gap-1 ${className ?? ""}`}>
      <Label
        htmlFor={htmlFor}
        className="text-foreground-muted"
      >
        {label}
      </Label>
      {children}
    </div>
  );
}
