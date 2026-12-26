"use server";

import { createClient } from "@/lib/supabase/server";
import { refreshPropertyPages, saveChange } from "@/lib/property-changes";
import { recordRevision } from "@/lib/revisions";
import {
  PROPERTY_CONTACT_KINDS,
  type PropertyContactKind,
} from "@/lib/db/schema";

export type ContactFormState =
  | { status: "idle" }
  | { status: "saved" }
  | { status: "deleted" }
  | { status: "error"; message: string };

function readText(formData: FormData, key: string): string | null {
  const v = formData.get(key);
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length ? t : null;
}

/**
 * Which panel this contact belongs in (PRD 36). Anything unrecognized falls
 * back to the default rather than erroring — the DB check constraint is the
 * real backstop, and a bad value here can only come from a hand-crafted post.
 */
function readKind(formData: FormData): PropertyContactKind {
  const raw = formData.get("kind");
  return typeof raw === "string" &&
    (PROPERTY_CONTACT_KINDS as string[]).includes(raw)
    ? (raw as PropertyContactKind)
    : "on_the_ground";
}

/** Every field, as the form has it. */
function readContact(formData: FormData) {
  return {
    label: readText(formData, "label"),
    kind: readKind(formData),
    name: readText(formData, "name"),
    phone: readText(formData, "phone"),
    email: readText(formData, "email"),
    notes: readText(formData, "notes"),
  };
}

export async function addPropertyContact(
  propertyId: string,
  propertySlug: string,
  _prev: ContactFormState,
  formData: FormData,
): Promise<ContactFormState> {
  const saved = await saveChange(
    await createClient(),
    "add_property_contact",
    { property_id: propertyId, ...readContact(formData) },
    "Could not add contact.",
  );
  if (!saved.ok) return { status: "error", message: saved.message };
  refreshPropertyPages(propertySlug);
  return { status: "saved" };
}

export async function updatePropertyContact(
  contactId: string,
  propertySlug: string,
  _prev: ContactFormState,
  formData: FormData,
): Promise<ContactFormState> {
  const saved = await saveChange(
    await createClient(),
    "update_property_contact",
    { contact_id: contactId, ...readContact(formData) },
    "Could not save the contact.",
  );
  if (!saved.ok) return { status: "error", message: saved.message };
  refreshPropertyPages(propertySlug);
  return { status: "saved" };
}

export async function deletePropertyContact(
  contactId: string,
  propertySlug: string,
) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) throw new Error("Not signed in");

  const { data: current } = await supabase
    .from("property_contacts")
    .select("label, kind, name, phone, email, notes")
    .eq("id", contactId)
    .single();

  const { error } = await supabase
    .from("property_contacts")
    .delete()
    .eq("id", contactId);
  if (error) throw new Error(error.message);

  if (current) {
    await recordRevision({
      entityType: "property_contact",
      entityId: contactId,
      changedBy: user.id,
      before: current,
      after: {},
    });
  }

  refreshPropertyPages(propertySlug);
}
