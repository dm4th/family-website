"use client";

import { useActionState, useState } from "react";

import { ChipListField, RichTextField } from "@/components/authoring";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FormStatus } from "@/components/form-status";
import { OpenedWith, keepTyped, useOpened } from "@/components/opened-with";
import {
  updateProperty,
  type PropertyFormState,
  type PropertyValues,
} from "../actions";

const initial: PropertyFormState = { status: "idle" };

type PeakRange = PropertyValues["peak_period_ranges"][number];

export function PropertyEditForm({
  property,
  canChangeStatus,
}: {
  property: { id: string; values: PropertyValues };
  canChangeStatus: boolean;
}) {
  const action = updateProperty.bind(null, property.id);
  const [state, formAction, isPending] = useActionState(action, initial);
  const opened = useOpened(
    property.values,
    state.status === "saved" ? state.values : null,
  );

  return (
    <form {...keepTyped(formAction)} className="flex flex-col gap-6">
      {/* Held while saving: the fields start afresh from what was saved. */}
      <fieldset disabled={isPending} className="contents">
        <PropertyFields
          key={opened.version}
          property={opened.values}
          canChangeStatus={canChangeStatus}
        />
      </fieldset>

      <div className="mt-2 flex items-center justify-end gap-3 border-t border-border pt-5">
        <FormStatus tone={state.status === "error" ? "error" : "success"}>
          {state.status === "error"
            ? state.message
            : state.status === "saved"
              ? "Saved."
              : null}
        </FormStatus>
        <Button type="submit" disabled={isPending}>
          {isPending ? "Saving…" : "Save Changes"}
        </Button>
      </div>
    </form>
  );
}

function PropertyFields({
  property,
  canChangeStatus,
}: {
  property: PropertyValues;
  canChangeStatus: boolean;
}) {
  const [peakRanges, setPeakRanges] = useState<PeakRange[]>(
    property.peak_period_ranges ?? [],
  );

  return (
    <>
      <OpenedWith values={property} />
      <Field label="Name" htmlFor="name">
        <Input
          id="name"
          name="name"
          required
          defaultValue={property.name}
          autoComplete="off"
        />
      </Field>

      <Field label="Location" htmlFor="location">
        <Input
          id="location"
          name="location"
          defaultValue={property.location ?? ""}
          placeholder="e.g., Squam Lake, New Hampshire"
        />
      </Field>

      <Field label="Address" htmlFor="address">
        <Input
          id="address"
          name="address"
          defaultValue={property.address ?? ""}
        />
      </Field>

      <Field
        label="About"
        htmlFor="description"
        hint="A short overview of the place."
      >
        <RichTextField
          id="description"
          name="description"
          rows={4}
          defaultValue={property.description}
        />
      </Field>

      {/* Wi-Fi sits above the narrative fields on purpose: it's the fact most
          likely to be typed into prose otherwise, and the hint below sends
          people here (PRD 36). */}
      <Field
        label="Wi-Fi network"
        htmlFor="wifi_network"
        hint="The network name people pick from the list on their phone."
      >
        <Input
          id="wifi_network"
          name="wifi_network"
          defaultValue={property.wifi_network ?? ""}
          autoComplete="off"
          placeholder="e.g., Loon-A-See"
        />
      </Field>

      <Field
        label="Wi-Fi password"
        htmlFor="wifi_password"
        hint="Shown on the property page to everyone who can see it, guests included, with a code a phone camera can join from. Leave blank for an open network."
      >
        <Input
          id="wifi_password"
          name="wifi_password"
          defaultValue={property.wifi_password ?? ""}
          autoComplete="off"
          spellCheck={false}
        />
      </Field>

      <Field
        label="How things work here"
        htmlFor="how_to"
        hint="Trash schedule, quirks, boat and dock notes. Wi-Fi has its own field above. Please don't put account logins or passwords here; everyone signed in can read this page."
      >
        <RichTextField
          id="how_to"
          name="how_to"
          rows={8}
          defaultValue={property.how_to}
        />
      </Field>

      <Field
        label="House rules"
        htmlFor="guidelines"
        hint="House rules family members agree to follow."
      >
        <RichTextField
          id="guidelines"
          name="guidelines"
          rows={6}
          defaultValue={property.guidelines}
        />
      </Field>

      <Field
        label="Amenities"
        htmlFor="amenities"
        hint="Add what the place has, one per chip."
      >
        <ChipListField
          id="amenities"
          name="amenities"
          inputAriaLabel="Add an amenity"
          defaultItems={property.amenities}
          placeholder="e.g., Dock, Canoe, Wood stove"
          addLabel="Add Amenity"
          emptyHint="No amenities listed yet."
        />
      </Field>

      {canChangeStatus && (
        <Field
          label="Status"
          htmlFor="status"
          hint="Site or property admins only. Inactive properties are hidden from the listing."
        >
          <select
            id="status"
            name="status"
            defaultValue={property.status}
            className="h-9 w-full max-w-[14rem] rounded-md border border-input bg-transparent px-3 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <option value="active">Active</option>
            <option value="maintenance">Maintenance</option>
            <option value="inactive">Inactive</option>
          </select>
        </Field>
      )}

      {canChangeStatus && (
        <Field
          label="Max guests"
          htmlFor="max_guests"
          hint="Optional cap per booking. Leave blank for no limit."
        >
          <Input
            id="max_guests"
            name="max_guests"
            type="number"
            min={1}
            defaultValue={property.max_guests ?? ""}
            className="max-w-[10rem]"
          />
        </Field>
      )}

      {canChangeStatus && (
        <Field
          label="Peak periods"
          htmlFor="peak_period_ranges"
          hint="Recurring MM-DD windows that require admin approval each year. e.g., 07-01 → 08-31 for the summer."
        >
          <input
            type="hidden"
            name="peak_period_ranges"
            value={JSON.stringify(peakRanges)}
          />
          <PeakRangeEditor ranges={peakRanges} onChange={setPeakRanges} />
        </Field>
      )}
    </>
  );
}

