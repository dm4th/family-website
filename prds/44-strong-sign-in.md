# 44 — Strong Sign-In (Passkeys + Authenticator App)

**Phase**: 3 (foundation) · **Depends on**: nothing to build. **Owner actions before build:** enable passkeys in the Supabase dashboard and choose the **RP ID** (`mathiesonfamily.app`; it can't be changed later without breaking every enrolled passkey). Confirm TOTP MFA is enabled.
**Status**: 🔍 **built 2026-11-29, in review (PR #69).** Not yet applied to prod. The on-device passkey checks in "Still to verify on a device" below are open and need the passkey test host. Signed off by Dan (PR #63 merged 2026-11-28).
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
3. **`public.is_strong_session()`**, a SQL helper (stable, security invoker). True when the JWT shows `aal = 'aal2'` (TOTP completed), **or** a passkey sign-in in `amr` on an account that also has a verified authenticator app (amended 2026-11-29, see Implementation → Decision). It's the single predicate every consumer's RLS calls.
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

---

## Implementation (2026-11-29, PR #69)

### What a strong session looks like (the "first build step")

The build session had no passkey test host and no device, so the claims below were **read from the Supabase Auth server source** (`supabase/auth`, `master` on 2026-11-29: `internal/models/factor.go`, `amr.go`, `sessions.go`, `internal/tokens/service.go`, `internal/api/passkey_authentication.go`). They are **not yet observed on a real token**. Confirming them on the test host is the first item under "Still to verify on a device".

| Question | Answer from the source |
|---|---|
| `amr` method for a passkey sign-in | `passkey` (`PasskeyLogin`), e.g. `"amr":[{"method":"passkey","timestamp":1764400000}]` |
| Does a passkey sign-in yield `aal2`? | **No.** `IsAAL2Claim()` counts only `totp`, `mfa/phone`, `mfa/webauthn` and `mfa/recovery_code`. A passkey session is `aal1`, so the helper has to read `amr` itself (and, per the decision below, also requires a verified app). |
| `amr` across token refresh | Kept. `amr` and `aal` are rebuilt from `auth.mfa_amr_claims` (rows keyed by session) on every token issue, including refresh. |
| Authenticator app verified | `"aal":"aal2"`, and `amr` gains `{"method":"totp",...}`. |
| OAuth server (43) agent tokens | Carry a `client_id` claim and the method `oauth_provider/authorization_code`. The helper returns false on either, so an agent token can never be strong, even if it somehow carried `aal2`. |

### `public.is_strong_session()`

Stable, security invoker, `search_path = ''`, executable by `authenticated` only. True only when all of these hold:

1. an ordinary user token: `role = authenticated`, not anonymous, no `client_id`, no `oauth_provider/authorization_code` in `amr`;
2. **either** `aal = 'aal2'` (an authenticator-app code was verified in this session), **or** `amr` contains `passkey` **and the account has a verified authenticator app** (both `amr` shapes, objects and bare strings, are read);
3. the token's `iat` is later than the account's last reset (see below). A missing `iat` is false.

The "has a verified app" check is `public.has_verified_authenticator()`: stable, **security definer**, `search_path = ''`, no arguments. It answers only about `auth.uid()` and returns one boolean (`auth.mfa_factors` row with `status = 'verified'` and `factor_type = 'totp'`). An app that was enrolled but never verified doesn't count.

Consumers call it as `(select public.is_strong_session())` in their policies. **This PRD applies it to no table.**

### Decision: a passkey is strong only with an authenticator app (Dan, PR #69, 2026-11-29)

Found while reading the Auth server source:

- Supabase lets an email-link (`aal1`) session **enroll an authenticator app when the account has none**, and **register a passkey when the account has no authenticator app** (`requirePasskeyManagementAAL` only demands `aal2` "when MFA is enabled").
- So on an account with no app, someone who gets into the member's email could add their own passkey. `is_strong_session()` can't tell their passkey from the member's.
- Once an app is verified, adding a factor, adding or removing a passkey, and removing the app all need `aal2`.

Dan chose **option 1, plus the enrollment email**:

- An authenticator-app session (`aal2`) is strong on its own. A passkey sign-in is strong **only when the account also has a verified authenticator app**. A passkey with no app is not strong.
- **Whoever enrolls the first app on an account owns its strong status**, so vault users enroll right after 44 merges (owner action in the master plan, reworded).
- **Enrollment email:** Supabase's notification for a factor being enrolled (and unenrolled) must be on. It is a **dashboard setting**, not something a PR can carry: `supabase/config.toml` here holds only the project ref, and pushing auth config from it would overwrite the live settings. It is listed as an owner action in the master plan. Supabase has no equivalent notification for a passkey being added; with the rule above that no longer matters for the vaults, since a passkey can't be added to an app-protected account without a code, and a passkey on an app-less account opens nothing.
- **An admin reset emails the member** every time (`signInSecurityResetEmail`, sent from `resetStrongSignIn` through Resend).
- **Copy:** Account → Sign-In Security leads with the authenticator app, says plainly that it is what opens the private areas and that a passkey alone doesn't (anyone with your email could add one), says Face ID is all you need once the app is set up, and mentions the iPhone's Passwords app. Nothing claims an account without an app is safe if the email is compromised.
- **`<RequireStrongSession>`** shows an authenticator-app explanation, not the step-up prompt, to a user with no app. Consumers pass their own wording through the `noAuthenticator` prop (40 s4 and 42 specify theirs).

### Decisions made during the build

- **A reset un-strongs tokens at once.** A reset deletes the account's sessions, but an access token already issued lives up to an hour. So resets are recorded in `security_events`, and the helper rejects any token issued before the latest reset. A lost device stops being strong the moment the admin clicks, not an hour later. The helper reads the caller's own event rows through the table's select policy, which is why it can stay security invoker.
- **Recovery codes are ours, not Supabase's.** The Auth server has native recovery codes on `master`, but supabase-js 2.106.1 has no API for them and we can't tell whether the hosted project has them switched on. So: `strong_session_recovery_codes` holds SHA-256 hashes of 10 codes (`XXXXX-XXXXX`, 50 bits each), minted by `generate_recovery_codes()` (needs an `aal2` session) and shown once.
- **What a recovery code does:** `redeem_recovery_code()` removes the owner's authenticator app and signs out their other sessions, so they can set up a new app. It does **not** make the session strong by itself, which keeps `is_strong_session()` a pure statement about the token. Five wrong codes in an hour lock redemption for that hour.
- **Admin reset is a definer RPC, not a service-role key** (same reasoning as PRD 26). `admin_reset_strong_signin(uuid)` deletes the member's `auth.mfa_factors`, `auth.webauthn_credentials`, recovery codes and sessions, and writes a `security_events` row. It only deletes, so it grants the admin nothing. The roster shows what each member has enrolled (counts, via `admin_strong_signin_status()`) and offers **Reset Sign-In** only where there is something to reset.
- **`security_events` rather than `revisions`**, because the helper needs to query it by user and time, and `revisions` is a field-diff log.
- **The idle re-prompt is a screen lock.** `StrongSessionIdleGuard` unmounts the vault content after 15 minutes without a tap, key or scroll (tracked in `sessionStorage`, so a reload doesn't dodge it) and shows "Confirm it's you". It protects an open tab. It is not an authorization rule, and consumers must not treat it as one.
- **A passkey step-up is a full passkey sign-in**, so it replaces the session. If the passkey picked belongs to a different account (shared family computer), the browser is signed out and sent to `/login` rather than switched silently.
- **Login hierarchy:** the email link stays the primary button, because it works for everyone. "Sign In with a Passkey" sits below it, and is left off the invitation arrival (`?email=`), where the person can't have one yet.
- **Guests** can reach `/account/*` (added to the guest allow-list in the middleware), since passkeys are offered to everyone.
- **Enrolling an authenticator app signs out the member's other devices.** That is Supabase's behavior (it deletes the user's sessions below `aal2`), and the setup screen says so.

### Key files

```
supabase/migrations/20261129000001_strong_session.sql   # helper, security_events, recovery codes, admin reset
supabase/tests/prd44-strong-session.sql                 # 42-check negative suite
src/lib/supabase/client.ts                              # experimental passkey flag on the browser client
src/lib/auth/strong-session.ts                          # client-safe: confirm helpers, error copy, idle bookkeeping
src/lib/auth/strong-session-server.ts                   # isStrongSession() (asks the database)
src/components/auth/require-strong-session.tsx          # <RequireStrongSession> server boundary
src/components/auth/confirm-identity.tsx                # "Confirm it's you" panel
src/components/auth/set-up-authenticator-prompt.tsx     # default explanation for a user with no app
src/lib/email/security-email.ts                         # "your sign-in security was reset" email
src/components/auth/strong-session-idle-guard.tsx       # 15-minute idle re-prompt
src/app/(app)/account/security/                         # Sign-In Security page
src/app/(auth)/login/login-form.tsx                     # "Sign In with a Passkey"
src/app/(app)/admin/{actions.ts,members-section.tsx,page.tsx}   # Reset Sign-In
```

### How a consumer uses it (40 s4, 42, 43)

```sql
-- in the consumer's own migration
create policy "trust_documents: strong session" on public.trust_documents
  as restrictive for all to authenticated
  using ((select public.is_strong_session()))
  with check ((select public.is_strong_session()));
```

```tsx
// in the vault page
<RequireStrongSession noAuthenticator={<TrustVaultNeedsApp />}>
  <VaultContents />
</RequireStrongSession>
```

`noAuthenticator` is optional; without it a user with no app sees the shared explanation. The boundary never renders its children for a weak session, so no vault query runs. RLS is still the guarantee.

### Verification done

- `tsc`, `eslint` and `next build` pass.
- The negative suite passes 42 of 42 (including: passkey with no app is false, with a verified app true, with an unverified app false, and false again after an admin reset removes the app) against a local Postgres 16 with stand-ins for the `auth` schema (`auth.jwt()`, `auth.uid()`, `auth.sessions`, `auth.mfa_factors`, `auth.webauthn_credentials`). It has **not** been run against a real Supabase database. Output is in the PR.
- The login page renders, and the passkey button fails cleanly with a plain-language message when the ceremony can't complete.

### Still to verify on a device (needs the passkey test host)

These need Dan to point a subdomain at this branch and add it to Supabase's allowed origins (see Verification recipe). Nothing below could be checked from the build container.

1. **Decode a real passkey token** and confirm `amr` contains `passkey` and `aal` is `aal1`. If the hosted Auth version differs from `master`, adjust the helper.
2. **Confirm on the real project that an app-protected account refuses** a new factor, a new passkey and removal of the app from an email-link session (the source says it does; the decision above depends on it).
3. **Do the definer functions have rights on `auth.mfa_factors` and `auth.webauthn_credentials` in prod?** `has_verified_authenticator()` needs select on `auth.mfa_factors` (if it lacks it, every passkey session reads as not strong, which fails closed), and the reset functions need delete. PRD 26's `revoke_user_sessions()` already deletes from `auth.sessions` this way, but the passkey table is new. Run the negative suite against a Supabase branch or the prod database before relying on admin reset.
4. The full walk: register and sign in with a passkey on iPhone Safari, Android Chrome, desktop Chrome and Safari, on the `www` host; TOTP enroll, step-up, recovery code, and admin reset end to end.
5. After merge, remove the test subdomain from Vercel and from Supabase's allowed origins.

### Follow-ups

- If Supabase's native recovery codes reach supabase-js, consider moving to them and dropping `strong_session_recovery_codes`.
- Using a recovery code doesn't email the member yet (an admin reset does). Worth adding if recovery codes see real use.
