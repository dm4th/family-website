# 40 — Trust Document Vault & Security Foundation

**Phase**: 3 (Advisory) · **Depends on**: nothing to build; **unblocks** [07 — Trust-doc RAG](07-trust-doc-rag.md) and (partially) [08 — Financial dashboard](08-financial-dashboard.md)
**Status**: 🚧 **slices 1 + 2 ✅ live on prod** (slice 1: the vault, PR #52; slice 2: inferred taxonomy, PR #53 merged `604d5e1` 2026-08-30 — reviewed, eval GATE PASS, migration `20260831000001` applied and verified on prod). Cleared for Dad's first real Dropbox drag; the first real Organize press follows it (the on-prod Organize walk needs a non-empty register). **Slice 3 (notebook intake) ✅ merged + migration live on prod 2026-08-30** (PR #54 merged `9be0a66`; migration `20260831000002` applied and verified; reviewer's 10-check RLS suite passed). **Slices 1–3 are built. Slice 4 (two-factor, decided 2026-11-28) is pending; see below.** Remaining, all human-paced: (1) the handwriting eval — THE SHIP GATE — needs the family-photographed 7-page corpus (`evals/trust-note/README.md`, ideally two pages in Dad's hand) and a GATE PASS before the flow reads the real notebook; (2) Dad's Dropbox drag + first Organize press; (3) the on-prod notebook walk with one real non-sensitive page. See Implementation below.
**Parallel-safe with**: most feature PRDs (new bucket, new tables, new `/advisory` routes; touches no existing surface except nav).

---

## Why this exists

Three things came together (conversation with Dad, 2026-08):

1. **Dad is about to share the site with the trust's main adviser and accountant** — the first non-family users who need to see Advisory content, and only Advisory content.
2. **The trust documents currently live in a secure Dropbox container Dad wants to move out of.** They need a new home that is at least as secure and that a Claude-SDK agent can read from without a third-party OAuth surface.
3. **Dad holds a notebook of handwritten notes about the trust** (notes provided to him over the years). Those need a way in: photograph or scan pages, OCR them, pull out the key points, map them back to the digital documents, and have a human approve or deny every extracted point and mapping before anything is treated as true.

PRDs [07](07-trust-doc-rag.md) and [08](08-financial-dashboard.md) have been 🔴 blocked on exactly this security decision since the first slice. The posture here is deliberate: **get the vault, access model, and audit trail right first**, so the adviser agent (07) is built on a foundation that was secure from day one rather than hardened after the fact.

## The two questions, answered

### 1. Where should the documents live?

**Recommendation: Supabase Storage — a new private `trust` bucket in the existing project — with a default-deny, explicit-grant access model and an append-only audit log.** Move the documents out of Dropbox and into this vault; Dropbox retention of the originals is Dad's call (grid below).

Why this beats the alternatives:

| Option | Verdict | Reasoning |
|---|---|---|
| **Supabase Storage, private bucket (recommended)** | ✅ | Already encrypted at rest (AES-256) and in transit; SOC 2 Type II. Sits behind the **same auth + RLS regime as everything else on the site** — which is the real security win: access rules live in one place, in SQL, testable with the negative-suite pattern that has caught real holes here before (PRDs 25, 26, 32). Claude reads it server-side through the user's own session with no new vendor, no new OAuth grant, no new key. The `intake` bucket already holds account and policy numbers under this exact posture. |
| Stay in Dropbox, read via Dropbox API | ❌ | The opposite of what Dad asked for, and structurally worse: a Dropbox OAuth token scoped to that folder is a **standing credential living in our server env**, outside RLS, invisible to our audit trail. Two permission systems that can drift apart. |
| AWS S3 + KMS (customer-managed keys) | ❌ for now | Real benefit is customer-controlled key rotation/revocation and bucket-level IAM. Cost: a second cloud vendor, IAM policy surface we don't currently maintain, and **no integration with the site's auth** — we'd be rebuilding per-user access control in application code, which is exactly the layer RLS exists to keep us out of. Not proportionate for a family trust; revisit only if the lawyer demands customer-managed keys. |
| Self-hosted (MinIO etc.) | ❌ | Removes a vendor by making us the vendor. An unpatched self-hosted store is far more likely to be the breach than Supabase is. |

**The honest limit, stated plainly so nobody is surprised later:** any AI that reasons over a document must read it in plaintext at inference time. "End-to-end encrypted such that the server can never read it" and "an agent can reason over it" are mutually exclusive. So the design goal is not zero plaintext exposure — it's **minimum plaintext surface**: encrypted at rest, decrypted only transiently inside a server action or agent turn running as an authenticated, authorized user, sent to the Anthropic API under commercial terms (API inputs/outputs are **not used for model training**; a zero-data-retention arrangement is the upgrade path if the lawyer wants it in writing), and never cached, logged, or persisted in decrypted form anywhere else.

**The access model (the part that matters more than the bucket):**

- **Default deny, even for members.** Unlike every other surface on the site, trust documents are not family-wide reading. Read access requires an explicit per-person grant: a `trust_document_access` row per (document, profile). No `not is_guest()` shortcut anywhere in these policies — the adviser and accountant *will be* guest-role accounts, and family members without a grant get nothing.
- **A named managers table, not `is_admin()`.** Site admin means "runs the website," not "reads the trust." A `trust_managers` table (Dad, Dan to start) gates upload, grant management, and scan approval via a `is_trust_manager()` SQL function, same shape as `is_admin()`/`is_property_admin()`. Site admins can be added as managers; they don't inherit it.
- **Append-only audit log.** `trust_document_events` records every consequential act — upload, view (each signed-URL issuance), download, grant added, grant revoked, agent read, scan approved/denied — with actor, document, and timestamp. RLS: insert-only (no update or delete policies for anyone), readable by trust managers. Every signed URL is issued by a server action that writes the event row first; short TTL (minutes, not the 30-minute intake default).
- **The agent goes through the same door.** The Claude-SDK adviser (07) runs server-side, per-request, **as the signed-in user, through that user's RLS session**. It holds no service-role key (this repo has deliberately never used one — PRD 26 chose an admin-guarded RPC over it; keep that record intact). Structurally, the agent cannot retrieve a document its user couldn't open by hand, and every retrieval lands in the audit log attributed to that user. This was already flagged as the central risk for PRD 23 ("wrapping server actions without re-checking authz"); here it's the founding constraint.
- **Adviser + accountant get guest-role accounts + explicit grants.** No fourth role. The existing `guest` role already means "scoped outsider"; trust RLS keys off `trust_document_access` and `trust_managers`, never off role, so a guest with grants sees exactly the granted documents and an ungranted member sees none. (Route gating detail: `/advisory/*` pages check grants, and the guest middleware allowlist grows those routes — build-time detail, flagged in the layout below.)

### 2. How do the notebook notes get in?

**Recommendation: reuse the Smart Intake architecture (PRDs 32–34) — photograph → private storage → Claude vision OCR → transcription-first review → human approves or denies every item — with the trust-grade access model above and one new concept: proposed mappings back to the digital documents.**

This pipeline is the most battle-tested thing in the codebase: three shipped PRDs, per-slice evals that caught real shipping bugs (a fabricated contact, a wrong-year date, a 400 that would have broken every upload), and a standing non-negotiable that fits this feature exactly: **AI proposes, a human confirms, gated actions save.** Nothing extracted from a scan becomes part of what the adviser agent treats as true until a person has approved it.

The flow:

1. **Upload** — Dad photographs or scans notebook pages (the existing `PhotoUpload` direct-to-Storage path, into the `trust` bucket as `kind: scan`). Scans are trust documents: same grants, same audit rows.
2. **OCR + extraction** — a new `trust_note` intent in the existing intent registry (`src/lib/intake/extract.ts` pattern): verbatim transcription first (uncertain words marked, never silently guessed), then key points, each with a confidence level.
3. **Mapping proposals** — for each key point, the model proposes zero or more links to specific digital documents ("this note about the distribution schedule appears to refer to Article IV of the 2019 restatement"), citing document + page. Requires page-level text extraction of the digital docs at upload time (a `trust_document_pages` table). Deliberately **no embeddings here** — plain text search + the model reading candidate pages is enough at this corpus size; pgvector arrives with PRD 07 and reuses the same extracted text.
4. **Review window** — a transcription-first review screen (the slice-2 pattern: original image side-by-side with the transcription, signed link to the scan). Every key point and every proposed mapping is individually **Approve / Deny**; nothing is all-or-nothing. Edits allowed before approval (fixing OCR of handwriting is expected, and cheaper than re-running).
5. **Approved facts become first-class records** — `trust_annotations` rows: the point text, source scan + page, linked document + page (if mapped), who approved, when. Denied proposals are kept as denied so a re-run doesn't re-propose them. The adviser agent's corpus is: the documents + **approved** annotations. Never raw OCR.

Model note: the intake eval chose Haiku for bills, but its handwriting evidence was explicitly thin ("rests on a single document"). Trust notes are exactly that case — budget a real handwriting eval and expect this intent to land on Sonnet; a notebook is a one-time corpus, so per-page cost is irrelevant next to transcription fidelity.

## Pre-flight decision grid (needs Dan + Dad sign-off)

The seven open questions from PRD 07's grid, now with concrete recommendations — plus the new ones this feature raises:

| Decision | Recommendation | Notes |
|---|---|---|
| **Docs at rest** | Supabase Storage, private `trust` bucket, default-deny RLS | See comparison above. Revisit S3+KMS only on lawyer's demand. |
| **App-layer envelope encryption** (encrypt objects with a server-held key before upload) | ✅ **Decided 2026-08-30: defer, keep the door open** | Protects against a Supabase-storage-layer breach or a misconfigured policy, at the cost of losing signed URLs (all bytes proxy through our server) and a key-management burden. Store objects under a per-document path scheme that doesn't leak names (UUID paths, real names only in the DB row) so this can be added later without re-uploading. Put the question to the lawyer explicitly. |
| **LLM + data terms** | ✅ **Decided 2026-08-30: standard commercial terms, full stop** (no training on API data) | Dan's call: the lawyer conversation will never demand ZDR — dropped from the open list entirely. Already the vendor (`ANTHROPIC_API_KEY` in Vercel since PRD 32). No new vendor surface. |
| **Who reads a document** | Explicit `trust_document_access` grant only — members included | The one place on the site where family membership grants nothing by default. |
| **Who manages** (upload, grant, approve) | ✅ **Decided 2026-08-30: Dad + Dan** | Not `is_admin()`. Managers implicitly read everything; every grant change is audited. |
| **Adviser + accountant accounts** | Existing `guest` role + grants, invited via the PRD 24/39 invite flow | No fourth role. Needs the guest-route allowlist widened for `/advisory/*`. |
| **Who approves scans** | ✅ **Decided 2026-08-30: any trust manager, uploader included** | Two-person approval (uploader ≠ approver) was considered and declined at N=2 managers — it would make Dad wait on Dan for every page. Flip later by policy, not schema, if the lawyer wants it. |
| **Audit requirements** | `trust_document_events`, append-only, manager-readable; every read logged | Sign-off question for the lawyer: any retention minimum for the log itself? |
| **Dropbox originals** | ✅ **Decided 2026-08-30 (Dan): keep Dropbox as a frozen cold backup** | The vault becomes the working copy; nothing new goes to Dropbox. The container stays untouched as a second copy. Note: Dad has said he wants out of Dropbox entirely — worth confirming with him that "frozen backup" (vs. delete-after-verification) matches his intent; deleting later is a one-way door he can take any time. |
| **Taxonomy** | ✅ **Decided 2026-08-30: inferred, not predefined.** Documents upload uncategorized; once the corpus is in, an AI pass **proposes** a taxonomy + per-document assignments, and a manager approves/edits before anything is applied | Kills the "taxonomy conversation with Dad" blocker — the documents themselves answer it. Categories are **data (`trust_categories` rows), never a hard-coded enum**, because Dan wants this see-the-corpus-first, human-approved-taxonomy pattern reusable for any future family built on this infrastructure. Same posture as everything else: AI proposes, a manager confirms, audited. |
| **Vector DB / embeddings** | **Revised 2026-11-28: deferred, likely unneeded.** PRD 07 is superseded by 43. Agents search through 43's `search_trust` tool (text search over pages, summaries and approved facts). Add pgvector only if search quality demands it | Nothing in this PRD blocks on it. |
| **"Not legal advice" disclaimer** | Revised 2026-11-28: the site has no Q&A surface. 43's trust tool descriptions and the consent screen carry the wording instead | Lawyer wording sign-off still required before 07. |

## UI requirements (from Dan, 2026-08-30)

Dad's real workflow is **desktop drag-and-drop out of the Dropbox folder**. The manager surface must be built around that:

- **Two large, visually unmistakable drop zones**, side by side on the manager view: **"Trust Documents"** (PDFs and files — the digital originals) and **"Notebook Pages"** (photos/scans of the handwritten notebook). Labeled in plain words with a one-line description each, so there is never a "which box does this go in?" moment. A file dropped on the wrong zone by type (a JPG on Documents, a PDF on Notebook Pages) should be gently routed or asked about, not errored.
- **Multi-file drop is the primary path** — he will select a batch in Dropbox and drag the lot. Per-file progress, and a clear per-file success/failure list at the end (no silent partial batches).
- Drag-and-drop everywhere a click-to-browse exists (the existing `PhotoUpload` drag idiom, generalized), with the whole zone as the target, desktop-first sizing.
- Older-user bar applies (PRD 29 posture): big targets, calm copy, obvious next step after a drop ("3 documents added. They're listed below.").

## Build slices (each its own session/branch, in order)

1. **Slice 1 — the vault.** Migration: `trust` bucket + `trust_documents` (id, name, storage_path, `category_id` **nullable FK → `trust_categories`** — empty at first, filled by the slice-2 taxonomy pass, never an enum, version, `replaces_id`, uploaded_by, timestamps) + `trust_categories` + `trust_managers` + `is_trust_manager()` + `trust_document_access` + `trust_document_events`, RLS on everything, default deny. `/advisory/documents`: manager upload built around the **two-drop-zone drag-and-drop surface** (see UI requirements), document list filtered by grant (uncategorized at this stage — sorted by name/date), per-document grant management, audited signed-URL open. Page-level text extraction on upload → `trust_document_pages`. Negative suite before anything real is uploaded: ungranted member, granted guest, revoked guest, deactivated account, direct-URL probing.
2. **Slice 2 — inferred taxonomy.** Once the corpus is in: a manager-only "Propose an Organization" action reads document names + first-page text and proposes `trust_categories` + per-document assignments; a review screen approves/edits/denies before anything is applied; approved categories group the document list. Audited. Small slice, but it's the reusable multi-family pattern, so it gets its own review.
3. **Slice 3 — notebook intake.** Scan upload + `trust_note` OCR intent + handwriting eval + the approve/deny review window + `trust_annotations`. Depends on slice 1's pages table for mapping proposals.
4. ~~Then PRD 07 unblocks~~ **Revised 2026-11-28:** 07 is superseded. Agents reach the vault through [43](43-agent-connector.md)'s trust tools, as the user, under these grants plus a per-agent opt-in. Slices 4 (two-factor) and 5 (intelligent import) below come first.

**Migration order note:** Dad's real documents go in only after slice 1's negative suite has passed on prod — the same discipline as PRD 24 ("nothing shared with family until this ships + is live-tested").

## Likely file layout

```
supabase/migrations/
  YYYYMMDD_trust_vault.sql            # bucket, tables, is_trust_manager(), RLS, audit

src/lib/trust/
  auth.ts                             # isTrustManager(), canReadDocument() helpers
  audit.ts                            # recordTrustEvent() — the one write path for events
  pages.ts                            # page-text extraction on upload

src/lib/intake/schema.ts              # + trust_note intent (prompt, schema, parser)
src/lib/intake/extract.ts             # registry entry only — pipeline unchanged

src/app/(app)/advisory/documents/
  page.tsx                            # grant-filtered list; manager upload + grants UI
  actions.ts                          # uploadTrustDocument, grantAccess, revokeAccess,
                                      # openDocument (audited signed URL)
src/app/(app)/advisory/notebook/
  page.tsx                            # scan upload + pending-review queue
  review/[id]/page.tsx                # transcription + key points + mappings, approve/deny
  actions.ts                          # extractTrustNote, approveAnnotation, denyAnnotation

evals/trust-note/                     # handwriting OCR eval (required before slice 2 ships)
```

## Verification recipe (slice 1 shape)

1. Manager uploads a PDF → document row + pages rows + `uploaded` event; opens it → `viewed` event, signed URL expires on schedule.
2. Member **without** a grant: `/advisory/documents` shows nothing; direct storage-path and signed-URL-guess probes fail; RLS does the work, not the page.
3. Guest (adviser stand-in) **with** a grant: sees exactly the granted documents, nothing else on the site changes for them; revoke the grant → gone on next load, `grant revoked` event recorded.
4. Audit log: every step above visible to a manager, in order; `update`/`delete` on `trust_document_events` fails for every role at the SQL level. **Forgery check** (added after the 2026-08-30 security review): as the granted guest, a direct insert of a `grant_revoked` / `manager_added` / `document_deleted` event fails, a `viewed` event naming a non-granted document fails, and a `viewed` event on their granted document succeeds.
5. Deactivated-member check (PRD 26 restrictive policy) covers the new tables — verify, don't assume.

## Implementation (slice 1 — built 2026-08-30)

**Key files**

- `supabase/migrations/20260830000001_trust_vault.sql` — the whole security model: private `trust` bucket; `trust_managers` + `is_trust_manager()` (roster writes are `is_admin()` — the bootstrap has to live somewhere, and roster changes are audited); `trust_categories` (empty until slice 2); `trust_documents` (kind `document`/`scan`, `category_id` nullable FK, `uploaded_by` SET NULL so a departed uploader never takes documents with them); `trust_document_access`; `trust_document_pages`; `trust_document_events` (insert + select policies only — append-only at the SQL level); storage policies incl. `can_read_trust_object()` definer fn; PRD-26-style active-only restrictive policies on every new table **and** the trust bucket.
- `src/lib/trust/` — `shared.ts` (browser-safe constants, UUID path scheme per the envelope-encryption door), `auth.ts` (`resolveTrustViewer`), `audit.ts` (`recordTrustEvent`, the one event write path), `pages.ts` (`extractPdfPages` via `unpdf` — new dependency, serverless pdf.js, no network egress).
- `src/app/(app)/advisory/documents/` — `page.tsx` (Advisory/briefing mode; register + notebook + roster + activity digest; RLS shapes every query), `actions.ts` (register / open / grant / revoke / delete / roster), `trust-upload.tsx` (the two drop zones), `document-controls.tsx`, `manager-roster.tsx`.
- `nav-config.ts` — Trust Documents is Advisory's first built page (visible to members; the page explains by-name access and RLS shows non-granted members nothing). `src/lib/supabase/middleware.ts` — `/advisory` added to the guest allowlist (RLS is the guarantee, per that file's standing posture).

