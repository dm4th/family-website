// Family tools (PRD 43 s1b): the directory, the tree, stories and the timeline,
// through those pages' own reads. Members and admins only: on the site every
// one of these pages is closed to guests.
//
// Contact details stay on the site (Dan, 2026-12-25): a person's result says
// whether their page has a phone number and links to it, never the number.

import { z } from "zod";

import { displayName } from "@/lib/display-name";
import { formatLongDate } from "@/lib/dates";
import {
  fetchDirectoryProfiles,
  fetchEdges,
  fetchPeople,
  fetchPeopleWithoutLogin,
  fetchProfile,
  fetchStories,
  fetchTimeline,
  many,
  relativesOf,
  toTreePerson,
  type DirectoryProfile,
  type EdgeRow,
  type PersonRow,
  type Relative,
  type TimelinePersonEmbed,
} from "@/lib/family-data";
import { isInMemoriam, lifespan } from "@/lib/family-tree";
import { generationLabel } from "@/lib/generations";
import { dateLabel, parseYear } from "@/lib/timeline";
import { defineTool, ToolRefusal, type AgentContext } from "../registry";
import {
  READ_ONLY,
  clip,
  limitArg,
  matches,
  offsetArg,
  page,
  rows,
  searchText,
} from "./shared";

const FAMILY = ["member", "admin"] as const;

const profileUrl = (ctx: AgentContext, id: string) => `${ctx.origin}/family/${id}`;
const treeUrl = (ctx: AgentContext, id: string) => `${ctx.origin}/family/tree/${id}`;

export const searchDirectory = defineTool({
  name: "search_directory",
  title: "Search the Directory",
  description:
    "Find people in the family directory by name, branch or how they're related: members with a login, and family recorded in the tree. Returns an id for get_person. Phone numbers and emails aren't included; page_url is where to see how to reach someone.",
  roles: FAMILY,
  input: z.object({
    query: searchText,
    limit: limitArg(25, 100),
    offset: offsetArg,
  }),
  annotations: READ_ONLY,
  async run(args, ctx) {
    const [profilesRes, peopleRes] = await Promise.all([
      fetchDirectoryProfiles(ctx.supabase),
      fetchPeopleWithoutLogin(ctx.supabase),
    ]);
    const members = rows<DirectoryProfile>(profilesRes).map((p) => ({
      id: p.id,
      name: displayName(p.full_name),
      has_login: true,
      branch: p.family_branch,
      generation: p.generation ? generationLabel(p.generation) : null,
      relationship: p.relationship_notes,
      page_url: profileUrl(ctx, p.id),
    }));
    const others = rows<PersonRow>(peopleRes).map((r) => {
      const person = toTreePerson(r);
      return {
        id: r.id,
        name: r.display_name,
        has_login: false,
        branch: r.family_branch,
        lifespan: lifespan(person) || null,
        in_memoriam: isInMemoriam(person),
        page_url: treeUrl(ctx, r.id),
      };
    });
    return page(
      [
        ...members.filter((m) =>
          matches(args.query, m.name, m.branch, m.generation, m.relationship),
        ),
        ...others.filter((o) => matches(args.query, o.name, o.branch, o.lifespan)),
      ],
      args,
    );
  },
});

export const getPerson = defineTool({
  name: "get_person",
  title: "Get Person",
  description:
    "One person: branch, generation, bio, parents, spouse, children, siblings, and stories about them. Takes an id from search_directory or from another person's relatives. Contact details aren't included; page_url is where to see how to reach them.",
  roles: FAMILY,
  input: z.object({
    // guid, not uuid: Postgres takes any uuid, and so should this.
    id: z.guid().describe("The person's id, from search_directory."),
  }),
  annotations: READ_ONLY,
  async run({ id }, ctx) {
    const people = rows<PersonRow>(await fetchPeople(ctx.supabase));
    // An id is a login's (their directory page) or a tree entry's (their page
    // in the tree). Someone can have both; show the two together.
    let person = people.find((p) => p.id === id) ?? null;
    const profileId = person ? person.profile_id : id;

    let profile: {
      id: string;
      full_name: string | null;
      family_branch: string | null;
      generation: number | null;
      relationship_notes: string | null;
      phone: string | null;
      bio: string | null;
      deactivated_at: string | null;
    } | null = null;
    if (profileId) {
      const { data, error } = await fetchProfile(ctx.supabase, profileId);
      // PGRST116: no such row, or none this member may see.
      if (error && error.code !== "PGRST116") throw error;
      // The directory has no page for someone deactivated.
      if (data && !data.deactivated_at) profile = data;
    }
    if (!person && profile) {
      person = people.find((p) => p.profile_id === profile.id) ?? null;
    }
    if (!person && !profile) {
      throw new ToolRefusal(
        "No one with that id is visible to this member. search_directory lists who is.",
      );
    }

    let tree = null;
    if (person) {
      const [edgesRes, storiesRes] = await Promise.all([
        fetchEdges(ctx.supabase),
        fetchStories(ctx.supabase, { personId: person.id }),
      ]);
      const relatives = relativesOf(person.id, people, rows<EdgeRow>(edgesRes));
      const relative = (r: Relative) => ({
        id: r.id,
        name: r.displayName,
        lifespan: r.span || null,
        in_memoriam: r.inMemoriam,
      });
      const tp = toTreePerson(person);
      tree = {
        id: person.id,
        name: person.display_name,
        lifespan: lifespan(tp) || null,
        in_memoriam: isInMemoriam(tp),
        branch: person.family_branch,
        bio: person.bio,
        parents: relatives.parents.map(relative),
        spouses: relatives.spouses.map(relative),
        children: relatives.children.map(relative),
        siblings: relatives.siblings.map(relative),
        stories: rows<{ id: string; title: string }>(storiesRes).map((s) => ({
          id: s.id,
          title: s.title,
          page_url: `${ctx.origin}/family/stories/${s.id}`,
        })),
        page_url: treeUrl(ctx, person.id),
      };
    }

    return {
      name: profile ? displayName(profile.full_name) : person!.display_name,
      directory: profile && {
        id: profile.id,
        name: displayName(profile.full_name),
        branch: profile.family_branch,
        generation: profile.generation ? generationLabel(profile.generation) : null,
        relationship: profile.relationship_notes,
        bio: profile.bio,
        phone_on_site: Boolean(profile.phone),
        page_url: profileUrl(ctx, profile.id),
      },
      tree,
    };
  },
});

