import { createClient } from "@/lib/supabase/server";
import { fetchStories } from "@/lib/family-data";
import { storySnippet, type StorySummary } from "./story-list";

/**
 * Load story summaries for a surface, as the signed-in viewer. Scoping options
 * are fetchStories()'s: the whole hub by default, or one person, album or event.
 */
export async function loadStorySummaries(
  opts?: Parameters<typeof fetchStories>[1],
): Promise<StorySummary[]> {
  const { data } = await fetchStories(await createClient(), opts);
  return data.map((s) => ({
    id: s.id,
    title: s.title,
    authorName: s.authorName,
    recordedOn: s.recordedOn,
    snippet: storySnippet(s.body),
    people: s.people,
  }));
}