**Decisions made during build**

- **Audit-or-abort on writes**: an upload that can't write its `uploaded` event is rolled back (row + object); an open that can't write `viewed` doesn't mint the URL; deletion logs *before* removing (over-log beats under-log). Reads of the log stay manager-only.
- **Open TTL is 5 minutes** (vs. intake's 30): every open is a deliberate, audited act; re-opening costs one click and one more audit row.
- Files route by what they *are*: an image dropped on the Documents zone is filed as a notebook page and the per-file result says so — no wrong-box errors for Dad.
- Scan images go through the existing PRD-17 browser downscale (HEIC → JPEG when decodable), which also feeds slice 3's OCR a readable format. PDFs upload as-is, direct to Storage (PRD 05 body-limit lesson).
- Page text extraction is best-effort at register time; image-only PDFs store empty page rows ("exists but unread" — exactly what slice 3 needs to know).

**Verified**: `tsc`, `eslint`, `next build` green; route `/advisory/documents` builds.

**Ship record (all 2026-08-30, in order)**

1. ✅ Migration applied to prod (`supabase db push`, Dan, from the PR branch before merge — the page queries the new tables on load).
2. ✅ PR #52 merged (`d061fb3`), deploy green; page verified rendering live (admin-not-manager view showed the access explanation and roster panel, zero data).
3. ✅ Managers seated: Dan + Dad via the roster panel — both `manager_added` audit rows present, written log-first before the seats.
4. ✅ **Negative suite passed on prod** (reviewer): 20 checks as real users' JWTs inside a rolled-back transaction (fixture rows never persisted; vault confirmed empty after). Ungranted member: zero docs/pages/grants/audit rows, storage fn denies, cannot insert documents, self-grant, self-seat, or log a view. Granted member: sees exactly the fixture doc + pages, storage fn allows, can log `viewed`, cannot read the audit log, cannot forge governance events or spoof another actor. Manager: update/delete on the audit log touch 0 rows (append-only holds). Revoke: visibility and storage fn both cut off.
5. ⏳ First real use: Dad drags the Dropbox folder in — cleared to proceed.

**Follow-up spotted during build**: tables shipped after PRD 26 (`intake_documents`, `property_reminders`, intake bucket) never got the active-only restrictive policies; queued as its own task.

**Review outcomes (PR #52, 2026-08-30)**: the reviewer's independent 21-check RLS suite passed in full and cleared the migration for prod as-is; their three app-layer fixes landed same day (audit-or-abort extended to grant/revoke/roster with log-first ordering; exact uncapped storage existence probe in delete; per-file error isolation in the upload batch). Two nits deliberately deferred to slice 2's migration/build: pin `created_by = auth.uid()` in the `trust_categories` insert policy when slice 2 starts writing categories; and the recorded-as-intentional observation that a site admin who isn't a manager can change the roster but cannot read the audit log (their `manager_added` rows are visible to managers, not to them) — fine while Dan holds both hats.

## Implementation (slice 2 — inferred taxonomy, built 2026-08-30)

**Status**: built + validated (`tsc`/`eslint`/`build` green); **migration NOT applied, eval NOT run** — this session had no `ANTHROPIC_API_KEY`, so the eval run is an owner step (see below). No real documents existed yet at build time, by design: the fixture corpus is the eval's, never prod's.

**Key files**

- `supabase/migrations/20260831000001_trust_taxonomy.sql` — the two deferred policy changes, now that categories are first written: `created_by = auth.uid()` pinned on `trust_categories` inserts, and the `taxonomy_applied` event kind added to the events check constraint + the manager list in the (PR #52-hardened) insert policy. No new tables.
- `src/lib/trust/taxonomy.ts` — `proposeTrustTaxonomy()`: one structured-output call (default `claude-sonnet-5`, override `TRUST_TAXONOMY_MODEL`) over document names + capped first-page text, fenced as material; `parseTaxonomyProposal()` is the validate-don't-trust gate (unknown ids dropped, duplicates first-wins, empty categories removed, forgotten documents forced into `unassigned` so the review screen always accounts for the whole register). Re-runs pass the approved categories in and the prompt treats them as standing structure to extend, not reshuffle.
- `actions.ts` — `proposeTaxonomyAction()` (reads only) + `applyTrustTaxonomy()` (manager-gated, audit-or-abort log-first, **one** `taxonomy_applied` summary event). Apply is **whole-register semantics**: the payload is the entire mapping; unlisted documents become uncategorized, existing categories absent from the payload are deleted, and re-applying the same state is a no-op. Every write is idempotent so a mid-apply failure is fixed by re-running the flow.
- `/advisory/documents/organize` — manager-only. Idle → "Propose an Organization" → full-edit review (rename, one-line descriptions, set documents aside, move unassigned in via dropdown, add/remove categories; Apply disabled while any category is unnamed, duplicated, or empty) → Apply. The register page groups by category once any exist ("Not Yet Categorized" last) and the PageIntro gains an Organize action for managers.
- `evals/trust-taxonomy/` — fictional **Birchwater Family Trust** corpus (10 base + 4 addition docs, two deliberately awkward fits scored as fine-either-way). Gating checks: structural invariants and **re-run preservation** (existing categories kept + not renamed, ≤1 placed document moved); theme placement is reported, not gated (a miss costs one dropdown fix). Harness verified end-to-end without a key (degrades to the honest not-configured message).

**Owner steps before the first real Organize press (in order)**

1. `supabase db push` — applies `20260831000001_trust_taxonomy.sql`.
2. ~~Run the eval~~ ✅ **done 2026-08-30 by the reviewer session: GATE PASS** (3 paired runs, 0 hard failures, 0 theme misses, re-runs preserved structure with 0 moves). Dated record: the reviewer pass comment on PR #53 + the summary in `evals/trust-taxonomy/README.md`. Re-run before any prompt/model change.
3. Verification: forged `taxonomy_applied` insert by a granted guest fails at RLS *(covered by the reviewer's 6-check suite on local Postgres; spot-check on prod welcome)*; apply → re-open register shows groups; re-run Organize → approved categories come back as the starting structure.

**Review outcomes (PR #53, 2026-08-30)**: approve with 1 requested fix + 1 should-fix, both landed same day — removed categories now delete *before* inserts/updates so a same-name recreate can't collide with the unique name constraint (the one systematic mid-apply failure; a pure A↔B name swap between kept categories remains a rare accepted edge, noted in code), and the proposal call's `max_tokens` was raised to 16000 with an honest not-retryable message on `stop_reason: "max_tokens"` (Sonnet 5's adaptive thinking counts against the ceiling). Reviewer's RLS suite confirmed the `created_by` pin and the `taxonomy_applied` policy gating; their eval run is the dated results record. Accepted observations, no change: the summary audit event precedes a non-transactional apply (idempotent re-run is the recovery, and delete-first removed the one systematic failure); Sonnet 5 stays the eval-backed default with `TRUST_TAXONOMY_MODEL=claude-opus-5` as the zero-code retest; prompt caching on the register block is the future lever if the propose pass is ever reused multi-family at scale.

## Implementation (slice 3 — notebook intake, built 2026-08-30)

**Status**: built + validated (`tsc`/`eslint`/`build` green; all four `/advisory` routes build); **migration NOT applied; the handwriting eval is authored but NOT run and is the SHIP GATE** — the flow must not be trusted with the real notebook until it passes. The eval corpus requires photographed handwriting only the family can produce (protocol in `evals/trust-note/README.md`, ideally with pages in Dad's hand).

**Key files**

- `supabase/migrations/20260831000002_trust_annotations.sql` — `trust_annotations` (pending/approved/denied, mapping columns, manager-only RLS all four verbs, active-only restrictive; CASCADE from the scan, SET NULL from the mapped document; denied rows kept so re-reads can't re-propose them); a `trust_document_pages` manager-UPDATE policy (re-reads upsert transcriptions); event kinds `scan_read` / `annotation_approved` / `annotation_denied` added to the constraint + the manager list of the hardened insert policy. **The corpus rule is written into the migration header**: PRD 07's trusted corpus is kind='document' pages + APPROVED annotations, never raw scan OCR (scan transcriptions in the pages table serve the review screen; the slice-2 taxonomy pass already filters by kind).
- `src/lib/trust/notebook.ts` — `readTrustScan()` (transcription-first vision call: verbatim, `[unclear]` over guessing, key points each resting on a `sourceQuote`, honest confidence, empty-list-is-correct; Sonnet 5 default via `TRUST_NOTE_MODEL`, 16000 `max_tokens` with the truncation branch per the slice-2 lesson) + `proposeScanMappings()` (judges fit against caller-supplied candidates only — the parser rejects any (document, page) that wasn't offered, so the model cannot introduce a document the search didn't) + `selectMappingCandidates()` (plain term-overlap ranking; embeddings stay in PRD 07). Validate-don't-trust parsers throughout.
- `/advisory/notebook` — the manager work queue (per-scan status, Read This Page / Read Again, Review links) and `review/[id]` — transcription beside the audited Open button, pending points as edit-then-approve cards (wording editable, document link + page changeable, source quote shown as receipts), Approve / Set Aside per point, judged points listed read-only below.
- `actions.ts` — `extractTrustScan` (audit-or-abort log-first `scan_read`; transcription upserted; **pending points replaced, judged points never re-litigated** — re-proposals matching an approved/denied text are dropped; mapping best-effort: a mapping failure costs links, never points), `approveTrustAnnotation` (edited text + validated mapping, log-first), `denyTrustAnnotation` (log-first, denied kept).
- `evals/trust-note/` — six invented Birchwater note texts a person handwrites and photographs (print, cursive, crossed-out words, margin notes, an ambiguous figure, one no-trust-content page), fixture document pages for mapping. **Gates: zero fabricated points (scored against ground truth so OCR hallucinations count), zero restraint violations, zero forced mappings.** Accuracy + recall reported for eyeball judgment. Harness verified end-to-end (reports INCOMPLETE per missing photo).

**Review outcomes (PR #54, 2026-08-30/31)**: reviewer's 10-check RLS suite passed in full (manager transcription updates, `created_by` pin, guest sees zero annotations, no event forgery, cascade on scan delete) and cleared the migration for prod. Required fix landed same day, notably **in the eval, not the app**: the forced-mapping gate's only test surface was two pages where mapping is defensible, so a correct model would have failed and invited weakening the real prompt — recalibrated with per-page `allowedReferences`, note-02 promoted to planted (its text names the restatement), and a new note-07 whose content matches no fixture document (the corpus is seven pages now). Should-fix landed: 20MB early size guard in `readTrustScan` (API 32MB cap x base64 inflation vs the vault's 50MB). Nits taken: normalized judged-point dedupe with the "never" claim softened, verdict flips documented as audited manager recourse, stale-page cleanup on shorter re-reads, un-decoded HEIC rejected at upload with the fix in the message. Accepted as-is: stop-word filtering waits for PRD 07's embeddings.

**Owner steps, in order**

1. `supabase db push` — applies `20260831000002_trust_annotations.sql`.
2. **Produce the eval corpus** (handwrite + photograph the six fixture texts per `evals/trust-note/README.md`; at least two pages in Dad's hand ideally) and run: `TRUST_NOTE_CORPUS=/path npx tsx --env-file=.env.local evals/trust-note/eval.mts` — must gate PASS; record the dated results file. **The notebook flow is not cleared for the real notebook before this.**
3. On-prod walk with one real (non-sensitive) notebook page: read → review → approve one point with a mapping → deny one → re-read the page and confirm judged points stay judged → audit rows for all of it → forged `scan_read`/`annotation_approved` inserts by a granted guest fail at RLS.

## Slice 4 — two-factor for the vault (decided by Dan, 2026-11-28)

The same protection as [42](42-personal-finance-vault.md) §1, applied here: trust documents are equally sensitive, and an emailed sign-in link makes the inbox the key.
- **Depends on [44 — Strong Sign-In](44-strong-sign-in.md).** A migration adds 44's `is_strong_session()` (passkey sign-in, or TOTP completed) to every read path: `trust_documents`, `trust_document_pages`, `trust_annotations`, `trust_document_access` reads, `can_read_trust_object()` (storage), and the manager-only writes.
- **Agent tokens ([43](43-agent-connector.md))** need their own rule: trust reads by an agent require an explicit per-agent opt-in, the same shape as 43's finance opt-in. Otherwise an agent token can never satisfy aal2 and is silently locked out. Decide during the build whether trust gets its own consent checkbox or shares the finance one. Recommendation: its own, unticked.
- **Rollout order matters, because the vault is live**: 44 ships first, both managers (Dad, Dan) **enroll an authenticator app** (and a passkey too if they like), and only then is this migration applied. A passkey alone doesn't count (Dan, 2026-11-29: Supabase lets an email-link session add a passkey to an account with no authenticator app, so 44 counts a passkey as strong only when the account also has a verified app).
- **The vault UI says this plainly**, with the same treatment as [42 §1](42-personal-finance-vault.md):
  - the locked screen for someone without an authenticator app explains why a passkey alone isn't enough and offers **Set Up Authenticator App**;
  - the page that grants a guest access says they'll need one;
  - there's no "safe even if your email is compromised" claim for accounts without an app. Otherwise the managers lock themselves out. Granted guests (adviser, accountant) must enroll before their next visit, and the page explains why.
- Re-run the negative suite with an email-link-only session (must see nothing) and a strong session (unchanged behavior). Vault pages wrap in 44's `<RequireStrongSession>`.

## Slice 5 — intelligent import (decided by Dan, 2026-11-28)

With Q&A moving to each user's own agent (43), **the quality of what agents can read is decided at import time**. So the vault does the AI work **when a document arrives**, and agents get clean, structured, approved material through read-only tools.

**On upload** (and once over the existing corpus), the server reads the document (already page-extracted by slice 1; image-only pages go through the slice-3 vision path) and **proposes**:
- a **plain-language summary** (what this document is, its date, parties, status: current, superseded or draft);
- **key facts** with page citations: trustees, beneficiaries, distribution terms, dates, amounts, named advisers. Each fact is short, typed and cited to a page;
- **links** to related documents ("amends the 2019 restatement, Article IV"), reusing slice 3's mapping machinery;
- a **category** (slice 2's taxonomy) for uncategorized arrivals.

**A manager approves, edits or denies each proposal**, the slice 2/3 review pattern. Only **approved** summaries and facts are served to agents; raw OCR never is. Every proposal and approval is audited.

**What 43's trust tools then serve** (behind grants, `is_strong_session()` for people, per-agent opt-in for agents):
- `list_trust_documents` (name, category, approved summary, date);
- `search_trust` (text search over page text, approved summaries and facts, returning cited snippets);
- `get_trust_document_text` (full page text, audited, with a confirmation prompt).

**Build it as a reusable import-proposal module** (`src/lib/import-proposals/`: extraction, typed proposal records, approve/edit/deny review UI). [42](42-personal-finance-vault.md) slice 3 reuses it with finance prompts and encrypted storage, so keep vault-specific parts behind an adapter.

The model choice gets an **eval first** (`evals/trust-import/`): planted facts with known pages, checking that facts are faithful, citations are correct, and nothing is invented. Expect Sonnet-class, as in slice 3. It runs under the decided standard commercial API terms (no training on API data).



- Lawyer conversation: envelope encryption, audit-log retention, disclaimer wording (before 07). *(ZDR dropped 2026-08-30 — Dan's call that it will never be required.)*
- ~~Trust-doc taxonomy conversation with Dad~~ — resolved by the inferred-taxonomy decision above (slice 2); no conversation needed, the corpus + an approval pass answers it.
- Confirm with Dad that "Dropbox as frozen cold backup" matches his intent (he originally wanted out entirely; deleting later stays a one-way door he can take any time).
- PRD 08 remains gated on its own scoping conversation (what financial data belongs in-app at all).
