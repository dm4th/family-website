"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { recordRevision } from "@/lib/revisions";
import { canManageProperty } from "@/lib/property-auth";
import {
  OPENED_WITH_MISSING,
  changedFields,
  changedMeanwhile,
  differ,
  readOpenedWith,
  sameLine,
  sameText,
} from "@/lib/form-merge";

type PeakRange = { start: string; end: string };

/** The fields the property forms edit, as stored. */
export type PropertyValues = {
  name: string;
  location: string | null;
  address: string | null;
  description: string | null;
  how_to: string | null;
  guidelines: string | null;
  amenities: string[];
  wifi_network: string | null;
  wifi_password: string | null;
  status: string;
  max_guests: number | null;
  peak_period_ranges: PeakRange[];
};

export type PropertyFormState =
  | { status: "idle" }
  | { status: "saved"; values: PropertyValues }
  | { status: "error"; message: string };

type AmenityList = string[];

function parseAmenities(raw: string | null): AmenityList {
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .slice(0, 100); // arbitrary cap
}

function readText(formData: FormData, key: string): string | null {
  const v = formData.get(key);
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length ? t : null;
}

export type SetHeroPhotoResult = { ok: true } | { ok: false; message: string };

/**
 * Choose which photo is a property's face (PRD 35). Stores the photo's
 * storage_path in `properties.hero_image_path` — the same format the listing
 * cards already read (`src/lib/properties.ts`). Passing `null` clears the
 * choice and returns the property to newest-photo behavior.
 *
 * Authorization is belt-and-braces: `canManageProperty()` here, and the
 * PRD-27 `properties_guard_privileged_columns` trigger behind it (which
 * rejects hero_image_path writes from anyone but a property/site admin).
 */
export async function setHeroPhoto(
  propertyId: string,
  storagePath: string | null,
): Promise<SetHeroPhotoResult> {
  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();
  if (authError || !user) {
    return { ok: false, message: "Not signed in" };
  }

  const { ok: canManage } = await canManageProperty(propertyId);
  if (!canManage) {
    return { ok: false, message: "Only property admins can choose the hero photo." };
  }

  const { data: current, error: currentErr } = await supabase
    .from("properties")
    .select("slug, hero_image_path")
    .eq("id", propertyId)
    .single();
  if (currentErr || !current) {
    return { ok: false, message: "Property not found" };
  }

  // Never write an arbitrary storage path into the column — it has to be a
  // photo that actually belongs to this property.
  if (storagePath !== null) {
    const { data: photo } = await supabase
      .from("photos")
      .select("id")
      .eq("property_id", propertyId)
      .eq("storage_path", storagePath)
      .maybeSingle();
    if (!photo) {
      return { ok: false, message: "That photo isn't on this property." };
    }
  }

  const { error: updateErr } = await supabase
    .from("properties")
    .update({ hero_image_path: storagePath, updated_by: user.id })
    .eq("id", propertyId);
  if (updateErr) {
    return { ok: false, message: updateErr.message };
  }

  await recordRevision({
    entityType: "property",
    entityId: propertyId,
    changedBy: user.id,
    before: { hero_image_path: current.hero_image_path ?? null },
    after: { hero_image_path: storagePath },
  });

  revalidatePath(`/properties/${current.slug}`);
  revalidatePath("/properties");
  return { ok: true };
}

export async function updateProperty(
  propertyId: string,
  _prev: PropertyFormState,
  formData: FormData,
): Promise<PropertyFormState> {
  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();
  if (authError || !user) {
    return { status: "error", message: "Not signed in" };
  }

  // Status, max guests and peak periods are for site admins OR property admins
  // of this property. Wiki text edits are open to all signed-in members.
  const { ok: canChangeStatus } = await canManageProperty(propertyId);
  const read = readPropertyForm(formData, canChangeStatus);
  if ("message" in read) return { status: "error", message: read.message };
  const { typed } = read;

  const opened = readOpenedWith(formData);
  if (!opened || Object.keys(typed).some((k) => !(k in opened))) {
    return { status: "error", message: OPENED_WITH_MISSING };
  }
  const changed = changedFields(typed, opened, SAME);

  // The write only lands on the row as it was checked (`updated_at` moves with
  // every write). If someone else's change slips in between, check again.
  for (let attempt = 0; attempt < 5; attempt++) {
    const { data: current, error: currentErr } = await supabase
      .from("properties")
      .select(`slug, updated_at, ${VALUE_COLUMNS}`)
      .eq("id", propertyId)
      .single();
    if (currentErr || !current) {
      return { status: "error", message: "Property not found" };
    }
    const stored = storedValues(current);

    // Two people making the same change isn't a clash, and needs no write.
    const toWrite = changed.filter((k) => differ(SAME[k], typed[k], stored[k]));
    const clashes = toWrite.filter((k) => differ(SAME[k], stored[k], opened[k]));
    if (clashes.length) {
      return { status: "error", message: changedMeanwhile(clashes.map((k) => LABELS[k])) };
    }
    if (toWrite.length === 0) return { status: "saved", values: stored };

    const pick = (from: Partial<PropertyValues>) =>
      Object.fromEntries(toWrite.map((k) => [k, from[k]]));
    const { data: after, error: updateErr } = await supabase
      .from("properties")
      .update({ ...pick(typed), updated_by: user.id })
      .eq("id", propertyId)
      .eq("updated_at", current.updated_at)
      .select(VALUE_COLUMNS)
      .maybeSingle();
    if (updateErr) {
      return { status: "error", message: updateErr.message };
    }
    if (!after) continue;

    await recordRevision({
      entityType: "property",
      entityId: propertyId,
      changedBy: user.id,
      before: forHistory(pick(stored)),
      after: forHistory(pick(typed)),
    });

    revalidatePath(`/properties/${current.slug}`);
    revalidatePath(`/properties/${current.slug}/edit`);
    revalidatePath("/properties");
    return { status: "saved", values: storedValues(after) };
  }
  return { status: "error", message: "Could not save. Please try again." };
}

