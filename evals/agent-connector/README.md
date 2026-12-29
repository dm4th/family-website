# Agent connector checks (PRD 43)

Ten suites, all run locally. None touches prod, and none can send real email:
the site is given a dummy Resend key and a local address, where the emails are
caught and compared. Anything the site asks of an outside address goes to a
stand-in (`fake-youtube.mjs`).

## 1. Database negative suite

`supabase/tests/43-s1a-negative-suite.sql` exercises the slice 1a migration:
`agent_token_live()` (live session, right client, not disconnected, not
past `not_after`, active member, malformed claims fail closed), the
append-only `agent_tool_calls` audit (own row only, own client only, no
backdating, no update or delete, browser sessions can't write, other members
and admins read no detail), `agent_call_counts()` (admins only), the
access-token hook, and the grants (anon reaches nothing; only
`supabase_auth_admin` runs the hook). It runs in one transaction and rolls
back.

On a bare Postgres 16:

```bash
createdb t43
psql -d t43 -v ON_ERROR_STOP=1 \
  -f supabase/tests/43-s1a-harness.sql \
  -f supabase/migrations/20261213000001_agent_connector.sql \
  -f supabase/tests/43-s1a-negative-suite.sql
```

The trust no-agent-tokens migration has its own suite, on stub trust tables
with deliberately open base policies:

```bash
psql -d t43 -v ON_ERROR_STOP=1 \
  -f supabase/tests/43-s1a-harness.sql \
  -f supabase/tests/43-s1a-trust-harness.sql \
  -f supabase/migrations/20261213000001_agent_connector.sql \
  -f supabase/migrations/20261221000001_trust_no_agent_tokens.sql \
  -f supabase/tests/43-s1a-trust-suite.sql
```

The harness stubs `auth.uid()`, `auth.jwt()`, `auth.sessions`, `profiles`,
`is_active()` and `is_admin()`. Expect `ALL PASSED` (30 checks).

## 2. End-to-end through `/api/mcp`

A mock Supabase (JWKS plus the few RPC and REST endpoints the route calls)
and real ES256-signed tokens, driven over MCP JSON-RPC against `next start`:

```bash
node evals/agent-connector/mock-supabase.mjs &
NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321 \
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_dummy npx next build
NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321 \
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_dummy npx next start -p 3043 &
node evals/agent-connector/run.mjs
```

It checks the 401s (no token, browser token, token without the connector
audience, wrong issuer, expired, bad signature, anonymous, anon role,
disconnected session, garbage), the 503 when the role lookup fails, that a valid member's token sees exactly the twenty-seven member tools,
that `whoami` answers with structured data, that exactly one audit row is
written with hashed arguments, both metadata documents, and the consent
page's sign-in round trip. Expect `ALL PASSED` (22 checks).

The mock writes a new `keys.json` when it starts, so don't start it while
`parity.sh` is running from the same checkout. Delete the file afterwards:
`parity.sh` makes its own.

## 3. Parity: tools against the site's own pages (slice 1b)

A scratch database with every migration, a real PostgREST in front of it, and
the built site in front of that. Only Auth and file signing are faked
(`supabase-shim.mjs`). For a guest, a member, a property admin and a site
admin, `parity.mjs` opens each page as that person's browser and calls the
matching tool as their agent, then compares ids. It also covers bad, dead and
disconnected tokens, agent tokens used directly against the database, and the
audit log.

