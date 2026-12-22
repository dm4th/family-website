import { renderEmailHtml, renderEmailText, type EmailContent } from "@/lib/email/layout";
import type { RenderedEmail } from "@/lib/email/booking-emails";

// My Finances notices (PRD 42). They say that something happened and who did
// it. They never carry a file name, a figure or anything from a document:
// email is exactly the place this vault is built not to trust.

const FOOTER =
  "You're receiving this because it concerns your private finances on the family site. These notices can't be turned off.";

function render(subject: string, content: EmailContent): RenderedEmail {
  const full: EmailContent = { ...content, mode: "advisory", footer: FOOTER };
  return {
    subject,
    html: renderEmailHtml(full),
    text: renderEmailText(full),
  };
}

/** To the owner, whenever a share is added or removed. */
export function financeShareEmail(ctx: {
  change: "added" | "revoked";
  granteeName: string;
  /** "Estate Plan", or null for everything. */
  sectionLabel: string | null;
  url: string;
}): RenderedEmail {
  const what = ctx.sectionLabel
    ? `the ${ctx.sectionLabel} section of your finances`
    : "all of your finances";
  const added = ctx.change === "added";
  return render(
    added ? "Your finances were shared" : "A share of your finances was removed",
    {
      preview: added
        ? `${ctx.granteeName} can now view part of your finances`
        : `${ctx.granteeName}'s access was removed`,
      heading: added
        ? "Your finances were shared"
        : "A share of your finances was removed",
      paragraphs: [
        added
          ? `${ctx.granteeName} can now view ${what}. They can look, but not change anything.`
          : `${ctx.granteeName}'s access to ${what} was removed.`,
        added
          ? "If you didn't do this, open My Finances, remove the share, and tell a family administrator straight away."
          : "If you didn't do this, tell a family administrator straight away.",
      ],
      cta: { label: "Open My Finances", url: ctx.url },
    },
  );
}

/** To the person who just opened My Finances from a browser we haven't seen. */
export function financeNewDeviceEmail(ctx: { url: string }): RenderedEmail {
  return render("My Finances was opened from a new browser", {
    preview: "A browser we haven't seen before opened My Finances",
    heading: "My Finances was opened from a new browser",
    paragraphs: [
      "Someone signed in as you, confirmed it with your authenticator app or passkey, and opened My Finances from a browser we haven't seen before.",
      "If that was you, there's nothing to do. You'll also see this after clearing your browser's cookies.",
      "If it wasn't you, call a family administrator now and ask them to reset your sign-in security.",
    ],
    cta: { label: "Open My Finances", url: ctx.url },
  });
}

/** To an owner, when someone they share with opens it from a new browser. */
export function financeGranteeNewDeviceEmail(ctx: {
  granteeName: string;
  url: string;
}): RenderedEmail {
  return render("Your shared finances were opened from a new browser", {
    preview: `${ctx.granteeName} used a browser we haven't seen before`,
    heading: "Your shared finances were opened from a new browser",
    paragraphs: [
      `${ctx.granteeName}, who you share finances with, opened them from a browser we haven't seen before.`,
      `This is normal when someone gets a new phone or computer. If it seems wrong, check with ${ctx.granteeName}, and remove the share if you're unsure.`,
    ],
    cta: { label: "Open My Finances", url: ctx.url },
  });
}
