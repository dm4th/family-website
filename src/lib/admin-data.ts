// What the Admin pages read, shared with the agent connector (PRD 43 s3). RLS
// decides what the caller gets: only a site admin sees everyone's feedback.

import type { SupabaseClient } from "@supabase/supabase-js";

import type { FeedbackCategory, FeedbackStatus } from "@/lib/db/schema";
import type { ViewerRole } from "@/lib/guest";

export type RosterRow = {
  id: string;
  full_name: string | null;
  email: string;
  role: ViewerRole;
  family_branch: string | null;
  generation: number | null;
  deactivated_at: string | null;
  onboarded_at: string | null;
};

/** Everyone with an account, turned-off ones last. */
export function fetchRoster(supabase: SupabaseClient) {
  return supabase
    .from("profiles")
    .select(
      "id, full_name, email, role, family_branch, generation, deactivated_at, onboarded_at",
    )
    .order("deactivated_at", { ascending: true, nullsFirst: true })
    .order("full_name", { ascending: true });
}

/** Who has actually made it into the family tree (PRD 39). */
export function fetchTreeProfileIds(supabase: SupabaseClient) {
  return supabase
    .from("people")
    .select("profile_id")
    .not("profile_id", "is", null);
}

/**
 * What's still unfinished about a member's own setup (PRD 39). Surfaced on the
 * roster because the failure mode is invisible otherwise: the member we lost
 * looked like an ordinary row with a blank name for weeks. Guests are exempt:
 * they have no tree to be in.
 */
export function onboardingGap(
  row: Pick<RosterRow, "role" | "full_name" | "family_branch" | "generation"> & {
    in_tree?: boolean;
  },
): string | null {
  if (row.role === "guest") return null;
  if (!row.full_name?.trim() || !row.family_branch) return "No name yet";
  if (row.generation == null) return "No generation";
  if (row.in_tree === false) return "Not in the tree";
  return null;
}

type Submitter = { full_name: string | null; email: string | null };

export type FeedbackQueueRow = {
  id: string;
  category: FeedbackCategory;
  message: string;
  page_url: string | null;
  status: FeedbackStatus;
  created_at: string;
  profiles: Submitter | Submitter[] | null;
};

/** The feedback queue, newest first. */
export function fetchFeedback(supabase: SupabaseClient) {
  return supabase
    .from("feedback")
    .select(
      `id, category, message, page_url, status, created_at,
       profiles:created_by ( full_name, email )`,
    )
    .order("created_at", { ascending: false });
}