Needs a local Postgres 16 and a
[PostgREST](https://github.com/PostgREST/postgrest/releases) binary:

```bash
PGHOST=127.0.0.1 PGUSER=postgres POSTGREST=/path/to/postgrest \
  evals/agent-connector/parity.sh
```

Expect `ALL PASSED` (248 checks). A plain run goes on through the bookings,
edits, admin, videos, how-to, captions and writes suites below, in about four minutes with the build. `SKIP_BUILD=1` reuses the
last build. The people and places are made up: `supabase/tests/prd43-s1b-fixtures.sql`.

Slice 1b's database rules have their own suite:

```bash
supabase/tests/scratch-db.sh s1b
psql -d s1b -v ON_ERROR_STOP=1 -f supabase/tests/prd43-s1b.sql
```

`supabase/tests/prd43-s1c.sql` covers the stay a guest is on, the same way.

## 4. Bookings: changes through a tool and through the site (slice 2a)

`parity.sh` runs this straight after parity, on the same stack (`stack.mjs`
holds what they share). `bookings.mjs` makes the same change twice, once through
the site's own server action and once through the tool, and compares the rows
and emails each leaves. It also covers previews, confirmations (used, expired,
altered, borrowed, several at once), repeats, refusals, a lost log row, disconnected agents and
deactivated people.

Expect `ALL PASSED` (223 checks). The database half (111 checks):

```bash
supabase/tests/scratch-db.sh s2a
psql -d s2a -v ON_ERROR_STOP=1 -f supabase/tests/prd43-s2a.sql
```

## 5. Property edits, reminders and feedback (slice 2b)

`edits.mjs` runs after bookings in `parity.sh`, on the same stack, and expects
`ALL PASSED` (200 checks). `SUITES="edits"` runs it alone. The database half
(141 checks), and the comparison of the database's heading finder with the
site's Markdown parser on random documents:

```bash
supabase/tests/scratch-db.sh s2b
psql -d s2b -v ON_ERROR_STOP=1 -f supabase/tests/prd43-s2b.sql
node supabase/tests/prd43-s2b-headings.mjs s2b
```

`SUITES="open-forms"` drives the site's own forms in a browser while the same
property changes underneath (14 checks). It needs Playwright, installed globally
or in the project. The document reader is a stand-in with a fixed answer.

Each `supabase/tests` suite needs its own fresh database: the harness files
replace shared helpers when they load.

`scratch-db.sh` builds a database from the migrations for any suite in
`supabase/tests` written for a full schema.

## 6. Agents change things only through the connector (slice 2c)

The rule for every table, bucket and function, and the test that keeps it:

```bash
supabase/tests/scratch-db.sh s2c
psql -d s2c -v ON_ERROR_STOP=1 -f supabase/tests/prd43-s2c.sql
```

Expect 0 failed (211 checks). **Run it with every migration that adds a table,
a view, a bucket or a function.** It exits non-zero, and names the gap, when an
agent's token could change something outside its short list of exceptions. The
top of the file says what to add.

To show a migration leaves browser sessions alone, compare what each person's
browser can do, row by row, on a database from before it and one from after:

```bash
psql -d before -v browser_only=1 -f supabase/tests/prd43-s2c.sql > before.txt
psql -d after -v browser_only=1 -f supabase/tests/prd43-s2c.sql > after.txt
diff before.txt after.txt
```

`parity.sh` ends with `writes.mjs`: the same rule through the database's own API
and the built site, where an agent's token as a session cookie is signed out.
Expect `ALL PASSED` (85 checks).

## 7. Invitations, guest access and a property's status (slice 3)

`admin.mjs` runs after edits in `parity.sh`, on the same stack, and expects
`ALL PASSED` (244 checks). `SUITES="admin"` runs it alone. Supabase's sign-in
email lands in the same local outbox. The database half (192 checks):

```bash
supabase/tests/scratch-db.sh s3
psql -d s3 -v ON_ERROR_STOP=1 -f supabase/tests/prd43-s3.sql
```

## 8. Photos (PRD 47 slice 1)

The database half (104 checks) needs only Postgres:

```bash
supabase/tests/scratch-db.sh s47
psql -d s47 -v ON_ERROR_STOP=1 -f supabase/tests/prd47-s1.sql
```

The other two need a real Supabase Storage server, because the rule leans on how
it asks the database for permission. Get a checkout of
[supabase/storage](https://github.com/supabase/storage), and the Node version its
`package.json` asks for (26 when this was written):

```bash
git clone https://github.com/supabase/storage && (cd storage && npm ci)
PGHOST=127.0.0.1 PGUSER=postgres POSTGREST=/path/to/postgrest \
REAL_STORAGE=/path/to/storage STORAGE_NODE=/path/to/that/node \
SUITES="storage media" evals/agent-connector/parity.sh
```

- `storage.mjs` (187 checks): every way Storage has to add, replace, move, copy,
  read or delete a file, tried with an agent's token at each stage of a
  reservation.
- `media.mjs` (152 checks): `request_photo_upload`, a real upload, `attach_photos`,
  and what's left in the database and in storage, for each format.

The pictures are made up. The two HEIC files in `photos/` are flat colored
squares, with a made-up location to check that it's removed. Never add a real one.

`LOGS=<folder>` keeps each run's server logs apart.

## 9. How-to videos by link (PRD 47 slice 2)

`videos.mjs` runs after admin in `parity.sh`, on the same stack, and expects
`ALL PASSED` (94 checks). `SUITES="videos"` runs it alone. It compares the page's
Paste a Link form with `add_property_video`, and tries what YouTube might answer:
refusals, no answer, an answer that stops halfway, a redirect, one that's too
big. The stand-in chooses by the start of the made-up video id
(`supabase-shim.mjs`). It also checks that the site asks YouTube's one address
and nobody else. Never add a real video link. The database half (106 checks):

```bash
supabase/tests/scratch-db.sh s47v
psql -d s47v -v ON_ERROR_STOP=1 -f supabase/tests/prd47-s2.sql
```

## 10. The site's own HEIC uploads (PRD 47 slice 3)

The database half (19 checks) needs only Postgres:

```bash
supabase/tests/scratch-db.sh s47s
psql -d s47s -v ON_ERROR_STOP=1 -f supabase/tests/prd47-s3.sql
```

The other two need the real Storage server from section 8. Run them the same way,
with `SUITES="site-storage site-photos"`:

- `site-storage.mjs` (55 checks): what each kind of person, and an agent, can do
  with a staged photo through Storage itself.
- `site-photos.mjs` (71 checks): adds photos on the site in a browser, from every
  place that takes one, and looks at what's stored. It needs Playwright, like
  `open-forms`. `SHOTS=<folder>` saves screenshots. `PRINTS_ONLY=1` stops after
  JPEG, PNG, WebP and GIF, and prints a hash of each stored file, to compare one
  build with another.

`pictures.mjs` makes the made-up pictures both upload runs use.

## 11. A question in, the right steps out (PRD 41 slice 2)

`how-to.mjs` runs after videos in `parity.sh`, on the same stack, and expects
`ALL PASSED` (52 checks). `SUITES="how-to"` runs it alone. It pastes a transcript,
has steps suggested, approves them through the site, and asks an agent's question.
It also checks that a draft reaches no agent and no guest, that a long transcript
can be read to the end, and who can approve. A stand-in answers as Claude, with
whatever the suite sets. The database half (83 checks):

```bash
supabase/tests/scratch-db.sh s41
psql -d s41 -v ON_ERROR_STOP=1 -f supabase/tests/prd41-s2.sql
```

Whether Claude's real drafts are faithful is a separate eval, on made-up
transcripts. The first line needs no key; the second does, and is the gate for
changing the prompt or the model:

```bash
npx tsx evals/videos/steps-check.mts
npx tsx --env-file=.env.local evals/videos/steps-eval.mts
```

## 12. Transcripts from YouTube's captions (PRD 41 slice 2b)

`captions.mjs` runs after how-to in `parity.sh` and expects `ALL PASSED` (30
checks). It covers which videos the site asks about and how often, what it saves,
that a person's transcript stays, and every call made with the channel's token. A
stand-in answers as Google, so it doesn't show what the real one allows. The
database half (16 checks) is `supabase/tests/prd41-s2b.sql`, and
`npx tsx evals/videos/captions-check.mts` (20 checks) needs nothing running.
