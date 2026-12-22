# 44 — Strong Sign-In (Passkeys + Authenticator App)

**Phase**: 3 (foundation) · **Depends on**: nothing to build. **Owner actions before build:** enable passkeys in the Supabase dashboard and choose the **RP ID** (`mathiesonfamily.app`; it can't be changed later without breaking every enrolled passkey). Confirm TOTP MFA is enabled.
**Status**: ✅ **shipped (PR #69, merged 2026-12-13); prod walk recorded 2026-12-13** (all checks passed, see Implementation → Verification on prod). Dad's enrollment and the admin-reset half of step 4 are still to do. Signed off by Dan (PR #63 merged 2026-11-28).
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
- **Superseded 2026-11-29:** Dan dropped the test subdomain; passkeys are verified on `www` after merge (see Implementation → Verification on prod). The original plan follows for the record.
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

The build session had no device, so the claims below were **read from the Supabase Auth server source** (`supabase/auth`, `master` on 2026-11-29: `internal/models/factor.go`, `amr.go`, `sessions.go`, `internal/tokens/service.go`, `internal/api/passkey_authentication.go`). They are **not yet observed on a real token**. Confirming them is step 2 of "Verification on prod, after merge".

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
- **What a recovery code does:** `redeem_recovery_code()` removes the owner's authenticator app and signs out their other sessions, so they can set up a new app. It also burns the **whole sheet**, not just the code used, so an old sheet can never strip the new app (review, 2026-12-12). It does **not** make the session strong by itself, which keeps `is_strong_session()` a pure statement about the token. Five wrong codes in an hour lock redemption for that hour.
- **Admin reset is a definer RPC, not a service-role key** (same reasoning as PRD 26). `admin_reset_strong_signin(uuid)` deletes the member's `auth.mfa_factors`, `auth.webauthn_credentials`, recovery codes and sessions, and writes a `security_events` row. It only deletes, so it grants the admin nothing. The roster shows what each member has enrolled (counts, via `admin_strong_signin_status()`) and offers **Reset Sign-In** only where there is something to reset.
- **A reset needs a second admin with a strong session** (review, 2026-12-12). The RPC refuses a caller whose own session isn't strong, and refuses `p_user_id = auth.uid()`. Without both, an admin's inbox alone was enough to take over that admin's strong status: sign in by email link, reset yourself, enroll a fresh app. Getting yourself back in is what recovery codes are for. The roster hides the button on your own row and asks a weak session to confirm (`ConfirmIdentity`) before offering it. **Consequence for the owner actions: at least two admins need an authenticator app**, or a lost phone plus lost recovery codes has no way back short of the Supabase dashboard.
- **Reset notices go to the Auth email, and to every other admin.** The RPC returns the member's `auth.users.email` and the other active admins' (to the caller only, never stored in `security_events`). `profiles.email` is not used, because the member can edit it. Each admin gets their own message.
- **`security_events` rather than `revisions`**, because the helper needs to query it by user and time, and `revisions` is a field-diff log.
- **The idle re-prompt is a screen lock.** `StrongSessionIdleGuard` unmounts the vault content after 15 minutes without a tap, key or scroll (tracked in `sessionStorage`, so a reload doesn't dodge it) and shows "Confirm it's you". It protects an open tab. It is not an authorization rule, and consumers must not treat it as one.
- **A passkey step-up is a full passkey sign-in**, so it replaces the session. If the passkey picked belongs to a different account (shared family computer), the browser is signed out and sent to `/login` rather than switched silently.
- **Login hierarchy:** the email link stays the primary button, because it works for everyone. "Sign In with a Passkey" sits below it, and is left off the invitation arrival (`?email=`), where the person can't have one yet.
- **Guests** can reach `/account/*` (added to the guest allow-list in the middleware), since passkeys are offered to everyone.
- **Enrolling an authenticator app signs out the member's other devices.** That is Supabase's behavior (it deletes the user's sessions below `aal2`), and the setup screen says so.

### Follow-up (2026-12-22)

Migration `20261222000001_strong_session_followup.sql`, suite `supabase/tests/prd44-followup.sql`.

- **Changing who is an administrator needs a strong session**, the same bar as Reset Sign-In: giving or removing the admin role, reactivating an administrator, deleting an administrator's profile, and creating or editing an admin invitation. A profile's `id` can't be changed from any signed-in session. Member and guest changes, deactivating anyone, and revoking an invitation work from an ordinary session. An admin with no authenticator app can't make these changes until they set one up.
- **Passkeys count from when the authenticator app is confirmed.** That is when its first recovery codes are made, right after setup. Passkeys added before then are removed at that point and can be added again straight away. The same happens for a replacement app. This refines "strong only when the account also has a verified app" above.
- **Accounts already set up** carry over if all their passkeys were added after their first codes. Otherwise Sign-In Security asks them to make new recovery codes; a code from the app keeps working meanwhile.

### Key files

```
supabase/migrations/20261129000002_strong_session.sql   # helper, security_events, recovery codes, admin reset
supabase/tests/prd44-strong-session.sql                 # 48-check negative suite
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

### Verification done before merge

- `tsc`, `eslint` and `next build` pass.
- The negative suite matches every `EXPECT` (48 checks at the 2026-12-12 revision; 43 when the reviewer ran it at `8b70884`), on a local Postgres 16 with stand-ins for the `auth` schema and **prod's default privileges** (`anon` granted EXECUTE on new public functions). The reviewer ran it independently on a prod-shaped scratch database. It is deliberately not run on prod, because it commits fixture accounts.
- **Rights on prod** (reviewer, read-only query, 2026-11-29): `auth.webauthn_credentials` exists, and `postgres` can select and delete on `auth.mfa_factors`, delete on `auth.sessions`, and delete on `auth.webauthn_credentials`. So the lookup and both reset functions have what they need.
- The login page renders, and the passkey button fails cleanly with a plain-language message when the ceremony can't complete.

Two fixes came out of the reviewer's run: the migration was renamed to `20261129000002` (`…000001` was already taken on prod by PRD 41's migration, so `db push` would have skipped this one), and every function is revoked from `anon` as well as `public` (prod's default privileges grant `anon` EXECUTE by name).

### Verification on prod, after merge (plan changed by Dan, 2026-11-29)

Dan dropped the `passkey-test` subdomain and the pre-merge device walk. Verifying on `www` after merge is safe for 44: the migration is additive and changes no policy, and nothing consumes `is_strong_session()` yet.

The two unobserved facts do **not** fail the same way. If the passkey `amr` value turns out different, the helper fails **closed**: a passkey just isn't strong, and an authenticator-app code still is. But the claim that Supabase refuses passkey and factor changes from an email-link session on an app-protected account fails **open**: if it's wrong, an inbox is enough to add a passkey that then counts as strong. So step 3 below is walked as an attack, not a formality.

The reviewer applies the migration. Then Dan, on `https://www.mathiesonfamily.app`:

1. Enroll the authenticator app, then add a passkey.
2. Sign in with the passkey and record the decoded `aal` and `amr` here (the claims only, never the token). Expected: `aal1`, and an `amr` entry with method `passkey`.
3. **Walk it as an attack.** On the account that now has an app: sign out everywhere, sign in fresh by email link only (no code, no passkey), and from that session try to add a passkey, remove the app, and enroll a second app. Expected: every one is refused until a code is entered. If any succeeds, 44 is not safe to consume and the helper needs a fix first (for example, counting a passkey only if it was registered from an `aal2` session).
4. As an admin on an email-link session, confirm Reset Sign-In asks you to confirm first, and that your own row has no reset button.

**Recorded result (Dan, `www`, 2026-12-13): passed.** Migration live (the admin roster reads `admin_strong_signin_status()`); Supabase's MFA enrolled/unenrolled notification emails are on (the "enrolled" email arrived).

| Step | Result |
|---|---|
| 1. Enroll the app, then a passkey | ✅ Dan enrolled an authenticator app (recovery codes saved), then added a passkey. Security page reported a strong session. |
| 2. Passkey sign-in claims | ✅ `aal`: `aal1`; `amr`: `[{"method":"passkey","timestamp":1797197995}]`. Matches the source reading, so `is_strong_session()` needs no change. |
| 3. Attack from an email-link session (private window) | Session: `aal1`, `amr` method **`magiclink`** (not `otp`), `nextLevel` `aal2`. Called through supabase-js 2.106.1 in the console, because the Security page disables these buttons client-side and clicking them would only test the UI. |
| 3a. Add a passkey | ✅ refused: 403 `insufficient_aal`, "AAL2 session is required to manage passkeys when MFA is enabled" |
| 3b. Enroll a second app | ✅ refused: 403 `insufficient_aal`, "AAL2 required to enroll a new factor" |
| 3c. Remove the app | ✅ refused: 422 `insufficient_aal`, "AAL2 required to unenroll verified factor" |
| 4. Admin roster on an email-link session | ✅ own row shows "Sign-in: 1 passkey · Authenticator app" with **no** Reset Sign-In button; no other member had anything enrolled, so no reset buttons. **Pending:** once Dad enrolls, confirm Reset Sign-In on his row opens "Confirm it's you" from an email-link session. |

The fail-open assumption (an email-link session can't add a passkey or change factors on an app-protected account) holds, so 44 is safe to consume. **Still to do:** Dad enrolls (Dan, next week), then the pending half of step 4.

If `amr` is not `passkey`, or step 3 lets anything through, a follow-up PR fixes the helper **before 40 s4 or 42 s1 start**. Both lines in the build sequence now need "44's prod walk recorded".

Also worth a pass when convenient, none of it blocking: recovery-code use, admin reset end to end (including the email), and passkey sign-in on iPhone Safari, Android Chrome, desktop Chrome and desktop Safari.

### Follow-ups

- Supabase's native recovery codes look close (`auth.mfa_recovery_code_sets` and `auth.mfa_recovery_codes` already exist on prod). When supabase-js exposes them, consider moving to them and dropping `strong_session_recovery_codes`.
- Using a recovery code doesn't email the member yet (an admin reset does). Worth adding if recovery codes see real use.
- Known limits, accepted for now (review, 2026-12-12): the idle guard is a screen lock in the browser, not a server rule, so consumers that need a hard time limit must check `iat` in their own policy; the reset check compares whole seconds, so a token issued in the same second as a reset is treated as issued before it (fails closed); and the recovery-code rate limit counts then inserts without a lock, so two simultaneous wrong guesses can both land as the fifth.