const VALUE_COLUMNS =
  "name, location, address, description, how_to, guidelines, amenities, wifi_network, wifi_password, status, max_guests, peak_period_ranges";

type Field = keyof PropertyValues;

/** What each field is called on the form. */
const LABELS: Record<Field, string> = {
  name: "Name",
  location: "Location",
  address: "Address",
  description: "About",
  how_to: "How things work here",
  guidelines: "House rules",
  amenities: "Amenities",
  wifi_network: "Wi-Fi network",
  wifi_password: "Wi-Fi password",
  status: "Status",
  max_guests: "Max guests",
  peak_period_ranges: "Peak periods",
};

const asIs = (v: unknown) => v;
const SAME: Record<Field, (v: unknown) => unknown> = {
  name: sameLine,
  location: sameLine,
  address: sameLine,
  description: sameText,
  how_to: sameText,
  guidelines: sameText,
  amenities: (v) => (Array.isArray(v) ? parseAmenities(v.join("\n")) : []),
  wifi_network: sameLine,
  wifi_password: sameLine,
  status: asIs,
  max_guests: asIs,
  peak_period_ranges: (v) =>
    Array.isArray(v) ? v.map((r: PeakRange) => [r?.start, r?.end]) : [],
};

function storedValues(row: Record<Field, unknown>): PropertyValues {
  const values = Object.fromEntries(
    (Object.keys(LABELS) as Field[]).map((k) => [k, row[k] ?? null]),
  ) as PropertyValues;
  return {
    ...values,
    amenities: values.amenities ?? [],
    peak_period_ranges: values.peak_period_ranges ?? [],
  };
}

/** History keeps peak periods as text. */
function forHistory(values: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(values).map(([k, v]) => [
      k,
      k === "peak_period_ranges" ? JSON.stringify(v ?? []) : (v ?? null),
    ]),
  ) as Record<string, string | number | string[] | null>;
}

/** The fields this form has, read and checked. A field it doesn't have is left alone. */
function readPropertyForm(
  formData: FormData,
  canChangeStatus: boolean,
): { typed: Partial<PropertyValues> } | { message: string } {
  const typed: Partial<PropertyValues> = {};

  if (formData.has("name")) {
    const name = readText(formData, "name");
    if (!name) return { message: "Name is required." };
    typed.name = name;
  }
  // Wi-Fi is a wiki field like how_to: any non-guest member may maintain it,
  // and it sits deliberately outside the privileged-column guard (PRD 36).
  for (const key of [
    "location",
    "address",
    "description",
    "how_to",
    "guidelines",
    "wifi_network",
    "wifi_password",
  ] as const) {
    if (formData.has(key)) typed[key] = readText(formData, key);
  }
  if (formData.has("amenities")) {
    typed.amenities = parseAmenities(readText(formData, "amenities"));
  }
  if (!canChangeStatus) return { typed };

  const status = readText(formData, "status");
  if (status !== null) {
    if (!["active", "maintenance", "inactive"].includes(status)) {
      return { message: "Invalid status value." };
    }
    typed.status = status;
  }
  if (formData.has("max_guests")) {
    const raw = readText(formData, "max_guests");
    const n = raw === null ? null : Number.parseInt(raw, 10);
    if (n !== null && (!Number.isFinite(n) || n < 1)) {
      return { message: "Max guests must be a positive number." };
    }
    typed.max_guests = n;
  }
  const peakRaw = readText(formData, "peak_period_ranges");
  if (peakRaw !== null) {
    try {
      const parsed = JSON.parse(peakRaw);
      if (!Array.isArray(parsed)) throw new Error("not array");
      const valid: PeakRange[] = [];
      for (const r of parsed) {
        if (
          !r ||
          typeof r.start !== "string" ||
          typeof r.end !== "string" ||
          !/^\d{2}-\d{2}$/.test(r.start) ||
          !/^\d{2}-\d{2}$/.test(r.end)
        ) {
          return { message: "Peak periods must be MM-DD → MM-DD pairs." };
        }
        valid.push({ start: r.start, end: r.end });
      }
      typed.peak_period_ranges = valid;
    } catch {
      return { message: "Invalid peak periods." };
    }
  }
  return { typed };
}
