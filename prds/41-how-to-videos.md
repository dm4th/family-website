# 41 — How-To Videos

**Phase**: 2 · **Depends on**: nothing to build. Agent access comes through [43](43-agent-connector.md).
**Status**: 🚧 **slice 1 ✅ shipped (PR #70, reviewer Good to merge 2026-11-29).** Migration not yet applied to prod; the channel connect and test upload are the first post-merge steps. **Slice 2 (transcripts, approved steps, and the connector's side) built in PR #93**; its migration isn't applied to prod, and its eval with the real model hasn't run yet. **Slice 2b (automatic transcripts for the family channel) built in PR #97**, stacked on #93; the channel has never been connected, so nothing has run against the real YouTube yet. Signed off by Dan (PR #63 merged 2026-11-28); Dad's request 2026-11-17.
**Parallel-safe with**: most PRDs. It adds one table and a section on the property detail page. **Merge slice 1 before [43](43-agent-connector.md) slice 1b starts**, because 1b refactors property-page queries. **Owner actions before slice 1:** create the YouTube Brand channel and the Google Cloud project (YouTube Data API, OAuth consent screen published to Production), and turn on 2-step verification for both Google accounts.

---

## Why this exists

Dad wants **short instructional videos**, for example "how to clean the boat" or "how to clean the grill". That's the "how things work here" knowledge the property pages already hold as Markdown ([03](03-properties.md) `how_to`), except some of it is much easier to show than to write.

Two requirements shape the design (Dan, 2026-11-28):

1. **Videos live on the property they're about.** The boat video sits on the Loon-A-See page next to the wifi password.
2. **Agents must understand the videos, not just link to them.** A personal agent (Muse, Claude, …) should be able to answer "how do I store the boat?" from the video's content. It should also be able to act on it: *the day before your stay ends, remind the guest to store the boat properly, and link the video.* So each video needs a **transcript, a summary, steps, and a "when does this matter" tag** that the connector can serve.

## Hosting decision: unlisted YouTube on a family channel

| Option | Verdict | Why |
|---|---|---|
| **YouTube, unlisted, on a family Brand Account channel** (recommended) | ✅ | Free and unlimited, with real streaming (adaptive quality, works on every device), **upload through our own site via the API**, and **auto-generated captions**, which are our transcript source. The site stores just a video ID plus our own metadata, so the schema is tiny. It also **removes the Supabase Pro upgrade** that the first draft needed for file sizes. |
| YouTube **private** channel | ❌ | Private videos can only be shared with specific invited Google accounts, and **don't play embedded** for anyone not signed in as one of them. So most family members and guests couldn't watch on the site. **Unlisted** is the workable "private-ish" setting: not searchable or listed, viewable by anyone with the link. Dan's call (2026-11-28): how-to videos aren't sensitive, so unlisted is acceptable. |
| Google Drive | ❌ | Embeds need "anyone with the link" sharing anyway. Playback is a preview player rather than real streaming, there's no dependable caption source, and Drive integration on this site is already stuck behind a Google Cloud console change (PRD 38). |
| Google Photos | ❌ | Since the 2025 API changes, apps can only read media they created or that the user picks per session (the Picker, PRD 05). There are no stable embeddable video URLs and no captions. |
| Supabase Storage (first draft) | ❌ for now | Needs the $25/mo Pro plan for file sizes, and we'd have to build transcripts ourselves. Revisit only if a video ever needs to be truly private. |

**Channel setup (once, by Dan):** create the channel, then authorize the site's Google Cloud app as the channel (see Google's requirements below).
- Create a **Brand Account** channel ("Mathieson Family"), with Dan as owner and Dad as manager, so either can upload and it isn't tied to one person's account.
- Default upload visibility: **Unlisted**, with embedding allowed.

## How a video gets on the site (upload through the site)

Dan wants Dad to upload **through the site** (2026-11-28). That's feasible without a Google audit:

