import { renderEmailHtml, renderEmailText } from "@/lib/email/layout";
import type { RenderedEmail } from "@/lib/email/booking-emails";

/**
 * To a member: a family administrator just reset their sign-in security
 * (PRD 44). Sent every time, so a reset the member did not ask for never
 * passes silently. Says what happened, what to do next, and who to tell if it
 * was unexpected. No link that signs anyone in: only the site's own address.
 */
export function signInSecurityResetEmail(ctx: {
  /** Display name of the admin who did the reset. */
  adminName: string;
  /** Absolute URL of the Sign-In Security page. */
  securityUrl: string;
}): RenderedEmail {
  const content = {
    preview: "Your passkeys and authenticator app were removed",
    heading: "Your sign-in security was reset",
    paragraphs: [
      `${ctx.adminName} reset the sign-in security on your family site account. Your passkeys, authenticator app and recovery codes were removed, and you were signed out on every device.`,
      "Sign in again with an email link, then set up your authenticator app again. The private areas of the site stay closed until you do.",
      `If you did not ask for this, reply to ${ctx.adminName} or call them before doing anything else.`,
    ],
    cta: { label: "Open Sign-In Security", url: ctx.securityUrl },
  };
  return {
    subject: "Your sign-in security was reset",
    html: renderEmailHtml(content),
    text: renderEmailText(content),
  };
}
