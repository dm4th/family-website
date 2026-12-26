"use server";

import { createClient } from "@/lib/supabase/server";
import { notifyFeedbackSubmitted } from "@/lib/notifications/feedback";
import { saveChange } from "@/lib/property-changes";
import type { FeedbackCategory } from "@/lib/db/schema";

const CATEGORIES: FeedbackCategory[] = ["idea", "problem", "other"];

export type FeedbackFormState =
  | { status: "idle" }
  | { status: "sent" }
  | { status: "error"; message: string };

function readText(formData: FormData, key: string): string | null {
  const v = formData.get(key);
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length ? t : null;
}

/**
 * Submit a feedback note. Any signed-in user — member OR guest — may call this
 * (feedback is the one thing guests may write). The database checks the message
 * and saves it as the caller's own; then we fire a best-effort admin email
 * whose failure can never fail the submission.
 */
export async function submitFeedback(
  _prev: FeedbackFormState,
  formData: FormData,
): Promise<FeedbackFormState> {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();
    if (authError || !user) {
      return { status: "error", message: "Please sign in to send feedback." };
    }

    const categoryRaw = readText(formData, "category") ?? "idea";
    const category = (
      CATEGORIES.includes(categoryRaw as FeedbackCategory)
        ? categoryRaw
        : "idea"
    ) as FeedbackCategory;

    const message = readText(formData, "message") ?? "";

    // Auto-captured on the client from the page they were on. Optional.
    const pageUrl = readText(formData, "page_url");

    const saved = await saveChange(
      supabase,
      "submit_feedback",
      { category, message, page_url: pageUrl },
      "Could not send your feedback. Please try again.",
    );
    if (!saved.ok) return { status: "error", message: saved.message };

    // Best-effort: alert admins. Never let a mail failure fail the submission.
    await notifyFeedbackSubmitted(supabase, {
      category,
      message,
      pageUrl,
      submittedBy: user.id,
      submitterEmail: user.email ?? null,
    });

    return { status: "sent" };
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : "Unknown error",
    };
  }
}
