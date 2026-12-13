// Returning to an agent's consent page after signing in (PRD 43).
//
// When a signed-out member's agent sends them to /oauth/consent, proxy.ts
// sends them to /login and remembers the consent URL in a short-lived
// httpOnly cookie. The sign-in paths (email link and Google via
// /auth/callback, passkey on the login page) read it back here and go there
// instead of the home page.
//
// Only the consent page, with a well-formed authorization_id, is ever
// accepted, so the cookie can't be turned into an open redirect.

export const CONSENT_RETURN_COOKIE = "fam_consent_return";

const CONSENT_PATH = /^\/oauth\/consent\?authorization_id=[A-Za-z0-9_-]{1,128}$/;

/** The value if it's a consent-page return path, otherwise null. */
export function consentReturnPath(value: string | null | undefined): string | null {
  if (!value) return null;
  return CONSENT_PATH.test(value) ? value : null;
}
