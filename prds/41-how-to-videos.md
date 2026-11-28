# 41 — How-To Videos

**Phase**: 2 · **Depends on**: nothing to build. Agent access comes through [43](43-agent-connector.md).
**Status**: 🟢 **ready to build: signed off by Dan (PR #63 merged 2026-11-28).** Follow the master plan's Build sequence for slice order (Dad's request 2026-11-17).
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
- **OAuth app:** a Google Cloud project with the YouTube Data API enabled. Its OAuth consent screen is **External, published to "In production" but unverified**. Only one Google account ever authorizes it (the Brand channel's owner, once), so the "unverified app" warning appears just that one time. Don't leave it in **Testing** mode: Testing-mode refresh tokens for these scopes expire after 7 days. Scopes: `youtube.upload` + `youtube.readonly` in slice 1; add `youtube.force-ssl` (caption download) in slice 2 only if automatic captions are chosen (see Security risks). The second grants channel management, so the refresh token is **one standing credential**: kept server-only (Vercel env), tied to the Brand channel and never to Dan's personal account, with revocation steps written down. Videos here aren't sensitive (Dan, 2026-11-28), so this is acceptable. It's still the one exception to the site's "no standing third-party credentials" posture, so record it as such.
- **Verify during build:** that YouTube's upload endpoint answers **CORS** for a browser `PUT` to the session URI when the session was opened server-side with our `Origin` (Google's upload infrastructure supports this for Drive, and YouTube's JS sample uses CORS uploads). If not, fall back to the browser running the whole resumable flow with a short-lived access token minted by the server. That's still no long-lived secret in the browser.

## Security risks of site uploads (and mitigations)

Reviewed 2026-11-28. Site uploads add a few new risks. None reach family data in Supabase, but each needs a deliberate answer:

| Risk | Mitigation |
|---|---|
| **The channel token leaks** (Vercel env exposed, a malicious npm dependency reads `process.env`, or a preview build runs untrusted branch code). Whoever holds it can act on the **family YouTube channel only**: upload, and with `force-ssl` also edit or delete videos. It can't reach Gmail/Drive (scopes) or the site's database. | **Production-only env var**, never Preview or Development. Preview builds run branch code, so they don't get it. **Least privilege in stages:** slice 1 requests only `youtube.upload` + `youtube.readonly` (upload and check processing; can't edit or delete). `youtube.force-ssl` is added in slice 2 only if automatic caption download is chosen over manual paste. Revocation steps are documented (Google account → Security → third-party access). Set up a Google Cloud budget/quota alert. |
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
1. **Transcript.** Pulled from YouTube's auto-generated captions once they're ready (usually minutes to hours after upload). There are two ways to get it, and the first has to be **verified during build**:
   - **Automatic:** the Data API `captions.download` called with the channel owner's OAuth token. This needs a stored refresh token with the `youtube.force-ssl` scope, which also lets the holder manage the channel. That's a standing credential, so keep it server-only, scoped to the Brand channel (never Dan's personal account), and document how to revoke it.
   - **Manual fallback:** download the caption file in YouTube Studio and paste it into the site. Always available, and the fallback if the API path doesn't pan out.
2. **Summary.** Claude turns the transcript into:
   - a 2–3 sentence summary;
   - numbered steps;
   - **timing tags**: `arrival`, `departure`, `seasonal-open`, `seasonal-close`, `as-needed`, `safety`;
   - optional equipment names ("boat", "grill").
3. **A person confirms it.** The site's standing rule applies: *AI proposes, a human confirms.* The summary shows as a draft under the video until someone with edit rights approves or edits it. Approved summaries show on the page ("Steps" under the player) and are what agents see.

**What agents get** (through PRD 43's connector, no extra work here):
- `get_property` includes each video's title, link, approved summary, steps and timing tags;
- `search_how_to` searches transcripts and steps across properties the caller can see.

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

- Verify the `captions.download` behavior for auto-generated tracks on a Brand channel during slice 2.
- If anyone ever needs a truly private video, that's the Supabase Storage path from the first draft (Pro plan).
