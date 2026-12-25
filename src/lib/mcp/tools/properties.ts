// Property tools (PRD 43 s1b): what the property pages show, through the same
// reads. A guest sees the properties they hold a grant for; RLS decides.
//
// Wi-Fi passwords and any door, gate or alarm codes on a property's page are
// returned like the rest of it (Dan, 2026-12-25).

import { z } from "zod";

import {
  fetchProperties,
  fetchPropertyBySlug,
  fetchPropertyContacts,
  fetchPropertyVideos,
  groupContacts,
  type ContactRow,
} from "@/lib/properties";
import { youTubeWatchUrl } from "@/lib/youtube/ids";
import { defineTool, type AgentContext } from "../registry";
import {
  READ_ONLY,
  limitArg,
  matches,
  offsetArg,
  page,
  propertyRef,
  resolveProperty,
  rows,
  searchText,
  type PropertyListRow,
} from "./shared";

const EVERYONE = ["member", "admin", "guest"] as const;

function pageUrl(ctx: AgentContext, slug: string): string {
  return `${ctx.origin}/properties/${slug}`;
}

type PropertyRow = {
  id: string;
  slug: string;
  name: string;
  location: string | null;
  address: string | null;
  description: string | null;
  how_to: string | null;
  guidelines: string | null;
  amenities: string[] | null;
  wifi_network: string | null;
  wifi_password: string | null;
  status: string;
};
type VideoRow = { id: string; youtube_id: string; title: string };

/** Everything the tools say about one property. */
async function readProperty(ctx: AgentContext, slug: string) {
  const { data, error } = await fetchPropertyBySlug(ctx.supabase, slug);
  if (error) throw error;
  const p = data as PropertyRow;
  const [contactsRes, videosRes] = await Promise.all([
    fetchPropertyContacts(ctx.supabase, p.id),
    fetchPropertyVideos(ctx.supabase, p.id),
  ]);
  const contact = (c: ContactRow) => ({
    id: c.id,
    label: c.label,
    name: c.name,
    phone: c.phone,
    email: c.email,
    notes: c.notes,
  });
  const groups = groupContacts(rows<ContactRow>(contactsRes));
  return {
    id: p.id,
    slug: p.slug,
    name: p.name,
    location: p.location,
    address: p.address,
    status: p.status,
    page_url: pageUrl(ctx, p.slug),
    description: p.description,
    how_to: p.how_to,
    guidelines: p.guidelines,
    amenities: p.amenities ?? [],
    wifi: p.wifi_network
      ? { network: p.wifi_network, password: p.wifi_password }
      : null,
    contacts: {
      emergency: groups.emergency.map(contact),
      on_the_ground: groups.ground.map(contact),
      service: groups.service.map(contact),
    },
    how_to_videos: rows<VideoRow>(videosRes).map((v) => ({
      id: v.id,
      title: v.title,
      url: youTubeWatchUrl(v.youtube_id),
    })),
  };
}

export const listProperties = defineTool({
  name: "list_properties",
  title: "List Properties",
  description:
    "The family properties this person can see: name, location, status and slug. Start here to get the slug other property tools take.",
  roles: EVERYONE,
  input: z.object({}),
  annotations: READ_ONLY,
  async run(_args, ctx) {
    const list = rows<PropertyListRow>(await fetchProperties(ctx.supabase));
    return {
      properties: list.map((p) => ({
        id: p.id,
        slug: p.slug,
        name: p.name,
        location: p.location,
        status: p.status,
        page_url: pageUrl(ctx, p.slug),
      })),
    };
  },
});

export const getProperty = defineTool({
  name: "get_property",
  title: "Get Property",
  description:
    "One property in full: address, description, how things work, house rules, amenities, Wi-Fi, contacts (emergency, on the ground, service) and how-to videos with links. For dates, use get_availability.",
  roles: EVERYONE,
  input: z.object({ property: propertyRef }),
  annotations: READ_ONLY,
  async run({ property }, ctx) {
    const { slug } = await resolveProperty(ctx, property);
    return { property: await readProperty(ctx, slug) };
  },
});

/** Split a document into its headed sections, so a match can say where it is. */
function sections(text: string | null): { heading: string | null; text: string }[] {
  if (!text) return [];
  const out: { heading: string | null; text: string }[] = [];
  for (const line of text.split("\n")) {
    const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*$/.exec(line);
    if (h || out.length === 0) out.push({ heading: h?.[1] ?? null, text: line });
    else out[out.length - 1].text += `\n${line}`;
  }
  return out
    .map((s) => ({ ...s, text: s.text.trim() }))
    .filter((s) => s.text);
}

export const searchHowTo = defineTool({
  name: "search_how_to",
  title: "Search How-Tos",
  description:
    "Search how things work across the properties: how-to notes, house rules, descriptions, contacts and how-to video titles. Returns the matching sections. Use it for questions like 'how do I turn on the water' or 'who fixes the boiler'.",
  roles: EVERYONE,
  input: z.object({
    query: searchText,
    property: propertyRef.optional(),
    limit: limitArg(10, 50),
    offset: offsetArg,
  }),
  annotations: READ_ONLY,
  async run(args, ctx) {
    const slugs = args.property
      ? [(await resolveProperty(ctx, args.property)).slug]
      : rows<PropertyListRow>(await fetchProperties(ctx.supabase)).map((p) => p.slug);
    const properties = await Promise.all(slugs.map((slug) => readProperty(ctx, slug)));

    const found = properties.flatMap((p) => {
      const at = { property: { slug: p.slug, name: p.name }, page_url: p.page_url };
      const docs = (
        [
          ["how_to", p.how_to],
          ["guidelines", p.guidelines],
          ["description", p.description],
        ] as const
      ).flatMap(([source, text]) =>
        sections(text)
          .filter((s) => matches(args.query, s.text))
          .map((s) => ({ ...at, source, heading: s.heading, text: s.text })),
      );
      const videos = p.how_to_videos
        .filter((v) => matches(args.query, v.title))
        .map((v) => ({ ...at, source: "video" as const, ...v }));
      const contacts = Object.values(p.contacts)
        .flat()
        .filter((c) => matches(args.query, c.label, c.name, c.notes))
        .map((c) => ({ ...at, source: "contact" as const, ...c }));
      return [...docs, ...videos, ...contacts];
    });
    return page(found, args);
  },
});
