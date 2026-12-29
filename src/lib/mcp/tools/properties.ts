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
import { defineTool, type AgentContext, type ToolData } from "../registry";
import {
  READ_ONLY,
  limitArg,
  mostMatching,
  offsetArg,
  page,
  propertyRef,
  questionWords,
  resolveProperty,
  rows,
  type PropertyListRow,
} from "./shared";
import { describeVideo, videoFound, videoWords, type VideoRow } from "./videos";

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

/** Everything the tools say about one property, and its videos' rows to search. */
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
  const videos = rows<VideoRow>(videosRes);
  const property = {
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
    how_to_videos: videos.map(describeVideo),
  };
  return { property, videos };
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
    "One property in full: address, description, how things work, house rules, amenities, Wi-Fi, contacts (emergency, on the ground, service) and how-to videos: each one's link, and its summary, steps and when it matters once a family member has approved them. For dates, use get_availability.",
  roles: EVERYONE,
  input: z.object({ property: propertyRef }),
  annotations: READ_ONLY,
  async run({ property }, ctx) {
    const { slug } = await resolveProperty(ctx, property);
    return { property: (await readProperty(ctx, slug)).property };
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
    "Search how things work across the properties: how-to notes, house rules, descriptions, contacts, and how-to videos with their steps and transcripts. Returns the matching sections, and for a video its link, its approved steps, or the part of its transcript that matches. Use it for questions like 'how do I turn on the water', 'how do I clean the grill' or 'who fixes the boiler'.",
  roles: EVERYONE,
  input: z.object({
    query: z
      .string()
      .max(200)
      .optional()
      .describe("A question or a few key words. Small words like 'how do I' are ignored. Leave out to list everything."),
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
    const words = questionWords(args.query);

    // Everything there is, with the words to search it by.
    const all = properties.flatMap(({ property: p, videos }) => {
      const at = { property: { slug: p.slug, name: p.name }, page_url: p.page_url };
      const docs = (
        [
          ["how_to", p.how_to],
          ["guidelines", p.guidelines],
          ["description", p.description],
        ] as const
      ).flatMap(([source, text]) =>
        sections(text).map((s) => ({
          fields: [s.text],
          answer: () => ({ ...at, source, heading: s.heading, text: s.text }) as ToolData,
        })),
      );
      const clips = videos.map((v) => ({
        fields: videoWords(v),
        answer: (): ToolData => ({ ...at, source: "video", ...videoFound(v, words) }),
      }));
      const contacts = Object.values(p.contacts)
        .flat()
        .map((c) => ({
          fields: [c.label, c.name, c.notes],
          answer: (): ToolData => ({ ...at, source: "contact", ...c }),
        }));
      return [...docs, ...clips, ...contacts];
    });
    const { found, partial } = mostMatching(words, all);
    const { results, ...counts } = page(found, args);
    return {
      ...counts,
      ...(partial ? { about_these: "Nothing has every word of the query. These have most of them." } : {}),
      results: results.map((r) => r.answer()),
    };
  },
});
