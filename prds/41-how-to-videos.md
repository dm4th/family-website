# 41 — How-To Videos

**Phase**: 2 · **Depends on**: nothing to build. Agent access comes through [43](43-agent-connector.md).
**Status**: 📝 **draft, revised after Dan's review on 2026-11-28** (Dad's request 2026-11-17).
**Parallel-safe with**: most PRDs. It adds one table and a section on the property detail page.

---

## Why this exists

Dad wants **short instructional videos**, for example "how to clean the boat" or "how to clean the grill". That's the "how things work here" knowledge the property pages already hold as Markdown ([03](03-properties.md) `how_to`), except some of it is much easier to show than to write.

Two requirements shape the design (Dan, 2026-11-28):

1. **Videos live on the property they're about.** The boat video sits on the Loon-A-See page next to the wifi password.
2. **Agents must understand the videos, not just link to them.** A personal agent (Muse, Claude, …) should be able to answer "how do I store the boat?" from the video's content. It should also be able to act on it: *the day before your stay ends, remind the guest to store the boat properly, and link the video.* So each video needs a **transcript, a summary, steps, and a "when does this matter" tag** that the connector can serve.

## Hosting decision: unlisted YouTube on a family channel

| Option | Verdict | Why |
|---|---|---|
| **YouTube, unlisted, on a family Brand Account channel** (recommended) | ✅ | Free and unlimited, with real streaming (adaptive quality, works on every device), phone upload from the YouTube app, and **auto-generated captions**, which are our transcript source. The site stores just a video ID plus our own metadata, so the schema is tiny. It also **removes the Supabase Pro upgrade** that the first draft needed for file sizes. |
| YouTube **private** channel | ❌ | Private videos can only be shared with specific invited Google accounts, and **don't play embedded** for anyone not signed in as one of them. So most family members and guests couldn't watch on the site. **Unlisted** is the workable "private-ish" setting: not searchable or listed, viewable by anyone with the link. Dan's call (2026-11-28): how-to videos aren't sensitive, so unlisted is acceptable. |
| Google Drive | ❌ | Embeds need "anyone with the link" sharing anyway. Playback is a preview player rather than real streaming, there's no dependable caption source, and Drive integration on this site is already stuck behind a Google Cloud console change (PRD 38). |
| Google Photos | ❌ | Since the 2025 API changes, apps can only read media they created or that the user picks per session (the Picker, PRD 05). There are no stable embeddable video URLs and no captions. |
| Supabase Storage (first draft) | ❌ for now | Needs the $25/mo Pro plan for file sizes, and we'd have to build transcripts ourselves. Revisit only if a video ever needs to be truly private. |

**Channel setup (once, by Dan):**
- Create a **Brand Account** channel ("Mathieson Family"), with Dan as owner and Dad as manager, so either can upload and it isn't tied to one person's account.
- Default upload visibility: **Unlisted**, with embedding allowed.

## How a video gets on the site

1. Dad films the clip and uploads it **with the YouTube app** to the family channel as Unlisted. That's the upload experience phones are best at, with resumable uploads and no work for us.
2. On the property page he taps **Add a How-To Video**, pastes the YouTube link, and adds a title.
3. The site stores the row and embeds the player straight away.

*Why not upload through the site?* The YouTube Data API locks videos uploaded by an **unverified** API project to private until Google audits the project. That's a real process for one family's handful of clips. If Dan wants it later, apply for the audit then.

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
   - Migration and RLS.
   - A **How-To Videos** section on `/properties/[slug]`: thumbnail grid and an inline privacy-enhanced embed.
   - The **Add a How-To Video** flow: paste a link (any YouTube URL form, normalized to an ID), title, description.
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
- **Real walk:** Dad uploads from his phone with the YouTube app, pastes the link, and the video plays on iPhone, Android and desktop. The transcript arrives, the proposed summary is reviewed and approved, and it appears under the player.
- `tsc`, `eslint` and `next build` must all pass.

## Out of scope

Uploading through the site, truly private video, editing or trimming, comments, and long-form family films (Legacy, [11](11-family-legacy.md)).

## Open follow-ups

- Verify the `captions.download` behavior for auto-generated tracks on a Brand channel during slice 2.
- If anyone ever needs a truly private video, that's the Supabase Storage path from the first draft (Pro plan).
