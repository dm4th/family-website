// Changes an agent makes in two steps (PRD 43 s2a): a preview, then the same
// call again with the one-time confirmation the preview returned.
//
// The database does the work, in one transaction: it checks the confirmation,
// makes the change, and logs the call (agent_booking() is the pattern). So a
// change can't happen unlogged, and a repeated call can't make it twice. This
// file is the part every such tool shares.
//
// An agent can make both calls itself. The preview gives its person a chance to
// be asked; it doesn't prove they were. destructiveHint and the descriptions
// ask the agent's app to check with them.

import { z } from "zod";

import { LoggedAnswer, ToolFailure, type AgentContext, type ToolData } from "./registry";

/** For every tool that changes something, so apps ask the person first. */
export const CHANGES_SOMETHING = {
  readOnlyHint: false,
  destructiveHint: true,
  // Repeating a confirmed call does nothing more.
  idempotentHint: true,
} as const;

/** Add to each tool's description. */
export const TWO_STEP =
  "Two steps. Call it without confirm_token first: nothing changes, and it returns a preview of exactly what will happen and a confirm_token. Show the person the preview and ask them. Only if they agree, make the same call again, with every argument unchanged, plus confirm_token. It works once, for ten minutes.";

export const confirmToken = z
  .string()
  .max(200)
  .optional()
  .describe(
    "Leave out to get a preview. After the person has agreed to that preview, the confirm_token it returned.",
  );

/** Who wrote it, when it could be any of them. */
export const FAMILY = "family members";

/** Text a family member wrote, set apart so it can't pass for the site's own. */
export function quoted(from: string, text: string | null) {
  return text ? { written_by: from, text } : null;
}

type Outcome<T> =
  | ({ outcome: "preview"; confirm_token: string; expires_at: string } & T)
  | ({ outcome: "done" | "repeat" } & T)
  /** `sections`: the headings there are, when the one asked for isn't clear. */
  | { outcome: "refused"; message: string; sections?: string[] };

/** Call a two-step database function. It logs the call itself. */
export async function callTwoStep<T>(
  ctx: AgentContext,
  fn: string,
  tool: string,
  args: Record<string, unknown>,
  token: string | undefined,
): Promise<Outcome<T>> {
  const { data, error } = await ctx.supabase.rpc(fn, {
    p_tool: tool,
    p_args: args,
    p_confirm_token: token ?? null,
  });
  if (error || !data) {
    console.error(`[mcp] ${tool} failed`, error?.code, error?.message);
    throw new ToolFailure(
      token
        ? "The site didn't answer, so it isn't clear whether this went through. Make exactly the same call again: if it did, it won't happen twice."
        : "That didn't work, and nothing was changed. Try again in a moment.",
    );
  }
  return data as Outcome<T>;
}

/**
 * Preview or confirm one of agent_change()'s changes. `preview` says what would happen; `after`
 * runs once it has, and adds to the answer.
 */
export async function runChange<T extends { words: unknown }>(
  ctx: AgentContext,
  tool: string,
  args: Record<string, unknown>,
  token: string | undefined,
  preview: (plan: T) => ToolData,
  // A repeated call's answer has no `words`: what people wrote isn't kept.
  after: (done: Omit<T, "words">) => ToolData | Promise<ToolData>,
): Promise<LoggedAnswer> {
  const answer = await callTwoStep<T>(ctx, "agent_change", tool, args, token);
  if (answer.outcome === "refused") {
    return new LoggedAnswer(
      {
        error: "refused",
        message: answer.message,
        ...(answer.sections?.length
          ? { sections_there: { written_by: FAMILY, names: answer.sections } }
          : {}),
      },
      true,
    );
  }
  if (answer.outcome === "preview") {
    return new LoggedAnswer({
      outcome: "preview",
      nothing_changed_yet: true,
      ...preview(answer),
      confirm_token: answer.confirm_token,
      confirm_token_expires_at: answer.expires_at,
    });
  }
  return new LoggedAnswer({
    outcome: "done",
    // This call changed nothing: an earlier one with this token already had.
    already_done: answer.outcome === "repeat",
    ...(await after(answer)),
  });
}

/** True for the one call that should send a change's emails. */
export async function claimEmails(ctx: AgentContext, token: string): Promise<boolean> {
  const { data, error } = await ctx.supabase.rpc("agent_claim_emails", {
    p_confirm_token: token,
  });
  if (error) throw error;
  return data === true;
}
