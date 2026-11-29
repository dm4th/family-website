# 44 — Strong Sign-In (Passkeys + Authenticator App)

**Phase**: 3 (foundation) · **Depends on**: nothing to build. **Owner actions before build:** enable passkeys in the Supabase dashboard and choose the **RP ID** (`mathiesonfamily.app`; it can't be changed later without breaking every enrolled passkey). Confirm TOTP MFA is enabled.
**Status**: 🟢 **ready to build: signed off by Dan (PR #63 merged 2026-11-28).** Follow the master plan's Build sequence for slice order (split out 2026-11-28 from [42](42-personal-finance-vault.md) §1 during the build-plan pass, so one session owns the shared piece).
**Used by**: [40](40-trust-document-vault.md) slice 4 (two-factor on the trust vault), [42](42-personal-finance-vault.md) (every finance policy), and [43](43-agent-connector.md) (finance and trust opt-ins at consent require a strong session).
**Parallel-safe with**: 41 and 43 slice 1. It adds an account-security page, a SQL helper and sign-in UI. It changes **no existing policy**. Consumers apply the helper in their own slices.

---

## Why this exists

The site signs people in with emailed links, so **a member's inbox is the key to their account**. Dan decided (2026-11-28) that the trust vault and the personal finance vault must require a **strong session**, and that **passkeys** should be the preferred way to get one. Three PRDs need the same building block, so it's built once, here, before any of them.

## What it delivers

1. **Passkeys.**
   - Register from **Account → Security** (Face ID / Touch ID / phone / security key): `supabase.auth.registerPasskey()`. This is the experimental API, opt-in via `auth: { experimental: { passkey: true } }`; the repo's supabase-js 2.106.1 already has it.
   - **Sign in with a passkey** on `/login`, alongside the email link (`signInWithPasskey()`). It's offered to **every member and guest**: a phishing-resistant sign-in for the whole site, not just the vaults.
   - List, rename and remove passkeys.
2. **Authenticator app (TOTP) as the fallback.** Enroll from the same page (QR code, then a 6-digit check), with **10 recovery codes** shown once. It's for devices without passkeys and for recovery.
3. **`public.is_strong_session()`**, a SQL helper (stable, security invoker). True when the JWT shows `aal = 'aal2'` (TOTP completed) **or** a passkey sign-in in `amr`. It's the single predicate every consumer's RLS calls.
4. **Step-up UI**: a reusable `<RequireStrongSession>` boundary for vault pages. If the session isn't strong, it shows "Confirm it's you" with a passkey button and a TOTP code entry, then reloads. It includes a **15-minute idle re-prompt** helper for the vault pages.
5. **Admin reset**: a site admin can remove a user's TOTP factor or passkeys when a device is lost (audited in `revisions` or a small `security_events` table). **Resetting grants the admin no access** to anyone's vault.

## First build step (pins the design)

Sign in with a passkey on the **passkey test host** (see Host check below), decode the issued access token, and record:
- the exact `amr` method value for a passkey sign-in;
- whether passkey sign-in already yields `aal2`;
- how `amr` behaves across token refresh.

Write `is_strong_session()` against what's actually observed, and put the decoded claims (no secrets) in this PRD's Implementation section. Also check what Supabase's OAuth server (43) puts in agent tokens, so an agent token can **never** satisfy this helper by accident. Agents get vault access only through 43's explicit opt-ins.

## Verification recipe

- Email-link-only session → `is_strong_session()` false. TOTP-completed → true. Passkey sign-in → true. After an admin reset → false until re-enrolled.
- **Host check:** prod serves from `https://www.mathiesonfamily.app` (the apex redirects there). The RP ID `mathiesonfamily.app` covers both hosts, but Supabase's allowed origins must list the `www` origin exactly, or registration fails on prod. Test on the `www` host.
- **Where passkeys can be tested:** Supabase only accepts origins on `mathiesonfamily.app` or a subdomain, so **`localhost` and `*.vercel.app` previews can't do passkeys** (it rejected `http://localhost:3000`). For pre-merge testing, Dan assigns a subdomain (e.g. `passkey-test.mathiesonfamily.app`) to this PR's branch in Vercel → Domains and adds it to the allowed origins. Remove both after 44 merges. TOTP and everything else can still be tested locally.
- Passkey registration and sign-in work on iPhone Safari, Android Chrome, and desktop Chrome and Safari. An origin outside the RP ID fails cleanly.
- `tsc`, `eslint` and `next build` must all pass.
- **Beta fallback:** if the passkey API breaks, TOTP still yields a strong session, so nobody is locked out of a vault.

## Likely file layout

```
supabase/migrations/<ts>_strong_session.sql      # is_strong_session(), security_events (if used)
src/lib/auth/strong-session.ts                  # client + server helpers, idle timer
src/components/auth/require-strong-session.tsx
src/app/(app)/account/security/page.tsx         # passkeys + authenticator app + recovery codes
src/app/(auth)/login/…                           # "Sign in with a passkey"
```

## Out of scope

Replacing email links entirely, phone/SMS factors (paid and weaker), and applying the helper to any table (that's the consumers' slices).