1. On the property page Dad taps **Add a How-To Video**, picks or records the clip, and types a title.
2. A server action uses the **family channel's** OAuth token to open a **YouTube resumable upload session**: `videos.insert` with `uploadType=resumable`, metadata title/description, `privacyStatus: unlisted`, `selfDeclaredMadeForKids: false`, and embedding allowed. It hands the browser only the one-time **session URI**. The channel token never leaves the server.
3. The **browser uploads the file straight to YouTube** in resumable chunks (256 KB multiples) with a progress bar. A dropped connection resumes from the last byte (`Content-Range: bytes */N` status check). Nothing streams through Vercel, so the 4.5 MB function body limit doesn't apply.
4. On completion the site records the `youtube_id`. The page shows "Processing on YouTube…" until the video is playable (poll `videos.list` `status`/`processingDetails`), then embeds it.

Pasting an existing YouTube link stays as a second option, for clips already on the channel.

**Google's requirements, checked 2026-11-28:**
- **No audit at our scale.** The YouTube API Services audit (an application form with privacy policy, terms, a screencast of the upload flow, demo login and per-endpoint quota justification; Google publishes no timeline) is required only to get **more than the default quota**. The default is far beyond a family's needs: the current `videos.insert` docs list a separate upload quota of **100 uploads/day**.
- **Unverified-project uploads:** older docs said uploads from unverified API projects (created after July 2020) were locked to **private**. The **current** `videos.insert` reference says they are **"not restricted to private viewing mode."** Treat the current page as authoritative, but **make the first build step a real test upload** to an unlisted video, viewed from a signed-out browser. If it comes back locked private, file the audit form then. Until it's approved, the paste-a-link path is the fallback.
- **OAuth app:** a Google Cloud project with the YouTube Data API enabled. Its OAuth consent screen is **External, published to "In production" but unverified**. Only one Google account ever authorizes it (the Brand channel's owner, once), so the "unverified app" warning appears just that one time. Don't leave it in **Testing** mode: Testing-mode refresh tokens for these scopes expire after 7 days. Scopes: `youtube.upload` + `youtube.readonly` in slice 1; `youtube.force-ssl` (caption download) joins them in slice 2b (Dan's decision, 2026-12-29; see Security risks). It grants channel management, so the refresh token is **one standing credential**: kept server-only (Vercel env), tied to the Brand channel and never to Dan's personal account, with revocation steps written down. Videos here aren't sensitive (Dan, 2026-11-28), so this is acceptable. It's still the one exception to the site's "no standing third-party credentials" posture, so record it as such.
- **Verify during build:** that YouTube's upload endpoint answers **CORS** for a browser `PUT` to the session URI when the session was opened server-side with our `Origin` (Google's upload infrastructure supports this for Drive, and YouTube's JS sample uses CORS uploads). If not, fall back to the browser running the whole resumable flow with a short-lived access token minted by the server. That's still no long-lived secret in the browser.

## Security risks of site uploads (and mitigations)

Reviewed 2026-11-28. Site uploads add a few new risks. None reach family data in Supabase, but each needs a deliberate answer:

| Risk | Mitigation |
|---|---|
| **The channel token leaks** (Vercel env exposed, a malicious npm dependency reads `process.env`, or a preview build runs untrusted branch code). Whoever holds it can act on the **family YouTube channel only**: upload, and with `force-ssl` also edit or delete videos. It can't reach Gmail/Drive (scopes) or the site's database. | **Production-only env var**, never Preview or Development. Preview builds run branch code, so they don't get it. **Dan's decision, 2026-12-29:** the site also asks for `youtube.force-ssl`, so it can fetch captions. Google has no narrower permission for that, and this one can also edit and delete the channel's videos. So one file makes every call with the token, only caption reads were added, no edit or delete call exists, and a suite checks the calls. The token is never logged or stored in the database, and the channel is still checked on connecting. Revocation steps are documented (Google account → Security → third-party access). Set up a Google Cloud budget/quota alert. |
| **Someone connects the wrong channel.** The OAuth callback could store any Google account's token. | The connect-channel route is **site-admin only**, and it **verifies the authorized channel ID** matches the configured family channel before storing anything. |
| **Misuse by a signed-in account** (a compromised member, or a mistake) puts inappropriate or copyrighted content on the family channel, risking strikes or channel termination. | Uploads are for **active non-guest members only**. The server checks authorization before minting a session. Per-user rate limit (e.g. 5 uploads/day), size/duration caps, an audit row per upload (who, when, video ID), and site admins can remove a video. |
| **The upload session URI leaks.** It's a short-lived capability to upload bytes for that one video. | Never logged or stored. It expires on its own and can only affect the in-flight upload. |
| **Unlisted means anyone with the link** can watch, reshare or embed it. The site's RLS protects transcripts and summaries, **not the video itself**. | Upload screen guidance: *"Videos are viewable by anyone with the link. Don't show door codes, lockbox locations, alarm codes or the address."* The Claude summary pass also **flags** spoken codes or addresses for the approver. |
| **Prompt injection through a transcript.** Spoken words become text that agents read via 43. | The summary is human-approved before agents see it. Agents receive structured fields, and the raw transcript is served as content, not instructions. |
| **Third-party embeds and privacy.** Viewers' browsers contact Google. | Use `youtube-nocookie.com` embeds, with the CSP allowing only that origin plus `i.ytimg.com`. |
| **Policy drift.** Google has changed the unverified-upload rule before. | The paste-a-link path stays as a fallback, and the first build step is a real test upload. |
| **Account takeover of the Google owner/manager accounts.** | 2-step verification or passkeys on Dan's and Dad's Google accounts (the Brand channel's owner and manager). |
| **Deleting on the site vs. on YouTube.** | v1: removing on the site **unlinks** only (the video stays on the channel for a manager to delete in YouTube Studio). This avoids needing delete permission. |

## Transcript → summary → agent-ready (the core of this PRD)

For each video:
1. **Transcript.** Pulled from YouTube's auto-generated captions once they're ready (usually minutes to hours after upload). There are two ways to get it. Slice 2 builds the second; slice 2b adds the first (Dan's decision, 2026-12-29):
   - **Automatic:** the Data API `captions.download` called with the channel owner's OAuth token. This needs a stored refresh token with the `youtube.force-ssl` scope, which also lets the holder manage the channel. That's a standing credential, so keep it server-only, scoped to the Brand channel (never Dan's personal account), and document how to revoke it.
   - **Manual fallback:** download the caption file in YouTube Studio and paste it into the site. Always available, and the fallback if the API path doesn't pan out.
2. **Summary.** Claude turns the transcript into:
   - a 2–3 sentence summary;
   - numbered steps;
   - **timing tags**: `arrival`, `departure`, `seasonal-open`, `seasonal-close`, `as-needed`, `safety`;
   - optional equipment names ("boat", "grill").
3. **A person confirms it.** The site's standing rule applies: *AI proposes, a human confirms.* The summary shows as a draft under the video until someone with edit rights approves or edits it. Approved summaries show on the page ("Steps" under the player) and are what agents see.

**What agents get** (through PRD 43's connector):
- `get_property` includes each video's title, link, approved summary, steps and timing tags;
- `search_how_to` searches approved steps and transcripts across properties the caller can see, and returns the part that answers with the video's link;
- `get_video_transcript` reads a long transcript in parts.

That's exactly what an agent needs to send "you leave tomorrow, here's how to store the boat (2-min video)": the booking end date from `get_calendar`, plus the `departure`-tagged video from `get_property`.

## Data model

`property_videos`:
- `id`
- `property_id` (FK)
- `youtube_id`
- `title`
- `description` (Markdown, optional)
- `sort_order`
- `transcript` (text, nullable until fetched)
- `transcript_source` (`auto` | `manual`)
- `summary`
- `steps` (jsonb array)
- `timing_tags` (text[])
- `equipment` (text[])
- `summary_status` (`none` | `proposed` | `approved`)
- `approved_by`
- `added_by` (FK → profiles, SET NULL)
- timestamps

RLS mirrors `properties`:
- Read: active members, and guests granted that property.
- Insert and update: active non-guest members (wiki posture, `recordRevision()` on edits).
- Delete: the person who added it, property admins and site admins.

PRD-26 active-only restrictive policies are added from day one. There's **no new storage bucket**. YouTube thumbnails come from `i.ytimg.com/vi/<id>/hqdefault.jpg`. Embeds use `youtube-nocookie.com`; check the site's CSP and `next.config` image domains.

## Build slices

1. **Slice 1: videos on property pages.**
   - **First step: the test upload** (unlisted, checked signed-out, plus the CORS check) before building UI.
   - Site upload: server-opened resumable session, direct browser-to-YouTube chunked upload, progress and resume, processing status.
   - Migration and RLS.
   - A **How-To Videos** section on `/properties/[slug]`: thumbnail grid and an inline privacy-enhanced embed.
   - The **Add a How-To Video** flow: upload a file (primary) or paste an existing YouTube link (any URL form, normalized to an ID), then title and description.
   - Reorder, edit and remove.
   - A manual transcript paste box.
   - Older-user bar (PRD 29).
2. **Slice 2: transcripts and summaries.**
   - The caption-fetch path (decide automatic vs manual-only after the API check).
   - Claude summary proposal (structured output: summary, steps, tags, equipment).
   - Review/approve UI.
   - "Steps" shown under the player.
   - An eval with 3–4 real how-to transcripts checking that steps are faithful and nothing is invented, the same eval discipline as PRD 32/40.

## Verification recipe

- **Negative suite:** a guest without a grant for property B can't read B's videos; a deactivated member reads nothing; a member can't delete someone else's video unless they're a property admin.
- **Real walk:** Dad records on his phone and uploads **through the site** over cellular. Kill the connection mid-upload and confirm it resumes. Confirm the video is unlisted and plays signed-out, and the video plays on iPhone, Android and desktop. The transcript arrives, the proposed summary is reviewed and approved, and it appears under the player.
- `tsc`, `eslint` and `next build` must all pass.

## Out of scope

Truly private video, editing or trimming, comments, and long-form family films (Legacy, [11](11-family-legacy.md)).

## Open follow-ups

- Verify the `captions.download` behavior for auto-generated tracks on a Brand channel: the first check after connecting it (slice 2b's owner steps).
- If anyone ever needs a truly private video, that's the Supabase Storage path from the first draft (Pro plan).

## Implementation (slice 1, built 2026-11-29, PR #70)

### Key files
- **Migration** `supabase/migrations/20261129000001_property_videos.sql`: `property_videos` (the data model above, all slice-2 columns included so slice 2 needs no table change) and `property_video_uploads` (the upload audit log), RLS, PRD-26 restrictive `is_active()` policies, and guard triggers. On `property_videos` they freeze `property_id`, `youtube_id`, `added_by`, `created_at` and the approval fields (`summary_status`, `approved_by`), on update and on insert. On `property_video_uploads` they make audit rows append-only.
- **Negative suite** `supabase/tests/prd41-property-videos.sql`: 44 self-checking cases inside one rolled-back transaction, safe to run on prod. Covers guest scoping, deactivated, member/adder/property-admin/site-admin delete rules, insert attribution, the ID/tag CHECKs, the column guard (the reviewer's X1 to X6: re-attributing, forging approval, swapping the clip, moving a video between properties), and audit-row tamper, backdate and delete attempts.
- **YouTube client** `src/lib/youtube/channel.ts` (server-only: token refresh, resumable session, `videos.list` status, connect/exchange with the channel check), `src/lib/youtube/ids.ts` (browser-safe link parsing, thumbnail/embed URLs, limits), `src/lib/youtube/resumable-upload.ts` (browser chunked upload with resume).
- **Actions** `src/app/(app)/properties/[slug]/videos/actions.ts`: `addVideoByLink`, `startVideoUpload`, `finishVideoUpload`, `refreshVideoProcessing`, `updateVideo`, `moveVideo`, `saveVideoTranscript`, `removeVideo`. Every write records a `property_video` revision.
- **UI** `videos/how-to-videos-section.tsx` (server, placed under the editorial chapters on `/properties/[slug]`), `videos/video-tile.tsx`, `videos/add-video-sheet.tsx`.
- **Admin** `/admin/youtube` (status, upload audit log, revocation steps), `/admin/youtube/connect` (route handler), `/admin/youtube/callback` (code exchange, channel check, show-once token). Linked from `/admin`.
- **Checks** `evals/videos/youtube-check.mts`: 82 checks. 28 for link parsing; the rest run the real upload code against a simulated YouTube upload server that drops connections, loses responses (including the final one), accepts partial chunks, returns 503s and hides the `Range` header. Every scenario must reassemble byte-identical. Run with `npx tsx evals/videos/youtube-check.mts`.
- **CSP** (`next.config.ts`): `img-src` adds `i.ytimg.com`; `frame-src` adds `www.youtube-nocookie.com`. The upload PUTs go to `www.googleapis.com`, which `connect-src` already allowed for PRD 38.

### Decisions made during build
- **Two additions to the data model.** `processing_status` (`processing`/`ready`/`failed`) drives "Processing on YouTube…" and the poll. `property_video_uploads` is the audit row the security table asks for. It's written *before* any bytes move, so it also backs the 5-uploads-a-day limit (abandoned uploads count). It has no delete policy, and a trigger refuses rewriting who/when/size or swapping a completed video ID, so the limit can't be reset and the trail can't be edited.
- **How the refresh token gets to Vercel.** The site can't write its own env, and storing the token in the database would need a definer function any member could call. So the callback page shows it **once**, only to the site admin who authorized it and only after the channel check passes, to paste into `YOUTUBE_REFRESH_TOKEN` (Production only). A token from the wrong channel is revoked on the spot. State is a 24-byte random value in an httpOnly cookie, compared in constant time.
- **The standing credential, recorded as the exception.** `YOUTUBE_REFRESH_TOKEN` is the site's one standing third-party credential. In slice 1 its scopes were `youtube.upload` + `youtube.readonly`; slice 2b adds `youtube.force-ssl`. Production-only env. Revocation steps live on `/admin/youtube`.
- **Env gating.** Without the four `YOUTUBE_*` vars the upload tab is hidden and the sheet shows only Paste a Link. So previews and local dev work, and the paste path is the fallback if Google ever locks unverified uploads to private.
- **`finishVideoUpload` verifies with YouTube.** Before linking, it checks that the reported video exists **on the configured family channel** and belongs to an audit row the caller started. It then claims that row atomically (`youtube_id is null` → set), so one audit row links exactly one video. A browser can't report an arbitrary video as its upload.
- **Column guard (from review of `ae14598`).** The update policy is deliberately broad (wiki posture), so the columns other rules depend on are frozen by trigger rather than by policy. Without it, a member could rewrite `added_by` to delete anyone's video, swap `youtube_id` to an unchecked video, move a video to a property they admin, or mark a summary approved. The audit insert policy also pins `started_at = now()`, so the log can't be backdated.
- **Session URI origin.** The server opens the session with the browser's own `Origin` header (www vs apex matters for CORS), falling back to `NEXT_PUBLIC_SITE_URL`.
- **Resume.** XHR (fetch has no upload progress), 8 MiB chunks, exponential backoff up to 30 s, waits for `online`, and a status query (`bytes */N`) after any failure. After 10 consecutive failures it stalls with **Try Again**, which resumes from YouTube's offset rather than restarting. A lost final response is recovered from the status query's body. If CORS hides `Range`, it assumes the chunk landed and self-corrects on the next mismatch (covered by the checks). The session URI lives only in component memory.
- **Limits.** 4 GB and 15 minutes (YouTube's own cap for channels without phone verification), both checked in the browser before uploading. Size and MIME are re-checked on the server.
- **Click-to-load player.** Tiles show the `i.ytimg.com` thumbnail and a Play button. The `youtube-nocookie.com` iframe loads only when pressed, so opening a property page doesn't contact the player.
- **Reorder** uses Move Up / Move Down buttons, not drag (PRD 29: works the same by finger, mouse and keyboard).
- **Remove = unlink**, through `ConfirmButton`. The dialog says the video stays on the channel. Shown to the adder, property admins and site admins; RLS enforces it, and a refused delete (0 rows) surfaces as an error.
- **Transcripts.** Readable by anyone who can see the video, with a paste box for members (`transcript_source = 'manual'`). The revision records only the length change, not the text.
- **Guests** see the section only when the property has videos; they get no Add/Edit/Move/Remove.

### Verification so far
- `tsc`, `eslint` (whole repo) and `next build` pass.
- All migrations, including this one, applied cleanly to a local Postgres 16 with Supabase auth/storage stubs. Negative suite **44/44**. Mutation checks: dropping the delete and active-only policies fails 8 cases, and dropping the column guards fails 12, so the suite catches regressions.
- `evals/videos/youtube-check.mts` **82/82**.
- Visual check of the section, tiles, processing state and sheet at desktop and iPhone width (throwaway preview route, not committed).

### Not yet done (owner / post-merge)
- **The first build step, the real test upload, couldn't be run from the build session**: there are no YouTube credentials outside Vercel Production. It becomes the first step after merge:
  1. Check that `NEXT_PUBLIC_SITE_URL` is `https://www.mathiesonfamily.app` in Vercel Production. The callback URI and the state cookie both depend on it matching the host the admin starts from. Add the redirect URI to the OAuth client, set `YOUTUBE_OAUTH_CLIENT_ID` / `_SECRET` / `YOUTUBE_CHANNEL_ID` (Production only) and redeploy.
  2. `/admin/youtube` → Connect the Channel → paste the token → redeploy.
  3. Upload a short clip from a property page; open its link in a signed-out browser and confirm it's **unlisted, not private**, and plays.
  4. That upload is also the **CORS check**. If the browser's PUT to the session URI is refused, fall back to the PRD's alternative (server mints a short-lived access token and the browser runs the whole resumable flow); it's a change confined to `startVideoUpload` and `resumable-upload.ts`. If the video comes back locked private, file the YouTube API audit form and use Paste a Link meanwhile.
- **Apply the migration to prod** and run `supabase/tests/prd41-property-videos.sql` there.
- The real walk from the verification recipe (Dad on cellular, kill the connection mid-upload, iPhone/Android/desktop playback). Transcript and summary steps belong to slice 2.
- Set a Google Cloud budget/quota alert on the project (security table).

### Follow-ups
- **Done in slice 2:** replace the approval freeze in `property_videos_guard()`. Moving to `approved` requires `approved_by = auth.uid()`. Editing the summary, steps, tags or equipment of an approved row resets it to `proposed`. Agents (43 s1b) trust "approved", so it must never be forgeable.
- If the CSP flips to enforcing (PRD 28), re-check the YouTube hosts above.


## Implementation (slice 2, built 2026-12-29, PR #93)

A person asks their agent "how do I clean the grill?" and gets the approved steps with the video's link.

### Key files
- **Migration** `supabase/migrations/20270101000001_video_steps.sql`: adds `property_video_drafts` (the steps being worked on, and the reviewer's notes), replaces the two guard triggers' functions on `property_videos`, adds `save_video_steps()`.
- **Shared rules** `src/lib/videos/steps.ts`: limits, timing tags, matching a quote to the transcript, spotting spoken codes and addresses.
- **Claude's draft** `src/lib/videos/suggest-steps.ts`: the prompt and the structured answer. Uses the site's existing `ANTHROPIC_API_KEY`; without it, the Suggest button isn't there and steps can still be written by hand.
- **Page** `video-steps.tsx`, with `actions.ts`, `video-tile.tsx` and `how-to-videos-section.tsx` in `src/app/(app)/properties/[slug]/videos/`.
- **Connector** `src/lib/mcp/tools/videos.ts` (`get_video_transcript`, and how a video is described), `properties.ts` (`get_property`, `search_how_to`), `shared.ts` (matching a question's words).
- **Checks** `supabase/tests/prd41-s2.sql`, `evals/agent-connector/how-to.mjs`, `evals/videos/steps-check.mts`, `evals/videos/steps-eval.mts`.

### Decisions made during build
- **In this slice transcripts are pasted, for every video,** with no new YouTube permission. **Dan's decision, 2026-12-29:** transcripts for the family channel's videos will also be fetched automatically, with the `youtube.force-ssl` permission, in a PR of its own (slice 2b).
- **Drafts and approved steps are kept apart.** `property_video_drafts` is readable only by family members in a browser. `property_videos` holds only approved steps, and nobody writes them there: approving copies them from the draft. So the database itself decides who can read a draft, not only the page and the tools.
- **The database enforces approval**, for every caller. Changing the draft takes the approved steps down. Approving is by the person signed in, in their own name. An agent can't do it. If the approver's name is ever removed, the steps go back to a draft.
- **The history** keeps the words of approved steps only. For a draft it says that it changed.
- **Nobody approves what they weren't shown.** Approve sends back the steps on the screen; if they've changed since, nothing is saved.
- **Any active member who isn't a guest can approve**, the same people who can edit the video.
- **A draft stays with members.** Guests' pages and every agent, a member's included, get nothing from it.
- **Checking a draft:** each step shows the words it came from ("Heard: ..."), found in the transcript by the site and not taken on Claude's word. A step with no match says to check it. Spoken codes, addresses and text that reads like instructions are flagged above the draft, by Claude and by a plain pattern check.
- **A transcript is readable as soon as it's pasted**, by everyone who can see the video, as in slice 1. An agent is told when nobody has approved steps from it. The paste box says to leave out codes and addresses.
- **Replacing a transcript doesn't undo an approval.** The approval is of the steps. Notes that quote words no longer in the transcript are dropped.
- **Long transcripts:** search returns the 1,500 characters that best match the question, and `get_video_transcript` gives 8,000 at a time.
- **Words are data.** Titles, summaries, steps and transcripts come back as `{written_by, text}`. Descriptions still aren't served.
- **No new tool that changes anything.** Agents have no way to paste, draft or approve.

### Verification
All on scratch databases with made-up people and videos.

| What | Result |
|---|---|
| `prd41-s2.sql` | 83 checks, 0 failed. 27 deliberate breaks of the migration's rules, each caught |
| Every other suite in `supabase/tests` | same results before and after the migration; `prd43-s2c.sql` now has 211 checks, 0 failed |
| What each person's browser can do (`browser_only`) | unchanged, apart from the new function and the new table |
| `parity.sh` | parity 250, bookings 223, edits 200, admin 244, videos 94, how-to 52, writes 85: all passed |
| `open-forms`, `storage`, `media`, `site-storage`, `site-photos`, `run.mjs` | 14, 187, 152, 55, 71 and 22: all passed |
| Main's build on the new schema | all its suites passed on the final migration. In an earlier run beside other load, one edits check (six saves at once) failed; it passed on a quiet machine |
| `steps-check.mts` (no key needed) | 71 checks, 0 failed |
| Browser walk at 390 and 1280 pixels | paste, suggest, edit, approve, and a guest's view |
| Claude Security scan of the branch (`c1120dd`, medium) | 2 findings, both low, both fixed since: drafts moved to their own table, and the check for spoken codes stops at 50 (transcripts are also capped at 200,000 characters in the database). Slice 2b's scan covered the fixes and reported nothing in them |
| **`steps-eval.mts` (the real model)** | **Not run: it needs `ANTHROPIC_API_KEY`, which the build session doesn't have.** In `how-to.mjs` a stand-in answers as Claude, so nothing here shows how good the real drafts are |

### Rollout
1. Apply `20270101000001_video_steps.sql`. The live app keeps working on it. It doesn't depend on `20270102000001` or `20270103000001` and can follow them; if they're already applied, `supabase db push` needs `--include-all`.
2. Merge and deploy.

### Follow-ups
- Run `npx tsx --env-file=.env.local evals/videos/steps-eval.mts` and record the GATE line here. The PRD asked for real transcripts; these five are made up, because the repo is public.
- Slice 2b: automatic captions for the family channel, as Dan decided on 2026-12-29.
- Not checked: whether a profile that added a video can be deleted, since the guard refuses a change to `added_by`.

## Implementation (slice 2b: automatic transcripts, built 2026-12-29, PR #97)

A video on the family channel gets its transcript from YouTube's captions, whether it was uploaded through the site or added by link, and whenever it was added. Everything else is pasted, as before.

### Key files
- **Migration** `supabase/migrations/20270101000002_video_captions.sql`: when the site last asked and what it found, and a trigger that keeps captions from replacing a person's transcript.
- **YouTube** `src/lib/youtube/channel.ts`: the new permission, `captionsAllowed()`, and the two caption reads.
- **Rules** `src/lib/videos/captions.ts`: when to ask, which track to take, and turning the file into a transcript.
- **Action** `videos/captions-actions.ts`, with the status and button in `video-tile.tsx`.
- **Checks** `supabase/tests/prd41-s2b.sql`, `evals/agent-connector/captions.mjs`, `evals/videos/captions-check.mts`.

### Decisions made during build
- **Asked on a visit.** When a member opens a property page, the site asks about up to two videos at a time that have no transcript. If captions aren't ready, it waits 10 minutes, then 1, 6, 24, 24, 72 and 168 hours, and after 8 checks only the **Check YouTube Now** button asks (at most every 15 minutes). No scheduled job.
- **Quota.** By Google's published costs as reported elsewhere (its own page couldn't be opened from the build session), a check is about 50 units and a download about 200, out of 10,000 a day. Uploading has its own limit.
- **The browser names one of our videos and nothing else.** The server looks up the YouTube ID, checks that the person may change the video, and confirms with YouTube that it's on the family channel and unlisted or public, never private. Answers are limited to 15 seconds and 2 MB, and redirects are refused.
- **A person's words stay.** Captions go only where nobody has pasted, edited or removed a transcript. The database enforces it.
- **A person looks first if something sounds like a code or an address.** Guests and agents can read a transcript once it's saved, so those captions aren't saved. **Review the Captions** puts them in the form to edit and save. The check goes by patterns, so it can miss one.
- **Steps follow as a draft** when nobody has started one. A person still approves them.
- **An earlier token keeps working.** Uploads stay on, and `/admin/youtube` says automatic transcripts aren't set up until the channel is connected with the new permission. Connecting is refused if Google didn't grant every permission.
- **Not confirmed:** whether Google lets a channel's owner download *automatically generated* captions. Its docs couldn't be opened from the build session, and other sources don't say. If it refuses, the page keeps saying to paste, and nothing else changes.

### Verification
On scratch databases, with made-up people and videos, and **a stand-in answering as Google**. Nothing has run against the real YouTube.

| What | Result |
|---|---|
| `prd41-s2b.sql` | 16 checks, 0 failed. 6 deliberate breaks of the migration's rules, each caught |
| Every other suite in `supabase/tests` | passed |
| `captions.mjs` | 33 checks, all passed, with every call made to Google listed and checked |
| The rest of `parity.sh`, `open-forms`, `storage`, `media`, `site-storage`, `site-photos` | all passed |
| `captions-check.mts` | 20 checks, 0 failed |
| Slice 2's build and main's, on the new schema | their connector suites passed |
| Browser walk at 390 and 1280 pixels | fetched, waiting, to review, another channel, and a guest's view |
| Claude Security scan of this branch, slice 2 included (`baec7e1`, medium) | verified; 1 finding, low, fixed since: captions are fetched only for unlisted or public videos. The fix has tests and hasn't been scanned again |

### Owner steps
The channel has never been connected, so this is the first-time setup. Connecting once covers uploads and transcripts.
1. Apply `20270101000001_video_steps.sql`, then `20270101000002_video_captions.sql`, to production, and deploy. If `20270102000001` or `20270103000001` are already there, `supabase db push` needs `--include-all`.
2. In Google Cloud, in the family project: check that **YouTube Data API v3** is enabled. Under the OAuth consent screen (**Google Auth Platform**), check that it's **In production**, and under **Data Access** add `youtube.upload`, `youtube.readonly` and `youtube.force-ssl`.
3. In the project's web OAuth client, add the redirect address `https://www.mathiesonfamily.app/admin/youtube/callback`.
4. In Vercel, for **Production only**, set `YOUTUBE_OAUTH_CLIENT_ID`, `YOUTUBE_OAUTH_CLIENT_SECRET` and `YOUTUBE_CHANNEL_ID` (starts with "UC"), and check that `NEXT_PUBLIC_SITE_URL` is `https://www.mathiesonfamily.app`. Redeploy.
5. Open `/admin/youtube`, choose **Connect the Channel**, pick the Mathieson Family channel, and leave every permission ticked.
6. Copy the token it shows once into `YOUTUBE_REFRESH_TOKEN` in Vercel, **Production only**. Redeploy. `/admin/youtube` should say that uploads and automatic transcripts are on.
7. **The real check:** open a property page with a family-channel video that has captions in YouTube Studio and no transcript here. Its transcript should appear within a minute, with draft steps after it. If it doesn't, press **Check YouTube Now** and note what it says.

If the channel was already connected: do step 2's `youtube.force-ssl` part, then 5 to 7, replacing the old token.