function PeakRangeEditor({
  ranges,
  onChange,
}: {
  ranges: PeakRange[];
  onChange: (next: PeakRange[]) => void;
}) {
  function update(i: number, patch: Partial<PeakRange>) {
    onChange(ranges.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
  }
  function remove(i: number) {
    onChange(ranges.filter((_, idx) => idx !== i));
  }
  function add() {
    onChange([...ranges, { start: "", end: "" }]);
  }
  return (
    <div className="flex flex-col gap-2">
      {ranges.length === 0 && (
        <p className="text-xs italic text-foreground-subtle">
          No peak periods. All requests auto-approve if there&apos;s no conflict.
        </p>
      )}
      {ranges.map((r, i) => (
        <div key={i} className="flex items-center gap-2">
          <Input
            placeholder="07-01"
            pattern="\d{2}-\d{2}"
            value={r.start}
            onChange={(e) => update(i, { start: e.target.value })}
            className="w-24"
          />
          <span className="text-foreground-subtle">→</span>
          <Input
            placeholder="08-31"
            pattern="\d{2}-\d{2}"
            value={r.end}
            onChange={(e) => update(i, { end: e.target.value })}
            className="w-24"
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => remove(i)}
          >
            Remove
          </Button>
        </div>
      ))}
      <div>
        <Button type="button" variant="outline" size="sm" onClick={add}>
          Add Peak Period
        </Button>
      </div>
    </div>
  );
}

function Field({
  label,
  htmlFor,
  hint,
  children,
}: {
  label: string;
  htmlFor: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={htmlFor} className="text-foreground-muted">
        {label}
      </Label>
      {children}
      {hint && (
        <p className="text-xs text-foreground-subtle">{hint}</p>
      )}
    </div>
  );
}
