# 28 — Security Headers & CSP Baseline

**Phase**: 6 (security hardening / financial-readiness foundation) · **Depends on**: nothing
**Status**: ✅ shipped ([PR #28](https://github.com/dm4th/family-website/pull/28), 2026-07-02, report-only). **CSP enforced 2026-12-23**, see [Enforced](#enforced-2026-12-23). — **SECURITY, MEDIUM** (foundation for the 07/08 financial bar).
**Parallel-safe with**: everything (touches only `next.config.ts` + possibly a headers config). No shared app files.

---

## Why this exists

`next.config.ts` is empty — no `headers()`, no CSP. Today the app ships **no** Content-Security-Policy, HSTS, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, or Permissions-Policy. For a private photo-and-notes site that's a low-ish risk; for a site that will hold **trust and financial documents** (PRDs 07/08, currently blocked on exactly this security bar) it's table stakes. Adding a strict baseline now is cheap and de-risks the blocked work.

There is also **no rate limiting / abuse control** anywhere (login `sendMagicLink`, invite creation, feedback submit, the token ICS endpoint) and **no WAF config**. Headers are the quick win; rate limiting is noted as a follow-up here so it's tracked, not forgotten.

## Goal

Every response carries a sensible security header set, including a CSP that's as strict as the app allows without breaking Supabase/Resend/Google OAuth/next-themes. Clickjacking, MIME-sniffing, and referrer leakage are closed. Groundwork for the financial-data bar is in place.

## Pre-flight decisions

| Decision | Recommendation | Why |
|---|---|---|
| **Config location** | `headers()` in `next.config.ts` (or a Vercel config). Start in **Report-Only** for CSP, watch for violations against the live app, then enforce. | CSP breaks silently if too strict; report-first avoids shipping a broken app to non-technical family. |
| **CSP connect-src** | Allow `self`, the Supabase project URL (`*.supabase.co` + realtime `wss:`), Resend is server-side (no browser origin needed), Google OAuth/identity origins for the Google sign-in + Photos Picker. Enumerate from the actual network calls. | The app talks to Supabase (REST + storage + auth), Google (OAuth + Picker). Inline styles/scripts: Next needs `'unsafe-inline'` for styles today; script should use nonces/hashes where possible. |
| **img-src** | `self data: blob:` + the Supabase storage host (signed URLs) + Google user-content hosts (Photos Picker imports) + gravatar/google avatar hosts (`resolveAvatarUrls` handles http avatars). | Photos are signed Supabase URLs + Google imports + external avatar URLs. |
| **frame-ancestors** | `'none'` (nobody embeds this). Plus `X-Frame-Options: DENY`. | No embedding use case. |
| **HSTS** | `max-age=63072000; includeSubDomains; preload` (prod only; Vercel already serves HTTPS). | Standard. |
| **Rate limiting** | Out of scope for this PRD; capture as an explicit follow-up (Vercel WAF / Upstash ratelimit on `sendMagicLink`, `createInvitation`, feedback insert, `/api/ics`). | Needs infra choice; don't block the headers win on it. |

## In scope
- `next.config.ts` `headers()` with: CSP (report-only → enforce), HSTS, X-Frame-Options, X-Content-Type-Options: nosniff, Referrer-Policy: strict-origin-when-cross-origin, Permissions-Policy (disable camera/mic/geo except where the app needs camera for photo capture — scope to `self`).
- A short note in the PRD Implementation recording the exact allowlist origins so future integrations know what to extend.

## Out of scope
- Rate limiting / WAF (tracked as follow-up).
- MFA, session-lifetime policy (future / PRD 26 covers session revocation).
- Field-level encryption (PRD 07/08 scope).

## Verification recipe
1. **App still works** — full click-through logged in: photos load (signed + Google), Google sign-in works, theme toggle works, calendar/ICS unaffected. Watch the console for CSP violations (report-only).
2. **Headers present** — `curl -I https://mathiesonfamily.app` shows the full set; CSP header present.
3. **Clickjacking** — attempt to iframe the site → blocked.
4. **Tighten** — after a clean report-only window, flip CSP to enforce; re-run 1.
5. Ship to prod; re-verify 1–3 live.

## Likely file layout
```
next.config.ts    # headers() with CSP (report-only first) + HSTS + frame/nosniff/referrer/permissions
```

## Implementation (built 2026-07-02)

**Key file**: [next.config.ts](../next.config.ts) — the whole change. `headers()` applies one header set to `/(.*)`.

**What ships**:
- **CSP, enforced since 2026-12-23** (`CSP_REPORT_ONLY = false` at the top of the config). Set it to `true` to go back to reporting only. Violations surface in the browser console (no report endpoint wired; add `report-to` later if we want server-side collection).
- HSTS `max-age=63072000; includeSubDomains; preload` + `upgrade-insecure-requests` (both **prod-only** — dev localhost must not be pinned to HTTPS).
- `X-Frame-Options: DENY` + CSP `frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(self), microphone=(), geolocation=()`.

**Exact CSP allowlist** (derived from a code audit, future integrations extend here):

| Directive | Origins beyond `'self'` | Why |
|---|---|---|
| `script-src` | `'unsafe-inline'`, dev-only `'unsafe-eval'`, `accounts.google.com`, `apis.google.com` | Next inline bootstrap + next-themes anti-flash snippet; React dev overlay; GIS loader (`/gsi/client`); Google Picker library (PRD 38) |
| `style-src` | `'unsafe-inline'` | React inline style attributes; no external stylesheets (fonts self-hosted by next/font) |
| `img-src` | `blob:`, `data:`, Supabase project host, `*.googleusercontent.com`, `i.ytimg.com` | signed Storage URLs + upload previews; Google-account avatars copied at signup; how-to video thumbnails (PRD 41) |
| `connect-src` | Supabase host (https + **wss**), `accounts.google.com`, `apis.google.com`, `www.googleapis.com`, `photospicker.googleapis.com`, `*.googleusercontent.com` | auth/REST/Storage + Realtime; GIS; Google Picker; Google Doc text (PRD 38) and how-to video uploads (PRD 41); Picker REST; Picker photo-byte downloads |
| `media-src` | `blob:` | reading a clip's length before a how-to video upload (PRD 41) |
| `frame-src` | `accounts.google.com`, `docs.google.com`, `apis.google.com`, `www.youtube-nocookie.com` | GIS iframe; Google Picker (PRD 38); how-to video player (PRD 41) |
| `form-action` | Supabase host, `accounts.google.com` | **Gotcha**: Chrome checks `form-action` against the whole redirect chain of a form POST — "Continue with Google" is a server action that 303s to Supabase `/auth/v1/authorize` → `accounts.google.com`. `'self'`-only would break Google sign-in at enforce time. |
| `object-src 'none'`, `base-uri 'self'` | — | standard hardening |

The Supabase host is read from `NEXT_PUBLIC_SUPABASE_URL` at config-eval time (`@next/env` loads `.env*` before `next.config.ts` runs, and Vercel env vars are present at build), falling back to `*.supabase.co` if unset.

**Decisions made during build**:
- `'unsafe-inline'` in `script-src` is unavoidable without threading per-request nonces through `proxy.ts` (Next's documented nonce pattern) — that file is outside this PRD's conflict surface, and nonces force dynamic rendering. Recorded as the **enforce-phase follow-up**: do nonces + `'strict-dynamic'` when flipping report-only → enforce, or accept documented `'unsafe-inline'` (site has no user-generated HTML; Markdown rendering is sanitized).
- No `'unsafe-eval'` in prod (reviewer checklist item) — verified via `next start` header dump.
- Camera kept at `camera=(self)`: photo capture today uses native file inputs (not gated by Permissions-Policy), but don't foreclose `getUserMedia`.

**Verification done** (dev + `next build`/`next start`):
- Full header set present in dev and prod modes (curl); prod adds HSTS + `upgrade-insecure-requests`, drops `'unsafe-eval'`.
- Login page renders with zero CSP violation reports; theme toggle (next-themes inline script) works.
- Clickjacking: iframe embed of the site is blocked.
- **Synthetic per-directive test**: from the live page, fired real requests at every allowlisted origin (Supabase storage img + REST fetch + Realtime wss, googleusercontent img/fetch, Picker API fetch, GIS script) — zero violations — plus a negative-control fetch to `example.com`, which **was** reported, proving the policy is active.
- `tsc`, `eslint`, `next build` all green.

**Residual step for the enforce flip** (tracked in Reviewer sign-off): a logged-in click-through (photos, Google Photos import, Google sign-in, calendar) under report-only on the live site — couldn't be live-tested this session because magic-link emails hit the shared Supabase send limit during parallel testing. Report-only guarantees nothing breaks meanwhile; Dan's normal usage during the report-only window is the observation period. Then flip `CSP_REPORT_ONLY = false`.

**Follow-ups**:
- Rate limiting / WAF (login, invites, feedback, ICS) — still deferred, tracked in the master plan.
- Optional: `report-to` endpoint for CSP telemetry instead of console-only.
- Enforce-phase: nonce-based `script-src` via `proxy.ts` (see decision above).

### Enforced (2026-12-23)

- `CSP_REPORT_ONLY = false`, plus `media-src 'self' blob:`. It's one commit, so it can be reverted on its own.
- **My Finances sends only its own stricter policy** (PRD 42, set in `proxy.ts`). The site-wide CSP skips `FINANCE_PATH` and everything under it; the other security headers still apply there.
- `script-src` keeps `'unsafe-inline'`. Nonces stay the follow-up.
- With JavaScript off, submitting the agent consent page to an agent on another site is blocked by `form-action`. Accepted: consent needs JavaScript (PRD 43).
- **Expected console line**: opening an album logs one blocked `eval`. It's a feature check in a library JSZip uses, which handles the refusal; zip upload works.

**Walked with the policy enforced** (production build, local Supabase over HTTPS, Chromium): email sign-in; Google sign-in as far as Google, with JavaScript on and off; JPEG, PNG, HEIC and zip uploads; Google Photos and Google Doc pickers; how-to video length check, thumbnail and player; agent consent through to a token; My Finances; the main pages as a member and as a guest. Google and YouTube were stand-ins, so the real ones are checked on the live site after the deploy.

## Reviewer sign-off (I check these)
- [ ] CSP shipped **report-only first**, then enforced only after a clean window (no "broke the site for Grandma" risk).
- [ ] Google OAuth + Google Photos Picker + Supabase storage/auth/realtime all still function (these are the origins most likely to be blocked).
- [ ] Camera still works for mobile photo capture (Permissions-Policy not over-restrictive).
- [ ] No `'unsafe-eval'`; `'unsafe-inline'` limited to styles, documented if unavoidable.
- [ ] Rate-limiting follow-up recorded in the master plan so it isn't lost.
