// Property edits, reminders and feedback (PRD 43 s2b). Each is two-step: see
// ../two-step.ts. The rules, the sections and the history are the database's
// agent_change(); the site saves contacts, reminders and feedback by the same
// rules, through src/lib/property-changes.ts.

import { z } from "zod";

import type { FeedbackCategory, PropertyContactKind } from "@/lib/db/schema";
import { notifyFeedbackSubmitted } from "@/lib/notifications/feedback";
import { refreshPropertyPages, refreshReminderPages } from "@/lib/property-changes";
import { RECURRENCE_LABELS, parseYmd, type ReminderRecurrence } from "@/lib/reminders";
import {
  defineTool,
  LoggedAnswer,
  ToolRefusal,
  type AgentContext,
  type ToolData,
} from "../registry";
import {
  CHANGES_SOMETHING,
  TWO_STEP,
  callTwoStep,
  claimEmails,
  confirmToken,
  quoted,
} from "../two-step";
import { propertyRef, resolveProperty } from "./shared";

const MEMBERS = ["member", "admin"] as const;
const FAMILY = "family members";

/**
 * Preview or confirm one change. `preview` says what would happen; `after`
 * runs once it has, and adds to the answer.
 */
async function run<T extends { words: unknown }>(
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

type PropertyRef = { id: string; slug: string; name: string };

function onProperty(ctx: AgentContext, p: PropertyRef, page = ""): ToolData {
  return {
    property: { slug: p.slug, name: p.name },
    page_url: `${ctx.origin}/properties/${p.slug}${page}`,
  };
}

const EVERYONE_THERE =
  "Everyone who can see the property's page, guests included.";

// ---- How-to and house rules

type HowToChange = {
  property: PropertyRef;
  field: "how_to" | "guidelines";
  new_section: boolean;
  words: { section: string; saved: string; replaced: string | null };
};

function howTo(
  ctx: AgentContext,
  tool: "add_property_how_to" | "update_property_how_to",
  propertyId: string,
  args: { field: string; section: string; text: string; confirm_token?: string },
) {
  return run<HowToChange>(
    ctx,
    tool,
    {
      property_id: propertyId,
      field: args.field,
      section: args.section,
      text: args.text,
    },
    args.confirm_token,
    (c) => ({
      will_happen: c.new_section
        ? "A new section is added at the end. Nothing already there changes."
        : c.words.replaced === null
          ? "The text is added at the end of a section that's already there. Nothing already there changes."
          : "This section's text is replaced. Its heading, any smaller headings under it, and everything else stay as they are.",
      ...onProperty(ctx, c.property),
      field: c.field,
      section: c.words.section,
      new_section: c.new_section,
      text_to_save: c.words.saved,
      text_it_replaces: quoted(FAMILY, c.words.replaced),
      who_can_read_it: EVERYONE_THERE,
    }),
    (c) => {
      refreshPropertyPages(c.property.slug);
      return {
        ...onProperty(ctx, c.property),
        field: c.field,
        new_section: c.new_section,
      };
    },
  );
}

const field = z
  .enum(["how_to", "guidelines"])
  .describe("how_to is how things work here; guidelines is the house rules.");
const sectionText = (what: string) => z.string().min(1).max(20_000).describe(what);

export const addPropertyHowTo = defineTool({
  name: "add_property_how_to",
  title: "Add to a Property's How-To",
  description:
    `Add text to a property's how-to or house rules, under a section heading. If the section is there, the text goes at its end; if not, a new section goes at the end. Nothing already there changes. Read the page with get_property first, to pick the right section. Guests can read it, so no account logins or passwords. ${TWO_STEP}`,
  roles: MEMBERS,
  input: z.object({
    property: propertyRef,
    field,
    section: z.string().min(1).max(200).describe("The section's heading, without # marks, like Cleaning."),
    text: sectionText("The text to add, in Markdown, without the section's heading. Smaller headings inside it are fine."),
    confirm_token: confirmToken,
  }),
  annotations: CHANGES_SOMETHING,
  async run(args, ctx) {
    const property = await resolveProperty(ctx, args.property);
    return howTo(ctx, "add_property_how_to", property.id, args);
  },
});

export const updatePropertyHowTo = defineTool({
  name: "update_property_how_to",
  title: "Update a Property's How-To",
  description:
    `Replace the text of one section of a property's how-to or house rules. Its heading, any smaller headings under it, and every other section stay as they are. Read the section with get_property first and send all of its new text, keeping what the person didn't ask to change. To add without replacing, use add_property_how_to. ${TWO_STEP}`,
  roles: MEMBERS,
  input: z.object({
    property: propertyRef,
    field,
    section: z.string().min(1).max(200).describe("The heading of the section to replace, as it is on the page."),
    text: sectionText("The section's whole new text, in Markdown, without its heading."),
    confirm_token: confirmToken,
  }),
  annotations: CHANGES_SOMETHING,
  async run(args, ctx) {
    const property = await resolveProperty(ctx, args.property);
    return howTo(ctx, "update_property_how_to", property.id, args);
  },
});

// ---- Contacts

type Contact = {
  label: string;
  kind: PropertyContactKind;
  name: string | null;
  phone: string | null;
  email: string | null;
  notes: string | null;
};
type ContactChange = {
  property: PropertyRef;
  id: string | null;
  words: { before: Contact | null; after: Contact };
};

const contactFields = {
  label: z.string().max(200).describe("What they are, like Plumber or Caretaker."),
  kind: z
    .enum(["emergency", "on_the_ground", "service"])
    .describe("Where it shows: emergency at the top of the page, on_the_ground for people nearby, service for the directory of trades."),
  name: z.string().max(200),
  phone: z.string().max(100),
  email: z.string().max(320),
  notes: z.string().max(2000),
};

function contact(
  ctx: AgentContext,
  tool: "add_property_contact" | "update_property_contact",
  args: Record<string, unknown>,
  token: string | undefined,
) {
  return run<ContactChange>(
    ctx,
    tool,
    args,
    token,
    ({ property, words: { before, after } }) => ({
      will_happen: before
        ? "The contact is changed as shown. Its other details stay as they are."
        : "The contact is added to the property's page.",
      ...onProperty(ctx, property),
      ...(before
        ? {
            contact: quoted(FAMILY, [before.label, before.name].filter(Boolean).join(", ")),
            changes: (Object.keys(after) as (keyof Contact)[])
              .filter((k) => before[k] !== after[k])
              .map((k) => ({ field: k, from: quoted(FAMILY, before[k]), to: after[k] })),
          }
        : { contact_to_save: after }),
      who_can_read_it: EVERYONE_THERE,
    }),
    ({ property, id }) => {
      refreshPropertyPages(property.slug);
      return { ...onProperty(ctx, property), contact_id: id };
    },
  );
}

export const addPropertyContactTool = defineTool({
  name: "add_property_contact",
  title: "Add a Property Contact",
  description:
    `Add someone to call to a property's page, like a plumber or a caretaker. Check get_property first: if they're there, use update_property_contact. ${TWO_STEP}`,
  roles: MEMBERS,
  input: z.object({
    property: propertyRef,
    ...contactFields,
    kind: contactFields.kind.default("on_the_ground"),
    name: contactFields.name.optional(),
    phone: contactFields.phone.optional(),
    email: contactFields.email.optional(),
    notes: contactFields.notes.optional(),
    confirm_token: confirmToken,
  }),
  annotations: CHANGES_SOMETHING,
  async run({ property: ref, confirm_token, ...fields }, ctx) {
    const property = await resolveProperty(ctx, ref);
    return contact(
      ctx,
      "add_property_contact",
      { property_id: property.id, ...fields },
      confirm_token,
    );
  },
});

export const updatePropertyContactTool = defineTool({
  name: "update_property_contact",
  title: "Update a Property Contact",
  description:
    `Change details of one of a property's contacts. Send only what changes; the rest stays. An empty string clears a detail. It can't delete a contact. ${TWO_STEP}`,
  roles: MEMBERS,
  input: z.object({
    contact_id: z.guid().describe("The contact's id, from get_property."),
    ...z.object(contactFields).partial().shape,
    confirm_token: confirmToken,
  }),
  annotations: CHANGES_SOMETHING,
  run: ({ confirm_token, ...args }, ctx) =>
    contact(ctx, "update_property_contact", args, confirm_token),
});

// ---- Reminders

type ReminderChange = {
  property: PropertyRef;
  id: string | null;
  due_date: string;
  recurrence: ReminderRecurrence;
  words: { title: string; notes: string | null };
};

export const addReminder = defineTool({
  name: "add_reminder",
  title: "Add a Property Reminder",
  description:
    `Add a dated reminder to a property's calendar, like a bill or a seasonal job, once or repeating. Members see it, guests don't. ${TWO_STEP}`,
  roles: MEMBERS,
  input: z.object({
    property: propertyRef,
    title: z.string().min(1).max(200).describe("A short name, like Water bill."),
    due_date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .describe("The day it's due, or first due if it repeats, as YYYY-MM-DD."),
    repeats: z.enum(["none", "monthly", "quarterly", "annually"]).default("none"),
    notes: z.string().max(2000).optional(),
    confirm_token: confirmToken,
  }),
  annotations: CHANGES_SOMETHING,
  async run(args, ctx) {
    if (!parseYmd(args.due_date)) {
      throw new ToolRefusal("That isn't a real date. Use YYYY-MM-DD.");
    }
    const property = await resolveProperty(ctx, args.property);
    return run<ReminderChange>(
      ctx,
      "add_reminder",
      {
        property_id: property.id,
        title: args.title,
        due_date: args.due_date,
        recurrence: args.repeats,
        notes: args.notes ?? null,
      },
      args.confirm_token,
      (r) => ({
        will_happen: "The reminder is added to the property's calendar.",
        ...onProperty(ctx, r.property, "/calendar"),
        reminder_to_save: {
          title: r.words.title,
          due_date: r.due_date,
          repeats: RECURRENCE_LABELS[r.recurrence],
          notes: r.words.notes,
        },
        who_can_read_it: "Family members, not guests.",
      }),
      (r) => {
        refreshReminderPages(r.property.slug);
        return { ...onProperty(ctx, r.property, "/calendar"), reminder_id: r.id };
      },
    );
  },
});

// ---- Feedback

type FeedbackChange = {
  id: string | null;
  category: FeedbackCategory;
  words: { message: string };
};

/**
 * The site's own feedback emails, unless an earlier call already took them on.
 * Never throws: the feedback stands whatever happens to its emails.
 */
async function feedbackEmails(
  ctx: AgentContext,
  feedback: Omit<FeedbackChange, "words">,
  token: string,
): Promise<"sent" | "not_sent" | "already_handled"> {
  try {
    if (!(await claimEmails(ctx, token))) return "already_handled";
    const { data, error } = await ctx.supabase
      .from("feedback")
      .select("message")
      .eq("id", feedback.id as string)
      .single();
    if (error) throw error;
    const sent = await notifyFeedbackSubmitted(ctx.supabase, {
      category: feedback.category,
      message: data.message,
      pageUrl: null,
      submittedBy: ctx.identity.userId,
      submitterEmail: ctx.identity.email,
    });
    return sent ? "sent" : "not_sent";
  } catch (err) {
    console.error("[mcp] feedback emails failed", err);
    return "not_sent";
  }
}

export const submitFeedbackTool = defineTool({
  name: "submit_feedback",
  title: "Send Feedback",
  description:
    `Send the people who look after the site an idea, a problem or a note about the site itself, as this member. It emails them. Not for changes to a property: the other tools make those. ${TWO_STEP}`,
  roles: MEMBERS,
  input: z.object({
    category: z.enum(["idea", "problem", "other"]).default("idea"),
    message: z.string().min(1).max(2000).describe("The note, in the member's words."),
    confirm_token: confirmToken,
  }),
  annotations: CHANGES_SOMETHING,
  run: ({ confirm_token, ...args }, ctx) =>
    run<FeedbackChange>(
      ctx,
      "submit_feedback",
      args,
      confirm_token,
      (f) => ({
        will_happen: "The note is sent, from this member. It can't be taken back.",
        category: f.category,
        message_to_send: f.words.message,
        emails_go_to: ["the people who look after the site"],
      }),
      async (f) => ({
        feedback_id: f.id,
        emails: await feedbackEmails(ctx, f, confirm_token as string),
      }),
    ),
});
