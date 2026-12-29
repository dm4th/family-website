# 47 — Photos and Videos Through an Agent

**Phase**: 3 · **Depends on**: [43](43-agent-connector.md) slices 2a, 2b, 2c and 3. Slice 4 here also needs [41](41-how-to-videos.md) slice 1's channel connected.
**Status**: 🔨 **slice 1 merged 2026-12-29 (PR #88)**: photos through an agent. **Slice 2 merged 2026-12-29 (PR #90)**: videos by YouTube link. **Slice 3 built 2026-12-29 (PR #92)**: HEIC on the site's own uploads. See Implementation for each. Signed off by Dan 2026-12-28. Asked for by Dad's agent.
**Parallel-safe with**: PRDs that don't touch the agent connector, the photo pipeline or `/properties/[slug]`. Not with another PRD 43 slice: both change the tool list, its tests and the lists in `prd43-s2c.sql`.

---

## Why

An agent can write a property's how-to but can't add the photo or clip that goes with it. Dad's agent has cleaning photos and a video ready for the property pages.

iPhone photos are usually HEIC. Most browsers can't show HEIC, and today the site stores one as it arrived. This PRD converts them to JPEG, for agents and for the site's own uploads.

## Slices

One PR each, in this order.

| Slice | What | Needs |
|---|---|---|
| **s1** | Photos through an agent, HEIC included | 43 s3 merged |
| **s2** | Videos through an agent, by YouTube link | s1 merged (same tool list) |
| **s3** | The site's own uploads convert HEIC too | s1, whose converter it reuses |
| **s4** | An agent uploads to the family channel through the site. **Only if s2 turns out not to be enough** | s2; 41 s1's channel connected and a test upload recorded |

## Onboarding

Read these first:
1. [PRD 43](43-agent-connector.md): the principles, then slices 2a (two steps), 2b (one set of rules for pages and tools) and 2c (agents change things only through the connector).
2. [PRD 17](17-image-performance.md): the display copy and thumbnail. Code: `src/lib/image-resize.ts`, `src/lib/photo-utils.ts`.
3. [PRD 41](41-how-to-videos.md), for s2 and s4. Code: `src/lib/youtube/ids.ts`, `src/lib/youtube/channel.ts` and the property's `videos/actions.ts`.
4. `src/lib/mcp/two-step.ts` and [evals/agent-connector/README.md](../evals/agent-connector/README.md).

## Decisions

| Decision | Answer |
|---|---|
| Who finishes a photo | ✅ **The agent** (Dan, 2026-12-28). Nobody has to click Add on the site |
| HEIC | ✅ **Converted to JPEG automatically** (Dan, 2026-12-28) |
| How a video gets there | ✅ **The agent uploads it with its own YouTube connection, then gives the site the link** (Dan's suggestion, 2026-12-28) |
| Photos per request | ✅ **Up to 5** (Dan, 2026-12-28), with one preview and one yes for each step |
| Daily photo limit | ✅ **30 per person** (Dan, 2026-12-28) |
| Where a photo goes | Recommended: **the property's gallery.** Photos inside a how-to section need a site feature first |
| Draft flag | Recommended: **no.** The preview is where the person checks |

## Tools

| Tool | What it does | On the site | Who |
|---|---|---|---|
| `request_photo_upload` (s1) | Reserves up to 5 photos for one property and returns an upload link for each | Photo upload | members and admins |
| `attach_photos` (s1) | Checks the uploaded files, makes the site's copies and adds them to the property's gallery | the same | whoever reserved them, through the same agent |
| `add_property_video` (s2) | Adds a YouTube video to the property's How-To Videos, from its link. Without a link, says how to upload one | Add a How-To Video, Paste a Link | members and admins |
| `request_video_upload` (s4, if built) | Opens a YouTube upload for one clip on the family channel and returns its one-time link | Add a How-To Video | members and admins |
| `attach_video` (s4, if built) | Checks the clip is on the family channel and adds it to the property's How-To Videos | the same | whoever reserved it, through the same agent |

- Guests get none of them, as on the site.
- All are two-step: a preview, then the same call with the confirmation.
- Captions, titles and file names come back as `{written_by, text}`.
- **No tool deletes, reorders or replaces anything.** That stays on the site.

---

## Slice 1: photos through an agent

### How it works

1. **Request.** `request_photo_upload` takes the property and, for each photo, a file name, type, size and optional caption. The preview lists them. The confirm writes one reservation per photo and returns `{upload_id, upload_url, expires_at}` for each.
2. **Upload.** The agent PUTs each file to its link. It lands in a private staging bucket, `photo-staging`.
3. **Preview.** `attach_photos` takes the upload ids. The server reads each file and checks its real type from its bytes, its size and its dimensions. The preview shows:
   - **a small copy of each picture, and a link to see it** for apps that don't show pictures, so the person approves the photo and not a file name;
   - its caption, the property, and that guests who can see the property will see it;
   - **whether it will become the property's cover.** A property with no chosen cover shows its newest photo.
4. **Confirm.** The server makes a 2048px display JPEG and a 400px thumbnail, at the sizes and quality in `photo-utils.ts`, with all metadata removed, location included. It saves both to `photos`, then calls the database function. That checks the confirmation and adds the photo, its history entry and the log row in one transaction. Last, the staged file is deleted.

### Formats

JPEG, PNG, WebP and **HEIC/HEIF**, up to 25 MB and 50 megapixels each. Everything is stored as JPEG, under a `.jpg` name. The agent doesn't convert anything first.

**Converting HEIC.** `sharp` does the resizing, but the version npm installs can't read HEIC. So `heic-decode` (libheif compiled to WebAssembly) reads the file, and `sharp` makes the copies.

Tried on a Linux server, 2026-12-28:

| File | Time | Peak memory |
|---|---|---|
| 12 megapixels, 1.9 MB | 1.2 s | 265 MB |
| 48 megapixels, 2.2 MB | 2.8 s | 753 MB |

- A sideways photo came out upright, for all three rotations tried. A file that isn't really HEIC was refused.
- **Convert one photo at a time**, to keep memory down.
- **Check the dimensions before decoding.** Both libraries give them first.
- **Keep the colors right.** The decoder returns pixels without the color profile, and iPhone photos use a wide-color one. Read the profile and convert to sRGB, or colors look washed out.
- A Live Photo gives its still picture. A file holding several pictures gives its main one.
- `libheif-js` is LGPL-3.0. Use it as an unmodified npm dependency.
- The tests above used made-up files and one sample. **Try real iPhone photos before building on it**, including HDR and Live Photos.

### The storage rule

43 s2c says an agent's token adds, changes and deletes no files. Making an upload link, saving the copies and clearing the staged file each need one of those, and the site has no service-role key. So the rule gets **one exception: the exact paths of the caller's own live reservation.**

| Path | Add | Read | Delete | Replace |
|---|---|---|---|---|
| The staged file in `photo-staging` | while reserved and not expired | the reserver | the reserver | never |
| The display copy and thumbnail in `photos` | while reserved and not expired | as today | the reserver, until the photo is attached | never |

- The site picks all three paths. The exception matches on person, agent, reservation and exact path, through one database function that the policies call.
- `photo-staging` is private and has its own limits: 25 MB and the accepted types.
- The rule for tables doesn't change: rows are written only by this slice's database function.
- Browser sessions aren't affected.
- **What enforces what.** Storage enforces the paths, sizes and types. Our server does the resizing, conversion and metadata removal, as the browser does for the site's own uploads. Say so in PRD 43 next to 2c's rule.

### Links, repeats and leftovers

- **A lost answer.** Upload links are never stored or logged. Repeating a confirmed `request_photo_upload` returns the **same reservation with a new link**, if it's live and nothing has been uploaded yet.
- **Expiry.** A reservation lasts 30 minutes. Supabase sets the link's own lifetime, which may be longer. A file that arrives late stays in staging and can't be attached.
- **The same photo twice.** A photo with the same person, property, file name and size as one already attached is refused. One that's only reserved returns that reservation. Requests take turns with an advisory lock, as in 43 s2a.
- **What a confirmation covers.** The staged file's stored version, the caption, the property and whether the photo becomes the cover. If any of those change, the agent has to preview again.
- **A failed confirm.** Storage isn't part of the database transaction. If the database refuses, the server deletes the copies it just made. A retry that finds copies from an unfinished attempt deletes them and makes new ones.
- **Leftovers.** Nothing on the site can run a scheduled cleanup with permission to delete files. So each new `request_photo_upload` first clears that person's own expired ones.
- **Limit.** 30 photos per person per day, counted from reservations. It also caps what can build up in staging.

### Data

- **`agent_photo_uploads`**: id, profile_id, client_id, property_id, file name, declared type and size, caption, the three paths, status (`reserved` or `attached`), photo_id, expires_at, created_at. The person can read their own. Only the database function writes it.
- **`photos.source`** also allows `agent`. The `PhotoSource` type and the admin storage tally need it too.

---

## Slice 2: videos by YouTube link

The agent uploads the clip with its own YouTube connection. The site never holds the file or a YouTube credential for this. It only needs the link.

1. **Ask how.** `add_property_video` called with a property and no link changes nothing and returns the steps to give the person or follow:
   - upload the clip to YouTube with the agent's own connection, or in the YouTube app;
   - **to the family channel, if that connection can choose it**; otherwise the person's own channel;
   - visibility **Unlisted**, embedding allowed, not made for kids;
   - before uploading: anyone with the link can watch, so no door codes, lockbox locations, alarm codes or address on camera;
   - then call the tool again with the link YouTube returned.
2. **Preview.** With a link, a title and an optional description, the server checks the video with YouTube's public oEmbed address, which needs no key. The preview shows YouTube's own title, channel and thumbnail, set apart as `{written_by, text}`, with the title and description the page will use and who will see it.
3. **Confirm.** One database function adds the video, its history entry and the log row in one transaction.

- **Connectors don't talk to each other.** This tool can only return instructions; the agent carries the link from YouTube to the site. An agent with no YouTube connection can still take a link the person gives it.
- **One set of rules.** The page's Paste a Link form and the tool run the same database function, as in 43 s2b.
- **Links:** whatever `parseYouTubeId()` accepts, and only the video's id is kept. A video already on that page is refused.
- **The video can't be checked** (it's private, was deleted, or doesn't allow embedding): refuse, say which it might be, and say to set it to Unlisted. A video still processing may fail too, so say to try again in a few minutes.
- oEmbed doesn't say whether a video is Unlisted or Public. The preview says to check.
- If YouTube doesn't answer, say so and change nothing.
- **Limit:** 10 videos per person per day through an agent.
- YouTube's titles and channel names are other people's text. They're never instructions.

**What it means when a clip isn't on the family channel**
- It belongs to whoever uploaded it. If they delete it or make it private, it stops playing on the site.
- PRD 41 slice 2 can fetch captions only for the family channel. For other clips, someone pastes the transcript.

---

## Slice 3: HEIC on the site

Today a HEIC picked on the site is stored as it arrived, with no thumbnail, and most browsers can't show it. After this slice it's stored as a JPEG with a thumbnail, like any other photo.

- **Where:** every place that uses `prepareImageForUpload()` for photos: property and profile photos, albums and the album zip import. Google Photos imports already arrive as JPEG.
- **Recommended: convert on the server, with s1's converter.** The browser uploads the HEIC to `photo-staging`, and a server action makes the two copies and clears the staged file. The person's own session does the storage work, so this needs a staging rule for a person's own files, separate from the agent exception.
- **Why not in the browser:** the decoder needs WebAssembly, which the site's content security policy doesn't allow. Don't loosen the policy for this.
- If a conversion fails, say so and store nothing: "We couldn't read that photo. Try saving it as a JPEG first."
- The trust vault and My Finances keep their own rules for originals. This slice doesn't touch them.
- **Existing HEIC photos:** count them on prod first. If there are any, Dan decides whether to convert them.

---

## Slice 4, only if needed: uploading to the family channel through the site

For an agent with no YouTube connection of its own, or if clips have to be on the family channel and s2 can't put them there. Ask Dan before starting it.

The clip goes straight from the agent to the family YouTube channel. The site never holds the file.

1. **Request.** `request_video_upload` (property, title, description, size, type). **This preview is the real approval:** once uploaded, the clip is on YouTube and the site can't delete it. The preview says so, and that anyone with the link can watch, so no door codes, lockbox locations, alarm codes or address on camera.
2. **Open.** The confirm writes the upload row. The server then opens a resumable upload with the channel's token (unlisted, embeddable, not made for kids) and returns the one-time link. The channel token never leaves the server.
3. **Upload.** The agent sends the file to that link. YouTube's last answer has the video's id.
4. **Attach.** `attach_video` (upload id, YouTube id), preview, confirm. The server checks that the video is on the family channel, is unlisted and was uploaded after the request. It's then added to the page, which shows "Processing on YouTube…" until it plays.

- **Reuse `property_video_uploads`**, not a new table, so the limit of 5 a day covers the site and agents together. It gets the agent's client id, empty for a browser.
- **A lost link:** repeating the confirmed request opens a new YouTube upload for the same row, while nothing is attached to it.
- One upload row links one video, as on the site.
- PRD 41's rule that the upload link goes only to the browser becomes "the browser or agent doing that upload". It's still never logged or stored.
- The channel check is the server's, because the database can't ask YouTube. A member can already add any YouTube link on the site.
- The video tools are hidden while the YouTube settings are missing.

---

## Pre-flight: check before building the rest

**s1**
1. **On a real Supabase Storage server, not the test stand-in:** with the exception in place, an agent's token can make a link for its reserved path and for no other. Uploading twice to one link is refused. Record how long links last. **If this fails, stop and ask Dan: the design depends on it.**
2. **Real iPhone HEIC photos convert on a Vercel preview**, with the right rotation and colors, within the function's memory and time limits.
3. **Dad's agent can PUT a file to a link.** Not every agent app can.
4. **A tool can return a picture, and the agent apps show it.** If they don't, return a short-lived link to view it.

**s2**

5. From a Vercel preview, what oEmbed answers for an unlisted, a private, a deleted and a no-embedding video, and for one still processing.
6. Whether Dad's agent has a YouTube connection that can upload, set Unlisted and return the link. If the clip comes out Private, YouTube is limiting that connection: the person changes it to Unlisted in YouTube. Neither blocks the slice, because a link the person pastes works too.

**s4**

7. An upload to the YouTube link works from outside a browser.

## Likely file layout

```
supabase/migrations/<ts>_agent_photos.sql   # s1: reservations, bucket, storage exception, function
supabase/migrations/<ts>_agent_videos.sql   # s2: the function the page and the tool share
supabase/migrations/<ts>_photo_staging.sql  # s3: a person's own staged files
src/lib/media/reencode.ts                   # s1: any accepted type to display copy and thumbnail; s3 reuses it
src/lib/mcp/tools/media.ts                  # s1, s2: the tools
src/lib/youtube/oembed.ts                   # s2
src/lib/image-resize.ts                     # s3
supabase/tests/prd47-*.sql
evals/agent-connector/media.mjs
```

Each agent slice also adds its tool names to `is_agent_write_tool()`, its functions to the lists in `prd43-s2c.sql` and `writes.mjs`, and plain labels to Connected Agents. `sharp` and `heic-decode` become direct dependencies.

## Verification recipe

**Every slice:** `tsc`, `eslint`, `next build`; all earlier connector suites pass; `main`'s build works on the new schema; a Claude Security scan before the PR is marked ready.

**s1**
- **Database suite**, as a guest, member, property admin and site admin:
  - reserve, attach, a repeat, and an expired reservation;
  - someone else's reservation, and the same person through a different agent;
  - the daily limit, and two identical requests at the same moment;
  - every storage action on a reserved path, a neighbouring path and other buckets, at each stage.
- **2c's suite** passes, with the storage exception listed and explained. What a browser session can do is the same before and after.
- **Upload run** (`media.mjs`):
  - JPEG, PNG, WebP and HEIC end to end; a sideways phone photo comes out upright; a wide-color photo keeps its colors;
  - a file that isn't what it claims, one over 25 MB, one over 50 megapixels and a damaged HEIC are all refused;
  - the stored copies are JPEG, the right sizes, with no metadata;
  - the cover warning, a lost link, a failed confirm and leftover clearing;
  - the person can remove the photo on the site afterwards.

**s2**
- **Database suite and run:** the page and the tool leave the same row and history; a repeat changes nothing; a duplicate, a guest, a link that isn't one video and an 11th in a day are refused.
- No link returns the steps and changes nothing.
- One unlisted clip end to end on prod: uploaded by an agent or a person, added by link, playing on the property page.

**s3**
- A HEIC from each upload place shows in Chrome, Safari and Firefox, with a thumbnail. JPEG, PNG, WebP and GIF uploads behave as before.
- A damaged HEIC gives the message and leaves nothing behind.

**s4, if built**
- One real clip end to end. A video from another channel, one already linked and one from before the request are refused.

**Rollout, each PR:** apply the migration, then deploy.

## Not in this PRD

Removing or reordering media through an agent, photos inside how-to sections, photos for people or albums through an agent, and image transforms on Supabase Pro.

---

## Implementation

### Slice 1 (PR #88, built 2026-12-28): photos through an agent

**What shipped**
- **`request_photo_upload` and `attach_photos`**, for members and admins: [tools/media.ts](../src/lib/mcp/tools/media.ts). Both are two-step, through `agent_change()` and `runChange()`.
- **Migration** [20261230000001_agent_photos.sql](../supabase/migrations/20261230000001_agent_photos.sql), on prod since 2026-12-29: the reservations table, the `photo-staging` bucket, the storage exception, and the rules `reserve_photos()` and `attach_photos()`.
- **The converter**: [reencode.ts](../src/lib/media/reencode.ts) (type from the file's own bytes, size limits, the JPEGs) and [heic.ts](../src/lib/media/heic.ts) (reading HEIC). Slice 3 reuses both.
- A tool's answer can carry pictures ([registry.ts](../src/lib/mcp/registry.ts)).

**The storage exception**
- `agent_photo_object()` decides, from the person, the agent, the reservation and the exact path. The "agent tokens change nothing" policy is untouched, so nothing is ever replaced or moved.
- **It also checks what Storage says it's doing.** A staged file can be added only by making an upload link, and a copy only by an ordinary upload. Neither can be asked for with `x-upsert`, because a link made that way could replace the file later.
- Storage passes both facts to the database as settings (`storage.operation`, `request.headers`). If a Storage version doesn't, agents can't add photos and nothing else changes.
- `attach_photos()` holds the copies' rows until it commits, so a delete under way waits and then finds them in use.
- **What enforces what:** Storage and the database enforce who, which paths, sizes and types. Converting, resizing and removing metadata are the site's server, as they're the browser's for a photo added on the site.

**Decisions made during build**
- **`libheif-js` directly, not `heic-decode`.** `heic-decode` gives a file's first picture, not its main one, and drops the color profile. The site calls the same unmodified library itself.
- **Each HEIC is read in its own worker thread**, one at a time per server instance, for at most 25 seconds. The server keeps answering, the memory comes back, and a file that crashes the decoder takes nothing else with it.
- **A file the site can't use is deleted from staging** and refused with the reason, so the same reservation can take another.
- The first photo named is the newest, so it's the one that becomes the cover.
- `photos.source = 'agent'` can be set only by the database function.
- The "admin storage tally" this PRD mentions isn't in the code, so there was nothing to change there.

**Pre-flight**
1. **Storage exception: passes** on a real Storage server run locally from its public source (`4b969ca`). A link works once, for its own path. Its lifetime is a server setting: Supabase documents two hours. The hosted version hasn't been checked.
2. **HEIC: passes on Vercel**, on a temporary test page (its own branch, never merged). A made-up 48-megapixel HEIC converted in 1.8 s with a peak of 769 MB, and one over 50 megapixels was refused. A real 12-megapixel iPhone photo converted in 0.4 s, right way up, but the phone had sent it as JPEG. Locally it also passes on public samples from iPhones and other cameras: tiled, HDR, Display P3, sideways, 48 megapixels (up to 4.6 s). **Not tried: an original HEIC from a family iPhone, a Live Photo included.**
3. **An agent sending a file to a link: passes on the live site**, from Muse and from Duet.
4. **Agent apps showing a returned picture: not reliably.** Tried on the live site: Muse showed only the caption, and Duet showed the picture only when asked. So the preview now gives a link too: see "A link to each picture" below. Confirming `attach_photos` works on the live site: done from Duet on 2026-12-29.

**Verification** (how to run each: [evals/agent-connector/README.md](../evals/agent-connector/README.md))
- `tsc`, `eslint` and `next build` pass.
- **Claude Security scan** of the branch's changes at `c759df9`, medium effort: no findings. Only this PRD's text changed after it.
- **Database suite** (`supabase/tests/prd47-s1.sql`): 104 checks, all pass. It includes more than 6,000 attempts on files, by person, path, stage and operation.
- **Storage run** (`storage.mjs`, real Storage server): 187 checks, all pass. It fails when the operation check, the `x-upsert` check or the agent match is taken out on purpose.
- **Upload run** (`media.mjs`, real Storage server): 112 checks, all pass.
- **Slice 43 s2c's suite** passes (193), with the storage exception listed. What each person's browser can do is the same before and after; the only new lines are attempts on the new bucket's own row, all refused.
- Earlier runs: parity (241), bookings (223), edits (200), admin (203), writes (81), open forms (14), end-to-end. The other suites in `supabase/tests` print the same results with and without the migration.

**Rollout:** apply the migration, **then** deploy. `main`'s build was run on the new schema and its runs passed (241, 223, 200, 203 and 81). The new app needs the migration first, or both tools answer that it didn't work.

**A link to each picture** (follow-up, PR #91, built, reviewed and merged 2026-12-29)
- The `attach_photos` preview returns a `picture_link` beside each photo's caption, as well as the pictures. The answer and the tool's description tell the agent to show each picture, or give its link, before asking the person to confirm.
- **It opens the site's own 400px copy**, with no metadata, never the uploaded file. The preview saves that copy early, at the photo's reserved thumbnail path. The storage exception already allows it, so there's no migration.
- A link works for 10 minutes, like the confirmation, and isn't logged or stored. Anyone who has it can see that photo until then, and the answer says so.
- Confirming still deletes any copy that's there and makes new ones. The same file always gives the same copy, so previews and confirms at the same moment don't clash.
- **A preview that's never confirmed leaves its small copy in `photos`** until that agent's next `request_photo_upload` after it expires, which already cleared it. No page shows it. Storage lets a member's own session read it, like any file in `photos`, but not a guest's.
- Checked in the upload run on the real Storage server, now 152 checks.

**Open follow-ups**
- Only the agent that reserved a photo can clear its leftovers. If it's disconnected first, its files stay in `photo-staging`, private and at most 30 a day per person. Slice 3's staging rule for a person's own files could clear them.
- Five detailed photos of 48 megapixels in one call haven't been timed on Vercel. From the timings above they should take about half of the function's 60 seconds.

### Slice 2 (PR #90, built 2026-12-29): videos through an agent, by YouTube link

**What shipped**
- **`add_property_video`**, for members and admins, at the end of [tools/media.ts](../src/lib/mcp/tools/media.ts). With only a property it returns the steps for uploading to YouTube. With a link and a title it checks the video, previews it and, once confirmed, adds it at the end of the property's How-To Videos.
- **Migration** [20261231000001_agent_videos.sql](../supabase/migrations/20261231000001_agent_videos.sql), **not yet on prod**. It adds functions only: no table, column or policy changes.
- **One set of rules.** `add_property_video()` in the database decides who may, the title and description limits, duplicates, order and history. The page's Paste a Link form reaches it through `save_change()`, an agent through `agent_change()`.
- **The check with YouTube**: [oembed.ts](../src/lib/youtube/oembed.ts).
- Uploading to the family channel through the site is unchanged.

**The check with YouTube**
- The server asks one fixed address, `www.youtube.com/oembed`, and the only thing that varies is the 11-character id `parseYouTubeId()` returned. It follows no redirect, waits 5 seconds at most, reads 32 KB at most, and sends nothing about the person or the site.
- Refused (400, 401, 403 or 404): the agent is told the video may be private, deleted, not embeddable or still processing, and what to do. Anything else that isn't a proper answer: "YouTube didn't answer", and nothing changes.
- **It runs before the preview, not again at the confirmation.** The confirmation is for exactly that video, and a repeated call gets its answer even if YouTube is down.
- **What enforces what:** the check is the server's, because the database can't ask YouTube. The database enforces everything else. The page's form doesn't make the check, as before.
- The thumbnail link is built from the id, not taken from YouTube's answer.

**Decisions made during build**
- **A call with no link is logged as a preview**, by the database like every call to a tool that can change something. It gives nothing to confirm.
- **The limit of 10 a day is counted from the agent log**, which nobody can edit, so removing a video from the page doesn't give the place back. It covers all of a person's agents. The site's form has no limit, as before.
- The title and description come back as `{written_by, text}`, and so do YouTube's title and channel name. The connector's instructions to agents now say text can come from people outside the family.

**Pre-flight**
- **5. What oEmbed answers from Vercel: waiting for Dan's test videos.** A temporary test page is up on a preview (its own branch, never merged).
- **6. Dad's agent uploading with its own YouTube connection: to try with Dan.** It doesn't block the slice.

**Verification** (how to run each: [evals/agent-connector/README.md](../evals/agent-connector/README.md))
- `tsc`, `eslint` and `next build` pass.
- **Database suite** (`supabase/tests/prd47-s2.sql`): 106 checks, all pass.
- **Videos run** (`videos.mjs`): 94 checks, all pass. The form and the tool leave the same row and history for a member, a property admin and a site admin. It fails when the redirect rule, the size limit, the time limit or the lock behind the daily limit is taken out on purpose.
- **Slice 43 s2c's suite** passes (198), with the new change on its lists. What each person's browser can do, 1,793 lines of attempts, is identical before and after the migration.
- **Earlier runs**: parity (241), bookings (223), edits (200), admin (244), writes (85), open forms (14), end-to-end, and slice 1's storage (187) and media (152) against a real Storage server. The other suites in `supabase/tests` give the same results with and without the migration.
- **Claude Security scan** of the branch's changes (medium effort): no findings.
- The Paste a Link form was walked in a browser at phone size: a duplicate refused, a new one added.

**Rollout:** apply the migration, **then** deploy. `main`'s build was run on the new schema and its runs passed (241, 223, 200, 244, 81, 187 and 152). The new app needs the migration first, or Paste a Link can't save and the tool answers that it didn't work.

**Open follow-ups**
- After the deploy: one unlisted clip end to end, uploaded by an agent or a person, added by link, playing on the property page.

### Slice 3 (PR #92, built 2026-12-29): HEIC on the site's own uploads

**What shipped**
- **A HEIC added on the site is stored as a JPEG with a thumbnail.** JPEG, PNG, WebP and GIF uploads work as before.
- **Migration** [20270103000001_photo_staging.sql](../supabase/migrations/20270103000001_photo_staging.sql), **not yet on prod**. It adds one function and three storage policies, and changes nothing that exists.
- **One browser helper for every upload**: [photo-upload.ts](../src/lib/photo-upload.ts), used by [photo-upload.tsx](../src/components/photo-upload.tsx) and the album's [zip-upload.tsx](../src/app/(app)/family/archive/[albumId]/zip-upload.tsx).
- **The conversion**: [api/photos/convert](../src/app/api/photos/convert/route.ts), with slice 1's converter.

**Where a photo can be added**

| Place | HEIC now |
|---|---|
| A property's gallery (Add Photos) | converted |
| A person's profile (Add Photos) | converted |
| An album (Add Scans) | converted |
| An album's zip import | converted |
| Google Photos import | unchanged: it already arrives as JPEG |
| Smart Intake | unchanged: it reads documents, and refuses HEIC with a plain message |
| Trust vault, My Finances | unchanged: their own rules for originals |

**How it works**
1. The browser makes the copies itself when it can, as before. If it can't read the file and the file is a HEIC, by its type or its first bytes, the original goes straight to `photo-staging`, at `<person>/site/<random id>`. It never passes through a Vercel request body.
2. The browser gives the route that path. The route, signed in as the person, downloads the file, makes the 2048px JPEG and the 400px thumbnail with no metadata, saves both to `photos` and records the photo like any other upload.
3. The staged file is deleted, whether that worked or not.

**The staging rule**
- `is_own_staged_photo()` allows a signed-in member or admin to add, read and delete files in their own `site/` folder, and nothing else. Guests, deactivated people, other members, administrators and agents get nothing from it. No file can be replaced or moved.
- The `site/` folder keeps these apart from agents' files, which stay under slice 1's exception.
- The bucket's own limits still apply: 25 MB and the accepted types.
- **What enforces what:** Storage and the database enforce who, where, size and type. Converting and removing metadata are the site's server.

**Decisions made during build**
- **A route, not a server action.** An action runs inside whichever page called it, so the time limit and the decoder's files would have to be set for every such page. The route accepts only JSON from a signed-in session.
- **Leftovers are cleared by the person's own next upload**, once they're an hour old. Nothing on the site can run a scheduled cleanup with permission to delete files. Someone who never uploads again leaves theirs in place, private.
- **A photo that can't be read is named, with the reason, even when others in the batch worked.** Before, a batch that partly worked didn't list the ones that failed.
- **On Windows the file chooser also lists .heic and .heif.** Elsewhere it's unchanged, so iPhones go on sending a JPEG themselves when they choose to.
- The content security policy is unchanged.

**Verification** (how to run each: [evals/agent-connector/README.md](../evals/agent-connector/README.md))
- `tsc`, `eslint` and `next build` pass. The decoder is in the route's traced files.
- **Database suite** (`supabase/tests/prd47-s3.sql`): 19 checks, all pass, from 1,134 attempts by each of six kinds of person. It fails when the agent check, the guest check, the end of the path match or the folder's owner is taken out on purpose.
- **Storage run** (`site-storage.mjs`, real Storage server): 55 checks, all pass, for a member, a guest, an administrator, a deactivated person, another member and an agent.
- **Upload run** (`site-photos.mjs`, Chromium and the real Storage server): 71 checks, all pass. Every upload place, a damaged HEIC, one over 50 megapixels, a failure half way, leftovers, and metadata.
- **JPEG, PNG, WebP and GIF are stored exactly as `main` stores them**: the same bytes from both builds.
- **Nothing else changed**: what each person's browser can do, 1,802 lines of attempts, is identical before and after the migration, and slice 43 s2c's suite passes (198).
- **Earlier runs**: parity (241), bookings (223), edits (200), admin (244), videos (94), writes (85), open forms (14), end-to-end (22), and slice 1's storage (187) and media (152). The other suites in `supabase/tests` give the same results with and without the migration.
- **Claude Security scan** of the branch's changes, medium effort, at `66c00a3`: no findings. Only the PRD's text changed after it.

**Rollout:** apply the migration, **then** deploy. `main`'s build was run on the new schema and its runs passed (241, 223, 200, 244, 94, 85, 187 and 152). If the new app arrives first, only adding a HEIC fails, with a message to try again.

**Open follow-ups**
- **Count the HEIC photos already on prod**, then Dan decides whether to convert them.
- **After the deploy: add an original HEIC from a family iPhone**, a Live Photo included. This route hasn't run on Vercel; slice 1's converter has. Safari and Firefox weren't tried, but what's stored is an ordinary JPEG.
- Agents' leftovers (slice 1's follow-up) are still cleared only by the same agent. This slice's rule stays limited to a person's own site uploads.
