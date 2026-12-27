// The site is for people. A connected agent's token (PRD 43, one carrying
// `client_id`) works at /api/mcp and nowhere else, so as a session cookie it
// counts as signed out. Every server-side client reads its cookies through
// here: proxy.ts and lib/supabase/server.ts.

import { combineChunks, isChunkLike, stringFromBase64URL } from "@supabase/ssr";

type Cookie = { name: string; value: string };

const SESSION = /^(sb-.+-auth-token)(?:\.\d+)?$/;

/** The request's cookies, without any session that belongs to an agent. */
export async function personCookies<T extends Cookie>(all: T[]): Promise<T[]> {
  const sessions = new Set(all.flatMap((c) => c.name.match(SESSION)?.[1] ?? []));
  let kept = all;
  for (const key of sessions) {
    // The same reading @supabase/ssr does.
    const value = await combineChunks(key, (name) => all.find((c) => c.name === name)?.value);
    if (value && isAgentSession(value)) {
      kept = kept.filter((c) => !isChunkLike(c.name, key));
    }
  }
  return kept;
}

// A session that can't be read isn't one the site could use, so leaving it out
// changes nothing for a person.
function isAgentSession(value: string): boolean {
  try {
    const session = JSON.parse(
      value.startsWith("base64-") ? stringFromBase64URL(value.slice("base64-".length)) : value,
    );
    return Boolean(JSON.parse(stringFromBase64URL(session.access_token.split(".")[1])).client_id);
  } catch {
    return true;
  }
}
