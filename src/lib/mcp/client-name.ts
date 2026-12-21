// An OAuth client's display name (PRD 43). Any app picks its own name at
// dynamic registration, up to 1,024 characters in Supabase Auth, so clamp it
// before showing it: a long name must never push the consent page's return
// host, or the Disconnect button, out of view.

const MAX = 60;

export function agentDisplayName(name: string | null | undefined, fallback: string): string {
  const clean = (name ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return fallback;
  return clean.length > MAX ? `${clean.slice(0, MAX - 1).trimEnd()}…` : clean;
}
