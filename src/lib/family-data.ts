// The family pages' reads (directory, tree, stories, timeline), shared with the
// agent connector (PRD 43). Each takes the caller's own client, so RLS answers
// for whoever is asking. No page layout and no signed photo links in here.

import type { SupabaseClient } from "@supabase/supabase-js";

import { isInMemoriam, lifespan, type TreePerson } from "@/lib/family-tree";

/** Supabase returns embedded rows as object-or-array; normalize to an array. */
export function many<T>(v: T | T[] | null | undefined): T[] {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

// ---- Directory -------------------------------------------------------------

export type DirectoryProfile = {
  id: string;
  full_name: string | null;
  avatar_url: string | null;
  family_branch: string | null;
  generation: number | null;
  relationship_notes: string | null;
  bio: string | null;
};

/** Everyone with a login, eldest generation first. Deactivated people are out. */
export function fetchDirectoryProfiles(supabase: SupabaseClient) {
  return supabase
    .from("profiles")
    .select(
      "id, full_name, family_branch, generation, relationship_notes, bio, avatar_url, deactivated_at",
    )
    .is("deactivated_at", null)
    .order("generation", { ascending: true, nullsFirst: false })
    .order("full_name", { ascending: true });
}

/** One person's directory page. The caller must turn away a deactivated one. */
export function fetchProfile(supabase: SupabaseClient, id: string) {
  return supabase
    .from("profiles")
    .select(
      "id, full_name, avatar_url, family_branch, generation, relationship_notes, phone, bio, deactivated_at",
    )
    .eq("id", id)
    .single();
}

// ---- Tree ------------------------------------------------------------------

export type PersonRow = {
  id: string;
  display_name: string;
  given_name: string | null;
  family_name: string | null;
  birth_date: string | null;
  birth_circa: string | null;
  death_date: string | null;
  death_circa: string | null;
  family_branch: string | null;
  bio: string | null;
  profile_id: string | null;
};

const PERSON_COLUMNS =
  "id, display_name, given_name, family_name, birth_date, birth_circa, death_date, death_circa, family_branch, bio, profile_id";

export function toTreePerson(r: PersonRow): TreePerson {
  return {
    id: r.id,
    displayName: r.display_name,
    givenName: r.given_name,
    familyName: r.family_name,
    birthDate: r.birth_date,
    birthCirca: r.birth_circa,
    deathDate: r.death_date,
    deathCirca: r.death_circa,
    familyBranch: r.family_branch,
    profileId: r.profile_id,
  };
}

/** Everyone in the tree, by name. The whole tree is a few dozen people. */
export function fetchPeople(supabase: SupabaseClient) {
  return supabase
    .from("people")
    .select(PERSON_COLUMNS)
    .order("display_name", { ascending: true });
}

/** People in the tree who have no login: ancestors, in-laws, children. */
export function fetchPeopleWithoutLogin(supabase: SupabaseClient) {
  return fetchPeople(supabase).is("profile_id", null);
}

export type EdgeRow = {
  id: string;
  person_a: string;
  person_b: string;
  type: "parent" | "spouse";
};

export function fetchEdges(supabase: SupabaseClient) {
  return supabase.from("relationships").select("id, person_a, person_b, type");
}

export type Relative = {
  id: string;
  displayName: string;
  span: string;
  inMemoriam: boolean;
  /** The connection's own row. Siblings are derived, so they carry none. */
  edgeId?: string;
};

function toRelative(r: PersonRow, edgeId?: string): Relative {
  const tp = toTreePerson(r);
  return {
    id: r.id,
    displayName: r.display_name,
    span: lifespan(tp),
    inMemoriam: isInMemoriam(tp),
    edgeId,
  };
}

/** A person's immediate relatives, resolved from the whole tree. */
export function relativesOf(
  personId: string,
  people: PersonRow[],
  edges: EdgeRow[],
) {
  const byId = new Map(people.map((r) => [r.id, r]));
  const parents: Relative[] = [];
  const children: Relative[] = [];
  const spouses: Relative[] = [];
  const parentIds = new Set<string>();
  for (const e of edges) {
    if (e.type === "parent" && e.person_b === personId) {
      parentIds.add(e.person_a);
      const r = byId.get(e.person_a);
      if (r) parents.push(toRelative(r, e.id));
    } else if (e.type === "parent" && e.person_a === personId) {
      const r = byId.get(e.person_b);
      if (r) children.push(toRelative(r, e.id));
    } else if (
      e.type === "spouse" &&
      (e.person_a === personId || e.person_b === personId)
    ) {
      const r = byId.get(e.person_a === personId ? e.person_b : e.person_a);
      if (r) spouses.push(toRelative(r, e.id));
    }
  }

  // Siblings are derived: anyone else who shares a parent.
  const siblingIds = new Set<string>();
  for (const e of edges) {
    if (e.type === "parent" && parentIds.has(e.person_a) && e.person_b !== personId) {
      siblingIds.add(e.person_b);
    }
  }
  const siblings = [...siblingIds].flatMap((id) => {
    const r = byId.get(id);
    return r ? [toRelative(r)] : [];
  });

  return { parents, children, spouses, siblings };
}

// ---- Stories ---------------------------------------------------------------

type StoryPersonEmbed = { display_name: string; death_date: string | null };
type RawStory = {
  id: string;
  title: string;
  body: string | null;
  created_by: string | null;
  created_at: string;
  story_people: {
    person_id: string;
    people: StoryPersonEmbed | StoryPersonEmbed[];
  }[];
};

export type Story = {
  id: string;
  title: string;
  body: string | null;
  authorName: string | null;
  recordedOn: string;
  people: { id: string; displayName: string; inMemoriam: boolean }[];
};

/**
 * Stories, newest first. With no options it returns the whole hub; `personId` /
 * `albumId` / `eventId` scope it to the person, album, or timeline event a
 * story is about or linked to. Author names are resolved from `profiles`
 * (created_by is the recording member). `error` is the first read that failed.
 */
export async function fetchStories(
  supabase: SupabaseClient,
  opts?: { personId?: string; albumId?: string; eventId?: string; limit?: number },
): Promise<{ data: Story[]; error: unknown }> {
  // Scope-by-person is a two-step (join → ids) so we don't force an inner join
  // that would also drop a story's other subjects from the embed.
  let storyIds: string[] | null = null;
  if (opts?.personId) {
    const { data, error } = await supabase
      .from("story_people")
      .select("story_id")
      .eq("person_id", opts.personId);
    storyIds = (data ?? []).map((r) => r.story_id as string);
    if (storyIds.length === 0) return { data: [], error };
  }

  let q = supabase
    .from("stories")
    .select(
      "id, title, body, created_by, created_at, " +
        "story_people(person_id, people!inner(display_name, death_date))",
    )
    .order("created_at", { ascending: false });

  if (opts?.albumId) q = q.eq("album_id", opts.albumId);
  if (opts?.eventId) q = q.eq("event_id", opts.eventId);
  if (storyIds) q = q.in("id", storyIds);
  if (opts?.limit) q = q.limit(opts.limit);

  const { data, error } = await q;
  const rows = (data ?? []) as unknown as RawStory[];
  if (rows.length === 0) return { data: [], error };

  // Resolve author (recorder) names in one query.
  const authorIds = [
    ...new Set(rows.map((r) => r.created_by).filter((id): id is string => !!id)),
  ];
  const authorName = new Map<string, string>();
  let authorError: unknown = null;
  if (authorIds.length > 0) {
    const { data: profiles, error: profilesError } = await supabase
      .from("profiles")
      .select("id, full_name")
      .in("id", authorIds);
    authorError = profilesError;
    for (const p of profiles ?? []) {
      const name = (p.full_name as string | null)?.trim();
      if (name) authorName.set(p.id as string, name);
    }
  }

  return {
    error: error ?? authorError,
    data: rows.map((r) => ({
      id: r.id,
      title: r.title,
      body: r.body,
      authorName: r.created_by ? (authorName.get(r.created_by) ?? null) : null,
      recordedOn: r.created_at,
      people: r.story_people.flatMap((sp) => {
        const person = many(sp.people)[0];
        if (!person) return [];
        return [
          {
            id: sp.person_id,
            displayName: person.display_name,
            inMemoriam: person.death_date != null,
          },
        ];
      }),
    })),
  };
}

// ---- Timeline --------------------------------------------------------------

export type TimelinePersonEmbed = {
  display_name: string;
  family_branch: string | null;
  death_date: string | null;
};
type EventPhotoEmbed = {
  id: string;
  storage_path: string;
  caption: string | null;
};
export type RawTimelineEvent = {
  id: string;
  title: string;
  description: string | null;
  event_date: string | null;
  event_circa: string | null;
  event_year: number;
  location: string | null;
  event_people: {
    person_id: string;
    people: TimelinePersonEmbed | TimelinePersonEmbed[];
  }[];
  event_photos: {
    sort_order: number;
    photos: EventPhotoEmbed | EventPhotoEmbed[];
  }[];
};
export type RawTimelinePhoto = {
  id: string;
  storage_path: string;
  caption: string | null;
  taken_on: string | null;
  circa: string | null;
  photo_people: {
    person_id: string;
    people: TimelinePersonEmbed | TimelinePersonEmbed[];
  }[];
};

/**
 * What the timeline is made of: events with their subjects and curated photos,
 * and the dated archive photos that aren't already curated onto an event (those
 * render under the event instead).
 */
export async function fetchTimeline(supabase: SupabaseClient): Promise<{
  events: RawTimelineEvent[];
  photos: RawTimelinePhoto[];
  error: unknown;
}> {
  const { data: eventRows, error: eventsError } = await supabase
    .from("events")
    .select(
      "id, title, description, event_date, event_circa, event_year, location, " +
        "event_people(person_id, people!inner(display_name, family_branch, death_date)), " +
        "event_photos(sort_order, photos!inner(id, storage_path, caption))",
    )
    .order("event_year", { ascending: false });

  const { data: photoRows, error: photosError } = await supabase
    .from("photos")
    .select(
      "id, storage_path, caption, taken_on, circa, " +
        "photo_people(person_id, people!inner(display_name, family_branch, death_date))",
    )
    .eq("is_archival", true)
    .or("taken_on.not.is.null,circa.not.is.null");

  const events = (eventRows ?? []) as unknown as RawTimelineEvent[];
  const curated = new Set(
    events.flatMap((ev) =>
      ev.event_photos.flatMap((ep) => many(ep.photos).map((p) => p.id)),
    ),
  );
  const photos = ((photoRows ?? []) as unknown as RawTimelinePhoto[]).filter(
    (p) => !curated.has(p.id),
  );
  return { events, photos, error: eventsError ?? photosError };
}
