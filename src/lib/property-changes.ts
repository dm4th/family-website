// Contacts, reminders, feedback, invitations, a property's status and videos by
// link, from the site and from a member's agent (PRD 43 s2b, s3; PRD 47 s2).
//
// The rules live in one place, the database: who may, what's required, the row
// and its history entry. A page calls them through save_change(); an agent
// through agent_change(), which adds the preview and confirmation, and which
// alone can edit one section of a property's text.

import { revalidatePath } from "next/cache";
import type { SupabaseClient } from "@supabase/supabase-js";

type SaveResult =
  | {
      ok: true;
      id: string;
      words?: { after?: Record<string, string | null> };
      /** Inviting a guest: let in at once, or sent an invitation. */
      gives?: "access" | "invitation";
    }
  | {
      ok: false;
      message: string;
      /** The fields someone else changed since `was`. */
      changed?: string[];
      /** It needs "Confirm it's you" first (PRD 44). */
      needs_strong?: boolean;
    };

/** Make a change as the signed-in browser user. The history comes with it. */
export async function saveChange(
  supabase: SupabaseClient,
  change:
    | "add_property_contact"
    | "update_property_contact"
    | "add_reminder"
    | "submit_feedback"
    // Every role the invitation form offers, not only members.
    | "invite_member"
    | "invite_guest"
    | "set_property_status"
    | "add_property_video",
  args: Record<string, string | null | Record<string, unknown>>,
  failed: string,
): Promise<SaveResult> {
  const { data, error } = await supabase.rpc("save_change", {
    p_tool: change,
    p_args: args,
  });
  if (error || !data) {
    console.error(`[${change}] save_change failed`, error?.code, error?.message);
    return { ok: false, message: failed };
  }
  return data as SaveResult;
}

/** The pages that show a property's text and contacts. */
export function refreshPropertyPages(slug: string): void {
  revalidatePath(`/properties/${slug}`);
  revalidatePath(`/properties/${slug}/edit`);
}

/** Everything a reminder change touches, so the calendars don't go stale. */
export function refreshReminderPages(slug: string): void {
  revalidatePath(`/properties/${slug}`);
  revalidatePath(`/properties/${slug}/calendar`);
  revalidatePath("/calendar");
}