const MAX_TEXT = 6_000;
const KINDS = ["story", "event", "photo", "person"] as const;

export const searchFamilyHistory = defineTool({
  name: "search_family_history",
  title: "Search Family History",
  description:
    "Search the family's stories, timeline events, dated archive photos (by caption) and the people in the family tree. Returns each story or event with its text. Use kind to look at just one of them. For someone's relatives, use get_person.",
  roles: FAMILY,
  input: z.object({
    query: searchText,
    kind: z.enum(KINDS).optional().describe("Only this kind of result."),
    limit: limitArg(10, 50),
    offset: offsetArg,
  }),
  annotations: READ_ONLY,
  async run(args, ctx) {
    const wants = (kind: (typeof KINDS)[number]) => !args.kind || args.kind === kind;
    const [storiesRes, timeline, peopleRes] = await Promise.all([
      wants("story") ? fetchStories(ctx.supabase) : null,
      wants("event") || wants("photo") ? fetchTimeline(ctx.supabase) : null,
      wants("person") ? fetchPeople(ctx.supabase) : null,
    ]);
    if (timeline?.error) throw timeline.error;

    const subjects = (
      links: {
        person_id: string;
        people: TimelinePersonEmbed | TimelinePersonEmbed[];
      }[],
    ) =>
      links.flatMap((l) => {
        const p = many(l.people)[0];
        return p ? [{ id: l.person_id, name: p.display_name }] : [];
      });
    const names = (people: { name: string }[]) => people.map((p) => p.name).join("\n");

    const stories = storiesRes
      ? rows<Awaited<ReturnType<typeof fetchStories>>["data"][number]>(storiesRes)
          .map((s) => ({
            s,
            people: s.people.map((p) => ({ id: p.id, name: p.displayName })),
          }))
          .filter(({ s, people }) =>
            matches(args.query, s.title, s.body, s.authorName, names(people)),
          )
          .map(({ s, people }) => ({
            kind: "story" as const,
            id: s.id,
            title: s.title,
            recorded_by: s.authorName,
            recorded_on: formatLongDate(s.recordedOn),
            people,
            ...clip(s.body, MAX_TEXT),
            page_url: `${ctx.origin}/family/stories/${s.id}`,
          }))
      : [];

    const events = (wants("event") ? (timeline?.events ?? []) : []).flatMap((e) => {
      const people = subjects(e.event_people);
      const captions = [...e.event_photos]
        .sort((a, b) => a.sort_order - b.sort_order)
        .flatMap((ep) => many(ep.photos).flatMap((p) => (p.caption ? [p.caption] : [])));
      const date = dateLabel(e.event_date, e.event_circa, e.event_year);
      if (
        !matches(args.query, e.title, e.description, e.location, date,
          String(e.event_year), names(people), ...captions)
      ) {
        return [];
      }
      return [
        {
          kind: "event" as const,
          id: e.id,
          title: e.title,
          date,
          year: e.event_year,
          location: e.location,
          people,
          photo_captions: captions,
          ...clip(e.description, MAX_TEXT),
          page_url: `${ctx.origin}/family/timeline/events/${e.id}`,
        },
      ];
    });

    const photos = (wants("photo") ? (timeline?.photos ?? []) : []).flatMap((p) => {
      // The timeline leaves out a photo whose date holds no year.
      const year = parseYear(p.taken_on, p.circa);
      if (year === null) return [];
      const people = subjects(p.photo_people);
      const date = dateLabel(p.taken_on, p.circa, year);
      if (!matches(args.query, p.caption, date, String(year), names(people))) return [];
      return [
        {
          kind: "photo" as const,
          id: p.id,
          caption: p.caption,
          date,
          year,
          people,
          page_url: `${ctx.origin}/family/timeline`,
        },
      ];
    });

    const people = (peopleRes ? rows<PersonRow>(peopleRes) : [])
      .map((r) => ({ r, tp: toTreePerson(r) }))
      .filter(({ r, tp }) =>
        matches(args.query, r.display_name, r.bio, r.family_branch, lifespan(tp)),
      )
      .map(({ r, tp }) => ({
        kind: "person" as const,
        id: r.id,
        name: r.display_name,
        lifespan: lifespan(tp) || null,
        in_memoriam: isInMemoriam(tp),
        branch: r.family_branch,
        ...clip(r.bio, MAX_TEXT),
        page_url: treeUrl(ctx, r.id),
      }));

    return page([...stories, ...events, ...photos, ...people], args);
  },
});
