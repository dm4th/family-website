import type { SupabaseClient } from "@supabase/supabase-js";

import type { PropertyContactKind } from "@/lib/db/schema";
import { createClient } from "@/lib/supabase/server";
import { withSignedUrls } from "@/lib/photos";

export type PropertyStatus = "active" | "maintenance" | "inactive";

export type PropertyCard = {
  id: string;
  slug: string;
  name: string;
  location: string | null;
  status: PropertyStatus;
  heroImagePath: string | null;
  heroImageUrl: string | null;
};

// ---------------------------------------------------------------------------
// The property pages' reads. Each takes the caller's own client, so the pages
// (browser session) and the agent connector (the agent's token, PRD 43) ask
// the database the same question and RLS answers for whoever is asking.
// ---------------------------------------------------------------------------

/** The properties list, by name. Retired ones are left out unless asked for. */
export function fetchProperties(
  supabase: SupabaseClient,
  opts?: { includeInactive?: boolean },
) {
  let query = supabase
    .from("properties")
    .select("id, slug, name, location, status, hero_image_path")
    .order("name", { ascending: true });
  if (!opts?.includeInactive) {
    query = query.neq("status", "inactive");
  }
  return query;
}

/** One property, as its page shows it. */
export function fetchPropertyBySlug(supabase: SupabaseClient, slug: string) {
  return supabase
    .from("properties")
    .select(
      "id, slug, name, location, address, description, how_to, guidelines, amenities, wifi_network, wifi_password, status, hero_image_path, updated_at, updated_by",
    )
    .eq("slug", slug)
    .single();
}

export type ContactRow = {
  id: string;
  label: string;
  kind: PropertyContactKind | null;
  name: string | null;
  phone: string | null;
  email: string | null;
  notes: string | null;
};

/** A property's contacts, in display order. */
export function fetchPropertyContacts(
  supabase: SupabaseClient,
  propertyId: string,
) {
  return supabase
    .from("property_contacts")
    .select("id, label, kind, name, phone, email, notes, sort_order")
    .eq("property_id", propertyId)
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: true });
}

/** Contacts split by the panel each one belongs to (PRD 36). */
export function groupContacts(contacts: ContactRow[]) {
  return {
    emergency: contacts.filter((c) => c.kind === "emergency"),
    service: contacts.filter((c) => c.kind === "service"),
    // Anything that isn't explicitly emergency or service belongs on the
    // ground, which is also where every pre-PRD-36 row lands.
    ground: contacts.filter(
      (c) => c.kind !== "emergency" && c.kind !== "service",
    ),
  };
}

/** A property's how-to videos, in display order (PRD 41). */
export function fetchPropertyVideos(
  supabase: SupabaseClient,
  propertyId: string,
) {
  return supabase
    .from("property_videos")
    .select(
      "id, youtube_id, title, description, processing_status, transcript, transcript_source, captions_status, captions_checks, captions_checked_at, summary, steps, timing_tags, equipment, summary_status, added_by, draft:property_video_drafts(summary, steps, timing_tags, equipment, review_notes)",
    )
    .eq("property_id", propertyId)
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: true });
}

/**
 * For each property: prefer the explicit hero_image_path; otherwise fall back
 * to the most-recently-uploaded photo attached to that property. Either way
 * the returned heroImageUrl is signed (or null if the property has no photo).
 */
export async function loadPropertyCards(opts?: {
  includeInactive?: boolean;
}): Promise<PropertyCard[]> {
  const supabase = await createClient();
  const { data: properties, error } = await fetchProperties(supabase, opts);
  if (error || !properties) return [];

  const propertyIds = properties.map((p) => p.id);
  const fallbacks = new Map<string, string>();
  const livePaths = new Set<string>();

  if (propertyIds.length > 0) {
    const { data: photos } = await supabase
      .from("photos")
      .select("property_id, storage_path, created_at")
      .in("property_id", propertyIds)
      .order("created_at", { ascending: false });
    for (const photo of photos ?? []) {
      livePaths.add(photo.storage_path);
      if (photo.property_id && !fallbacks.has(photo.property_id)) {
        fallbacks.set(photo.property_id, photo.storage_path);
      }
    }
  }

  const pathsToSign: { id: string; storagePath: string }[] = [];
  for (const p of properties) {
    // Honor an explicit hero only while it still points at a live photo; a
    // dangling path falls back to the newest one rather than signing a URL
    // for an object that no longer exists (PRD 35).
    const hero =
      p.hero_image_path && livePaths.has(p.hero_image_path)
        ? p.hero_image_path
        : null;
    const path = hero ?? fallbacks.get(p.id) ?? null;
    if (path) pathsToSign.push({ id: p.id, storagePath: path });
  }

  const signed = await withSignedUrls(pathsToSign);
  const signedById = new Map(signed.map((s) => [s.id, s.signedUrl]));

  return properties.map((p) => ({
    id: p.id,
    slug: p.slug,
    name: p.name,
    location: p.location,
    status: p.status as PropertyStatus,
    heroImagePath: p.hero_image_path ?? null,
    heroImageUrl: signedById.get(p.id) ?? null,
  }));
}
