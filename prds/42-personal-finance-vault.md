# 42 — Personal Finance Vault ("My Finances")

**Phase**: 3 (Advisory) · **Depends on**: [44 — Strong Sign-In](44-strong-sign-in.md) (must ship first); [40](40-trust-document-vault.md) (reuses its storage, audit and grant patterns); slice 3 reuses [40](40-trust-document-vault.md) slice 5's import-proposal module. **Owner action before slice 1:** add `FINANCE_KEK` to Vercel **Production only**.
**Status**: 🟡 **slice 1 merged (PR #75); slice 2 built (PR #94), its migration not yet applied to prod; slice 3 not started.** Signed off by Dan (PR #63 merged 2026-11-28). See Implementation.

**Build order (from the review):** [40](40-trust-document-vault.md) is **already built**: all three slices are live, and only human-paced steps remain (the handwriting eval corpus, Dad's first Dropbox drag). [08](08-financial-dashboard.md) is still **blocked on its scoping conversation** with Dad (what trust data belongs in-app). This PRD doesn't depend on 08, so the recommended order is **42 → 08**. Run 08's scoping conversation alongside 42, because Dad's balance sheet and the trust dashboard may want to link.
**Parallel-safe with**: most PRDs. It adds new tables, a new bucket and a new `/advisory/my-finances` route, and touches nothing existing except nav. It does **not** change PRD 40's trust tables.

---

## Why this exists

Dad asked for "another tab for my own personal estate plan, income statement, expenses, and balance sheet, **locked so other users can't see it**."

That is a different thing from the two Advisory features already planned:

| | Trust vault ([40](40-trust-document-vault.md)) | Trust dashboard ([08](08-financial-dashboard.md)) | **My Finances (this PRD)** |
|---|---|---|---|
| Whose data | The family trust's | The trust's | **One person's own** |
| Default reader | Nobody, explicit grants | Beneficiaries | **Only the owner** |
| Managed by | Trust managers (Dad + Dan) | Trustees | **The owner, alone** |

So it gets its own space, and its own access model that's stricter than the trust vault's. **No role on the site, including site admin and trust manager, grants read access to someone else's personal finances.** Only the owner, plus anyone the owner explicitly shares with by name (for example Dan, or an accountant), can read them.

It's built **for every member, not just Dad**. Owner-scoped tables cost the same as Dad-only ones, and "a private place for my own estate paperwork" is useful to the whole family. The tab is visible to members and empty until someone uses it.

## User stories

- As Dad, I open **Advisory → My Finances** and drag in my estate plan PDF, last year's income statement and a balance sheet spreadsheet. They're filed under the right headings, and nobody else on the site can see they exist.
- As Dad, I keep a simple **balance sheet** (assets and liabilities, each with a value and an "as of" date) and an **income & expenses** summary. I update them a few times a year and see my net worth over time.
- As Dad, I **share** my estate plan section, read-only, with Dan, and later stop sharing. I can see who opened what and when.
- As Dan (site admin, trust manager), I **cannot** see Dad's My Finances unless he has shared it with me. That holds even on the admin page.
- As any other member, I see my own empty My Finances page and nothing of anyone else's.

## Pre-flight decision grid (needs Dan's sign-off)

| Decision | Recommendation | Notes |
|---|---|---|
| **Who can read** | **Owner only by default**, plus explicit per-person shares the owner creates. **No `is_admin()` or `is_trust_manager()` bypass anywhere.** | Stricter than PRD 40, where managers read everything. Policies key off `owner_id = auth.uid()` or a `personal_finance_shares` row. |
| **The honest limit: operators** | **State it in the UI and to Dad, plainly.** RLS stops every *site user*. It does not stop whoever *operates the database*: the Supabase project owner (Dan), anything using the database owner role (the Supabase CLI and dashboard), and a Claude session with that CLI access. | This is the same limit PRD 40 names. If Dad needs privacy even from Dan-as-operator, the answer is **app-layer encryption with a key only Dad holds** (a passphrase, encrypted in the browser). That's a real cost: no AI reading, no server-side search, and a lost passphrase means lost data. **Decided 2026-11-28: server-held envelope encryption in slice 1** (see Security hardening §2), so database-level access alone (Dan, the CLI, backups) yields ciphertext. A user-held passphrase is still not chosen (it would lose AI and recovery), and the door stays open. |
| **What it holds (v1)** | **Documents + two simple structured statements.** Documents in four fixed sections: **Estate plan**, **Income**, **Expenses**, **Balance sheet**, plus *Other*. Structured: a **balance sheet** (line items: name, kind asset/liability, category, value, as-of date) and an **income & expenses** summary (line items per period: name, kind, category, amount, period). | Dad works in wealth management and will have spreadsheets. v1 accepts the files as they are. The structured statements are for the at-a-glance view (net worth, income minus expenses, trend). **Not** budgeting software, bank sync or transaction import (out of scope). |
| **Sections: fixed or inferred?** | **Fixed four + Other** | These are the sections Dad named. PRD 40's inferred taxonomy fit a large unknown corpus. This is a small, known one. |
| **Sharing** | Owner shares **a whole section** (e.g. Estate plan) or **everything**, read-only, with a named member **or guest**. Revocable. | Section-level, not per-document, so there's less to manage. Guests are included so an outside accountant (a guest account via the PRD 24/39 invite flow) can be shared with. Shared readers never write. |
| **Audit** | **Append-only `personal_finance_events`**: upload, view (each signed URL), share added/revoked, delete, statement edited. **Readable by the owner only.** | Same audit-or-abort discipline as PRD 40. Every signed URL is minted by a server action that writes the event first, with a 5-minute TTL. |
| **AI access** | **Import-time AI on the site (owner-approved proposals); questions via the owner's own agent through [43](43-agent-connector.md) slice 4.** No site-side Q&A. | Agents have exactly the user's permissions (Dan, 2026-11-28): an owner's agent sees the owner's vault, and a grantee's agent sees only what was shared. Every finance tool call is audited here and in 43's log. No service-role key. |
| **Owner leaves / passes away** | **Rows stay owned; nothing auto-transfers.** Deactivation keeps the data but locks everyone out (active-only restrictive policies). | The estate-plan nature makes this matter. Succession (e.g. "on deactivation, share Estate plan with X") is a real need, but it's Dad's and the lawyer's call, not a v1 build. Listed in follow-ups. |

## Security hardening (decided by Dan, 2026-11-28)

Dan: "I'm more worried about compromised access to financial data." So this PRD carries four protections beyond PRD 40's model, each aimed at a specific way in:

### 1. Strong session required, enforced by the database (vs. a compromised email inbox)

The site signs people in with an emailed link, so **whoever controls a member's inbox controls their session**. Every finance table and the `personal` bucket's storage policies require **`is_strong_session()`** (passkey sign-in, or TOTP completed), which comes from **[44 — Strong Sign-In](44-strong-sign-in.md)**: passkeys preferred, authenticator app as fallback, recovery codes, and admin reset that grants no access. Vault pages wrap in 44's `<RequireStrongSession>` with the 15-minute idle re-prompt. **44 must ship first.** This PRD only applies the helper.

**Decided by Dan, 2026-11-29: the authenticator app is what unlocks the vault.**
- **What 44 decided:** a passkey sign-in counts as strong **only on an account that also has a verified authenticator app**; an authenticator-app sign-in is strong on its own.
- **Why:** Supabase lets an email-link session add a passkey to any account without an authenticator app. Someone with the inbox could register their own passkey, and it would look the same as the member's.
- **The vault UI must say this plainly**, in Advisory tone with no alarm, in three places:
  1. **The locked vault screen**, for an owner or grantee without an authenticator app. Instead of "Confirm it's you", show a short explanation and a **Set Up Authenticator App** button that leads to Account → Security. Suggested copy (adjust to the copy rules): "Your finances need an authenticator app as well as your sign-in. A passkey alone isn't enough here: anyone who got into your email could add one of their own. With an authenticator app set up, nobody can add a passkey without a code from it. After that, Face ID opens the vault."
  2. **The share dialog**, when the owner shares a section. Say the person they share with must set up an authenticator app before they can open it.
  3. **The vault's empty or first-run state**, which explains the requirement before the owner uploads anything.
- **Copy rules:** never promise "safe even if your email is compromised" for an account without an app. Mention the iPhone's built-in Passwords app as an easy authenticator.
- **Tests:** add to the negative suite an owner with a passkey session and no verified app, whose reads must be refused. Add to the walk that the locked screen shows the authenticator-app explanation, not the plain step-up prompt.

### 2. App-layer envelope encryption (vs. anyone with database-level access)

RLS stops site users. It doesn't stop **database-level access**: the Supabase dashboard, the Supabase CLI on any operator machine (including the Mac mini), backups, or a Supabase-side breach. So finance content is encrypted **before** it's stored:
- **Key hierarchy.** A **master key (KEK)** lives **only in Vercel's Production env** (`FINANCE_KEK`, never Preview or Development, never in the database). Each document and each statement row has its own random **data key (DEK)**, stored only **wrapped** by the KEK, plus a `kek_version` for rotation.
- **Files keep the direct-to-Storage path** (PRD 05's 4.5 MB lesson):
  - **Upload:** a server action (strong-session-checked) generates a DEK and returns it to the owner's browser with the upload path. The browser encrypts the file with **WebCrypto AES-256-GCM** (chunked for large files) and uploads **ciphertext** straight to Storage. The server stores the wrapped DEK.
  - **Open:** the server action (strong session, audited) unwraps the DEK and returns it with a short-lived signed URL. The browser downloads ciphertext and decrypts locally.
  - Plaintext never sits in Storage, and large files never pass through a Vercel function.
- **Statements:** amounts, names and notes are stored as AES-GCM ciphertext columns. Totals and charts are computed in the server action after decryption. That's no loss at a family's row counts, though SQL can't aggregate them.
- **What it buys:** someone needs **both** the database **and** Vercel's production env to read anything. A database dump, a backup, a stolen CLI login or this Mac being compromised yields ciphertext.
- **What it doesn't:** a fully compromised Vercel production deployment can still decrypt (it has the KEK). Only a passphrase only the owner knows would close that, at the cost of AI features and recoverability. Not chosen. The door stays open, because the per-document DEK can later be wrapped by a user-derived key as well.
- **AI on the site is used only at import, never for Q&A** (Dan, 2026-11-28; see Intelligent import). Import and agent tools unwrap in memory per request. Plaintext is never persisted, logged or cached; the extracted text and facts are themselves stored encrypted.
- Object paths stay UUIDs with no real names (PRD 40 convention). File names are encrypted too.
- **Rotation:** a script re-wraps DEKs under a new KEK version. A runbook ships with slice 1.

### 3. Notifications (vs. silent misuse)

- Email the owner when:
  - **a share is added or revoked**;
  - **an agent reads finances for the first time** (43);
  - **a new device or browser opens the vault**.
- **Weekly digest** of all finance reads by anyone other than the owner, plus agent reads.
- **Emails never contain figures or document contents**: "Your finances were viewed by Muse", with a link.

### 4. Leak hygiene

- **No finance content in logs.** Server actions log IDs only. Error reporting scrubs payloads. Prompts and responses for AI features aren't logged.
- **Minimal new dependencies** on finance routes. Turn on Dependabot alerts. A **Claude Security plugin scan before slice 1 ships**, and again before 43 slice 4.
- **Strict CSP** on `/advisory/my-finances`: `connect-src` limited to our origin and Supabase. No third-party scripts or embeds on finance pages.
- Every new share asks the owner to confirm ("Share Estate plan with …? They'll be able to view, not change").

### Operator hygiene (Dan, outside the code)

2-step verification or passkeys on the Supabase, Vercel, GitHub and Google accounts. Review the Supabase organization's members. Sign the Supabase CLI out on machines that don't need it, and keep the Mac mini's intake builders denied access to `~/.supabase` (already the case).

## Intelligent import (decided by Dan, 2026-11-28)

Q&A happens in each owner's own agent (43), so **what the agent can read is decided at import time**. When a document lands in a section, the site does the AI work once and the owner approves the results:

- **Text:** page text is extracted (PDF text layer, vision for scans and photos, sheet contents for CSV/XLSX).
- **Proposals:**
  - a **plain-language summary** (what it is, its date, its period);
  - **key facts** with page citations (for an estate plan: executors, trustees, beneficiaries, key provisions, dates; for a statement: account, institution, period, totals);
  - a **section check** ("this looks like an income statement, not Other");
  - for statements, **proposed balance-sheet or income & expense rows** with as-of dates.
- **The owner approves, edits or denies each item.** Only approved facts and rows become data agents can read. Raw extraction is kept, encrypted, as searchable page text for `search_finances`.

**Security posture:**
- The import runs in a server action as the owner, with a strong session. The server unwraps the DEK and decrypts **in memory only**.
- It sends the document to the Anthropic API under the decided commercial terms (no training on API data; the PRD 40 posture).
- It stores page text, summary and facts **encrypted** with the document's DEK. Prompts and responses are never logged.
- Because encrypted text can't be searched in SQL, `search_finances` decrypts the owner's page text in memory and searches it there. That's fine at a family's document counts. No embeddings, which would leak meaning in plaintext.
- **Owner control:** an "Organize with AI" switch per vault, **on by default**. Turning it off leaves documents as plain encrypted files.

**Eval first** (`evals/finance-import/`): synthetic statements and an estate-plan fixture (no real data), checking faithful figures, correct periods, correct citations, and no invented rows.

**Slice placement:** its own **slice 3**, after statements (proposed rows need those tables) and after 40 slice 5 (which builds the shared import-proposal module).

## Data model (slice 1)

- `personal_finance_documents`: id, `owner_id` (FK → profiles, ON DELETE CASCADE), `section` (enum: estate_plan, income, expenses, balance_sheet, other), `name_ciphertext`, `wrapped_dek`, `kek_version`, `storage_path` (UUID path in the private **`personal`** bucket), mime_type, size_bytes, `replaces_id`, timestamps.
- `personal_finance_shares`: owner_id, `grantee_id`, `section` (nullable, where null means everything), created_at. Unique on (owner, grantee, section).
- `personal_finance_events`: append-only (insert + owner-select policies only).
- *(slice 2, as built)* `personal_finance_items`: id, owner_id, `section`, `version`, `payload_ciphertext` (name, kind, category, amounts, dates and note together), `wrapped_dek`, `kek_version`, timestamps. Earlier versions, also encrypted, are in `personal_finance_item_versions` (owner-only). `recordRevision()` isn't used, because the family can read `revisions`.
- A `can_read_personal_finance(owner, section)` definer function used by table and storage policies. It's true for the owner, or for an active grantee with a matching share, **and only when `is_strong_session()`** (or, for an agent token, when the owner has opted that agent in; see 43). PRD-26 active-only restrictive policies go on every table and the bucket.

## Build slices

1. **Slice 1: the encrypted private document vault** (after 44).
   - Migration: `personal` bucket, documents, shares, events, and `can_read_personal_finance()` with `is_strong_session()` on every policy.
   - Envelope encryption: the KEK in the Production env, browser WebCrypto AES-GCM, wrapped DEKs, the rotation runbook.
   - `/advisory/my-finances`: four section drop zones (PRD 40's drag-and-drop component generalized), per-file results, audited 5-minute open, replace and delete.
   - Share panel with confirmation, owner activity list, share and new-device emails, finance-page CSP, privacy note.
   - **Negative suite before anything real is uploaded**, plus: an email-link-only session reads zero rows; storage objects are ciphertext when downloaded directly; a database-level read shows no plaintext names or amounts.
   - Claude Security plugin scan.
2. **Slice 2: statements.** Balance-sheet and income & expenses editors (encrypted columns, revisions logged), summary cards, and the net-worth chart (pick Recharts or shadcn charts once; PRD 08 will reuse it).
3. **Slice 3: intelligent import** (after slice 2 and [40](40-trust-document-vault.md) slice 5). Reuse 40 slice 5's import-proposal module (extraction, proposal records, review UI) with finance prompts.
   - Summaries, key facts, section check, and proposed statement rows into slice 2's tables.
   - Encrypted page text for `search_finances`.
   - The "Organize with AI" switch.
   - `evals/finance-import/` on synthetic fixtures first.

## Verification recipe

**Negative suite (prod, real JWTs, rolled-back transaction):**
- Owner: reads, writes and audits their own data.
- **Site admin who isn't the owner: zero rows from every table, storage function denies, can't self-share.**
- **Trust manager: same zero.**
- Ungranted member: zero.
- Granted member: sees only the shared section, can't write, can't read the audit log, can't add shares.
- Granted guest: same as a granted member.
- Revoked share: cut off immediately.
- Deactivated owner: nobody reads, the owner included.
- Direct storage-path probing: denied.
- Audit log: update/delete touch 0 rows.

Then a Claude Security plugin scan, and a real walk with Dad's first non-sensitive document. `tsc`, `eslint` and `next build` must all pass.

## Likely file layout

```
supabase/migrations/<ts>_personal_finance_vault.sql
src/lib/personal-finance/{shared,auth,audit}.ts
src/app/(app)/advisory/my-finances/{page.tsx,actions.ts,section-upload.tsx,share-panel.tsx}
src/components/app-shell/nav-config.ts   # "My Finances" under Advisory
```

## Out of scope

Bank or brokerage sync (Plaid/Yodlee), transaction-level budgeting, tax preparation, investment performance analytics, editing documents in the browser, and a user-held passphrase key (door kept open). AI reading comes via 43 slice 4.

## Open follow-ups

- ~~Privacy bar vs. the operator~~: decided 2026-11-28, server-held envelope encryption in slice 1. Tell Dad plainly that database access alone no longer reveals anything, and that a fully compromised production deployment still could.
- **Succession**: what should happen to an owner's estate-plan section when they pass away or are deactivated? Dad and the lawyer decide, then a small follow-up slice.
- **Overlap with PRD 08**: if Dad's balance sheet includes his trust interest, the two may later want a link. Not before both exist.

---

## Implementation: slice 1 (2026-12-21, PR #75)

### Key files

| What | Where |
|---|---|
| Tables, RLS, audit triggers, bucket | `supabase/migrations/20261221000002_personal_finance_vault.sql` |
| Negative suite (one rolled-back transaction) | `supabase/tests/prd42-finance-vault.sql` |
| Master key, wrapping, names, share seals | `src/lib/personal-finance/keys.ts` (server) |
| File encryption | `src/lib/personal-finance/file-crypto.ts` (browser) |
| The gate and reads | `src/lib/personal-finance/vault.ts` |
| Page, actions, share panel | `src/app/(app)/advisory/my-finances/` |
| CSP | `src/lib/security/finance-csp.ts`, `src/proxy.ts`, `src/components/finance-document-boundary.tsx` |
| Shared drop zone (extracted from PRD 40) | `src/components/document-drop-zone.tsx` |
| Emails | `src/lib/email/finance-email.ts` |
| Rotation | `scripts/rotate-finance-kek.ts`, [docs/finance-key-rotation.md](../docs/finance-key-rotation.md) |
| Crypto checks | `evals/finance-crypto/run.ts` |

### Decisions made during the build

- **Five sections, not four.** The data model lists `other` too, so the page has it.
- **The database writes the audit log.** Triggers and definer functions log uploads, removals and share changes in the same transaction, so the REST API can't skip them. An open is logged by the server before it hands over the key, and an open that can't be logged doesn't happen.
- **Wrapped keys are bound to their row** (id, owner, section). Someone who kept a wrapped key from an ended share can't paste it into their own row and have the server unwrap it.
- **Shares carry a seal** (an HMAC from the master key). A share row written straight into the database opens nothing.
- **A new browser is announced before anything is shown.** The first open from a browser registers it, logs it and sends the email. An email that fails to send doesn't block the page. It is tried again on later visits, after 5 minutes, then 10, 20 and so on, until it goes out (from the review of PR #75).
- **Ten new browsers per person per day.** Without a limit, someone the owner shares with could flood the owner's log. Browsers already known still open.
- **The whole log can be read.** The page leads with the latest 20 entries, with Show Older and Show Newer below.
- **A share recipient's new browser also emails the owner.** To do that, the database gives the recipient's session the owner's sign-in address. Only people the owner shared with can get it.
- **Emails go to the Auth sign-in address,** because members can edit `profiles.email`.
- **Files are limited to 45MB,** because the bucket limit is 50MB.
- **Replacing keeps the earlier version,** visible to the owner only.
- **Guests can be shared with but have no vault of their own.**
- **The log names a removed document only by section.** Its name was encrypted with a key that is gone.
- **The CSP is enforced, with a nonce,** and applies only to My Finances. A browser keeps the policy of the page it loaded, so links in and out of the page do a full page load. Google profile photos fall back to initials there.
- **Reading the nonce makes the root layout dynamic,** so `/_not-found`, `/deactivated` and `/no-invite` are no longer prerendered.
- **Unfinished uploads** are cleared at the owner's next upload once they are a day old.

### What this doesn't protect against

- A compromised production deployment can decrypt (as decided above).
- Someone with **write** access to the database could change the sign-in tables and pose as an owner. Read-only access, a dump or a backup shows ciphertext, plus sections, file types, sizes, dates and who shares with whom.
- A decrypted PDF or photo opens in its own tab, and the 15-minute idle lock doesn't close it.
- A link already handed out works for up to five minutes after a share ends.
- Deleting a whole account leaves its encrypted files in the bucket with their keys destroyed.

### Verified before merge (local Supabase, all repo migrations, `next start`)

- Negative suite: 94 checks, 0 failed.
- Crypto checks: 38 passed.
- Browser walk in Chromium: locked screen, authenticator-app step-up, upload, open, replace, remove, share, revoke, grantee, guest, admin, forged share, stolen wrapped key, weak session on an open page, blocked cross-origin fetch.
- New-browser email, against a stand-in mail server: a failed send leaves the vault open and is retried once due, then never again.
- Rotation: a wrong old key changed nothing; the dry run changed nothing; after applying, names, files and shares opened with only the new key; forged rows were reported and skipped.

### Not verified yet (Dan)

1. ✅ **Claude Security plugin scan.** Done 2026-12-21: a high-effort scan of this slice's changes at `91deffb` (PR #75), report complete and verified.
2. Apply the migration to prod, then run the negative suite there.
3. Save a copy of `FINANCE_KEK` in a password manager, and confirm it is base64 or hex for 32 bytes. Opening the page on prod confirms the format.
4. Walk it on `www` with a **non-sensitive** document: a passkey unlock, iPhone Safari (open a PDF, a photo and a spreadsheet), and the new-browser and share emails arriving. Passkeys and Safari couldn't be tested in the build session.
5. Turn on Dependabot alerts.
6. Dad sets up his authenticator app before his first upload.

### Follow-ups

- **Weekly digest** of reads by other people (Security hardening → Notifications). It isn't in slice 1's list and needs a scheduled job, so it has no slice yet.
- The first-agent-read email belongs to 43 slice 4.

## Implementation: slice 2 (2026-12-29, PR #94)

### Key files

| What | Where |
|---|---|
| Tables, RLS, save function, log | `supabase/migrations/20270102000001_personal_finance_statements.sql` |
| Negative suite (one rolled-back transaction) | `supabase/tests/prd42-statements.sql` |
| Exact money, statement rules and totals | `src/lib/personal-finance/money.ts`, `statements.ts` |
| Reading, saving and unlocking lines | `src/lib/personal-finance/items.ts`, `keys.ts` (server) |
| Pages, editors, history, chart | `src/app/(app)/advisory/my-finances/`: `balance-sheet/`, `income-expenses/`, `statement-page.tsx`, `statement-actions.ts`, `line-*.tsx`, `net-worth-*.tsx` |
| The gate all three pages share | `src/app/(app)/advisory/my-finances/vault-gate.tsx` |
| Rotation, extended to lines and their history | `scripts/rotate-finance-kek.ts`, [docs/finance-key-rotation.md](../docs/finance-key-rotation.md) |
| Checks | `evals/finance-statements/run.ts`, `evals/finance-crypto/run.ts`, `evals/finance-crypto/rotation.ts` |

### Encryption: what's hidden and what isn't

A line's name, kind (owned or owed), category, amounts, as-of dates or period, and note are **one encrypted value**. Every saved version has its own data key, wrapped by the master key and bound to the line, owner, section and version, so it opens nowhere else. The text is padded to 512-byte steps, so its length says little.

**Still readable to someone with database access:** whose line it is, its section (income, expenses or balance sheet, which sharing needs), its version number, when each version was saved, the size step, the number of lines, the key version, and who shares with whom. The dates figures are *for* are hidden. This replaces the numeric `amount` first planned.

### History

- **Earlier versions go in `personal_finance_item_versions`, still encrypted.** Only the owner can read them, and nobody can edit them. `recordRevision()` isn't used, because the family can read `revisions`.
- **The log holds who, what kind of change, which section and which line id.** The owner's page unlocks the line to show its name. No figures, names or notes go in the log, `revisions`, application logs, emails or errors.
- **One way to save.** `save_personal_finance_item()` writes the line, its history and the log together. There's no insert or update grant, so the REST API can't skip any of it. A save names the version it started from, so a stale window is refused rather than overwriting.
- **Removing a line destroys its history and keys.** The log keeps "Removed a line from Balance Sheet".

### What net worth means

- **On any day:** for each line, its latest value on or before that day; what's owned less what's owed. A value stands until a newer one replaces it. A line counts for nothing before its first date.
- **The headline** uses each line's latest value. The page says so, and shows the oldest and newest dates used, because it isn't a figure for one day.
- **Sold or paid off:** update the value to 0. Earlier dates stay right, and the line folds away. Removing a line takes it out of the past too.
- **Future dates are refused.**
- **Income and expenses** cover a year, a quarter or a month within one calendar year. The year's total adds every line in it, so the page asks for the whole year or its parts, not both.
- **Money is whole cents in `bigint`,** stored as digits. Only the chart's point positions use ordinary numbers. An amount that could be read two ways (`1.250,00`) is refused. US dollars only.

### Other decisions

- **Recharts 3, used directly** (`react-is` pinned to React's version). PRD 08 should reuse it. It works under this page's CSP with no change to the policy and no browser violation reports. Every figure is also in a table under the chart.
- **Opening someone else's statement is logged before anything is decrypted,** and it isn't shown if that fails. The overview offers a link, not figures, and links don't prefetch, so nothing is logged by accident.
- **A person you share with sees past values and notes,** because the chart needs them, but not the edit history. The share dialog says so.
- **The year is chosen in the browser,** so it isn't in addresses or request logs.
- **A line that can't be unlocked is counted,** and the page says the totals are incomplete.
- **500 lines per person,** so a statement always fits in one page of API results and a total is never cut short.
- **No email for the owner's own edits.** The new-browser email already covers an unfamiliar device.

### Rollout: migration first, then deploy

Main's build ran against the migrated schema on a local Supabase: open, upload, share, revoke, remove and the activity list all worked, with no console errors. If the deploy is rolled back later, the old page still loads, but its activity list shows statement entries without a title.

### Verified before merge (local, made-up figures)

- Negative suite: 86 checks, 0 failed, covering everyone in the verification recipe (owner, administrator, trust manager, ungranted, granted member and guest, revoked, deactivated owner, email-only session, agent token).
- Slice 1's suite: 94 checks, 0 failed, before and after the migration. The other database suites give the same results with and without it. `prd43-s2c.sql` lists every write path by name, so the new function and tables were added there (204 checks, 0 failed).
- Statement checks 62, crypto checks 49, and the rotation test (including history rows and a re-run) all pass.
- Claude Security scan of the branch's changes at `ed3f771`, high effort: no findings, report verified. Only this document changed afterwards.
- Agent connector parity run against this build and schema: 1,089 checks, 0 failed. An agent reads zero rows from both new tables.
- Browser walk, with real sign-in and RLS, desktop and phone: 43 checks, 0 failed. It includes a forged share, a line copied into another vault, a stale window, revocation, and a database read that finds no name, figure, date or note.

### Not verified yet (Dan)

1. Apply `20270102000001_personal_finance_statements.sql` to prod **before** PR #94 deploys, then run `supabase/tests/prd42-statements.sql` there (it rolls back).
2. After the deploy, walk it on `www` with made-up figures, iPhone Safari included, then remove them.

### Follow-ups

- "Copy last year's lines" for income and expenses.
- Slice 3's proposed rows should save through `saveItem()`, so they get the same history and log.
