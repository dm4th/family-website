# 47 — Photos and Videos Through an Agent

**Phase**: 3 · **Depends on**: [43](43-agent-connector.md) slices 2a, 2b, 2c and 3. Slice 3 here also needs [41](41-how-to-videos.md) slice 1's rollout.
**Status**: 🟢 ready to build, signed off by Dan 2026-12-28. Asked for by Dad's agent. Slice 1 starts once 43 s3 is merged.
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
| **s2** | The site's own uploads convert HEIC too | s1, whose converter it reuses |
| **s3** | Videos through an agent | 41 s1's rollout recorded: its migration on prod, the channel connected, a test upload |

## Onboarding

Read these first:
1. [PRD 43](43-agent-connector.md): the principles, then slices 2a (two steps), 2b (one set of rules for pages and tools) and 2c (agents change things only through the connector).
2. [PRD 17](17-image-performance.md): the display copy and thumbnail. Code: `src/lib/image-resize.ts`, `src/lib/photo-utils.ts`.
3. [PRD 41](41-how-to-videos.md), for s3. Code: `src/lib/youtube/channel.ts` and the property's `videos/actions.ts`.
4. `src/lib/mcp/two-step.ts` and [evals/agent-connector/README.md](../evals/agent-connector/README.md).

## Decisions

| Decision | Answer |
|---|---|
| Who finishes a photo | ✅ **The agent** (Dan, 2026-12-28). Nobody has to click Add on the site |
| HEIC | ✅ **Converted to JPEG automatically** (Dan, 2026-12-28) |
| Photos per request | ✅ **Up to 5** (Dan, 2026-12-28), with one preview and one yes for each step |
| Daily photo limit | ✅ **30 per person** (Dan, 2026-12-28) |
| Where a photo goes | Recommended: **the property's gallery.** Photos inside a how-to section need a site feature first |
| Draft flag | Recommended: **no.** The preview is where the person checks |

## Tools

| Tool | What it does | On the site | Who |
|---|---|---|---|
| `request_photo_upload` (s1) | Reserves up to 5 photos for one property and returns an upload link for each | Photo upload | members and admins |
| `attach_photos` (s1) | Checks the uploaded files, makes the site's copies and adds them to the property's gallery | the same | whoever reserved them, through the same agent |
| `request_video_upload` (s3) | Opens a YouTube upload for one clip on the family channel and returns its one-time link | Add a How-To Video | members and admins |
| `attach_video` (s3) | Checks the clip is on the family channel and adds it to the property's How-To Videos | the same | whoever reserved it, through the same agent |

- Guests get none of them, as on the site.
- All four are two-step: a preview, then the same call with the confirmation.
- Captions, titles and file names come back as `{written_by, text}`.
- **No tool deletes, reorders or replaces anything.** That stays on the site.

---

## Slice 1: photos through an agent

### How it works

1. **Request.** `request_photo_upload` takes the property and, for each photo, a file name, type, size and optional caption. The preview lists them. The confirm writes one reservation per photo and returns `{upload_id, upload_url, expires_at}` for each.
2. **Upload.** The agent PUTs each file to its link. It lands in a private staging bucket, `photo-staging`.
3. **Preview.** `attach_photos` takes the upload ids. The server reads each file and checks its real type from its bytes, its size and its dimensions. The preview shows:
   - **a small copy of each picture**, so the person approves the photo and not a file name;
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

## Slice 2: HEIC on the site

Today a HEIC picked on the site is stored as it arrived, with no thumbnail, and most browsers can't show it. After this slice it's stored as a JPEG with a thumbnail, like any other photo.

- **Where:** every place that uses `prepareImageForUpload()` for photos: property and profile photos, albums and the album zip import. Google Photos imports already arrive as JPEG.
- **Recommended: convert on the server, with s1's converter.** The browser uploads the HEIC to `photo-staging`, and a server action makes the two copies and clears the staged file. The person's own session does the storage work, so this needs a staging rule for a person's own files, separate from the agent exception.
- **Why not in the browser:** the decoder needs WebAssembly, which the site's content security policy doesn't allow. Don't loosen the policy for this.
- If a conversion fails, say so and store nothing: "We couldn't read that photo. Try saving it as a JPEG first."
- The trust vault and My Finances keep their own rules for originals. This slice doesn't touch them.
- **Existing HEIC photos:** count them on prod first. If there are any, Dan decides whether to convert them.

---

## Slice 3: videos through an agent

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

**s3**

5. An upload to the YouTube link works from outside a browser.

## Likely file layout

```
supabase/migrations/<ts>_agent_photos.sql   # s1: reservations, bucket, storage exception, function
supabase/migrations/<ts>_photo_staging.sql  # s2: a person's own staged files
supabase/migrations/<ts>_agent_videos.sql   # s3
src/lib/media/reencode.ts                   # s1: any accepted type to display copy and thumbnail; s2 reuses it
src/lib/mcp/tools/media.ts                  # s1, s3: the four tools
src/lib/image-resize.ts                     # s2
src/lib/youtube/channel.ts                  # s3: reused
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
- A HEIC from each upload place shows in Chrome, Safari and Firefox, with a thumbnail. JPEG, PNG, WebP and GIF uploads behave as before.
- A damaged HEIC gives the message and leaves nothing behind.

**s3**
- One real clip end to end. A video from another channel, one already linked and one from before the request are refused.

**Rollout, each PR:** apply the migration, then deploy.

## Not in this PRD

Removing or reordering media through an agent, photos inside how-to sections, photos for people or albums through an agent, and image transforms on Supabase Pro.
