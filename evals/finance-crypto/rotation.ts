// Runs scripts/rotate-finance-kek.ts, as Dan would, against a scratch local
// database holding made-up rows sealed with throwaway keys (PRD 42).
//
//   supabase/tests/scratch-db.sh finance_rotation
//   DATABASE_URL=postgres://…@127.0.0.1:5432/finance_rotation \
//     npx tsx evals/finance-crypto/rotation.ts
//
// The script commits, so use a scratch database. Anything but a local server
// is refused, and so is a database that already has finance rows.

import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";

import postgres from "postgres";

import {
  decryptItemPayload,
  encryptItemPayload,
  encryptName,
  isShareSealed,
  newDek,
  sealShare,
  unwrapDek,
  unwrapItemDek,
  wrapDek,
  wrapItemDek,
  type Kek,
  type KekRing,
} from "../../src/lib/personal-finance/keys";

let failed = 0;
function check(label: string, ok: boolean) {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
}

const url = process.env.DATABASE_URL ?? "";
if (!["127.0.0.1", "localhost"].includes(URL.canParse(url) ? new URL(url).hostname : "")) {
  console.error("Set DATABASE_URL to a scratch database on this machine.");
  process.exit(1);
}

const oldKek: Kek = { version: 1, key: randomBytes(32) };
const newKek: Kek = { version: 2, key: randomBytes(32) };

function rotate(old: Buffer, ...args: string[]) {
  const run = spawnSync("npx", ["tsx", "scripts/rotate-finance-kek.ts", ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      FINANCE_KEK: newKek.key.toString("base64"),
      FINANCE_KEK_VERSION: "2",
      FINANCE_KEK_OLD: old.toString("base64"),
      FINANCE_KEK_OLD_VERSION: "1",
    },
  });
  return { ok: run.status === 0, output: run.stdout + run.stderr };
}

async function main() {
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  const tables = [
    "personal_finance_documents",
    "personal_finance_shares",
    "personal_finance_items",
    "personal_finance_item_versions",
  ];
  const everything = async () => {
    const rows = [];
    for (const t of tables) rows.push(await sql`select * from ${sql(t)} order by 1, 2`);
    return JSON.stringify(rows);
  };
  try {
    for (const t of tables) {
      if ((await sql`select 1 from ${sql(t)} limit 1`).length > 0) {
        throw new Error(`${t} already has rows. Use a fresh scratch database.`);
      }
    }

    // ── made-up rows, all under the old key
    const [owner, grantee] = [randomUUID(), randomUUID()];
    // Without the sign-up trigger, which only lets invited addresses in.
    await sql`set session_replication_role = replica`;
    for (const id of [owner, grantee]) {
      await sql`insert into auth.users (id, email) values (${id}, ${`${id}@test.local`})`;
      await sql`insert into profiles (id, email, full_name, role)
                values (${id}, ${`${id}@test.local`}, 'Test', 'member')`;
    }
    await sql`set session_replication_role = origin`;
    const doc = { id: randomUUID(), ownerId: owner, section: "income" };
    const docKey = newDek();
    await sql`insert into personal_finance_documents
      (id, owner_id, section, name_ciphertext, wrapped_dek, kek_version, storage_path, mime_type, size_bytes)
      values (${doc.id}, ${owner}, 'income', ${encryptName(docKey, "made-up.pdf", doc.id)},
              ${wrapDek(oldKek, docKey, doc)}, 1, ${randomUUID()}, 'application/pdf', 10)`;
    const share = { ownerId: owner, granteeId: grantee, section: "income" };
    await sql`insert into personal_finance_shares (owner_id, grantee_id, section, seal, kek_version)
      values (${owner}, ${grantee}, 'income', ${sealShare(oldKek, share)}, 1)`;

    const itemId = randomUUID();
    const identity = (version: number) => ({ id: itemId, ownerId: owner, section: "expenses", version });
    const row = (version: number) => {
      const dek = newDek();
      return {
        payload_ciphertext: encryptItemPayload(dek, `{"made up":${version}}`, identity(version)),
        wrapped_dek: wrapItemDek(oldKek, dek, identity(version)),
        kek_version: 1,
      };
    };
    await sql`insert into personal_finance_items ${sql({ id: itemId, owner_id: owner, section: "expenses", version: 3, ...row(3) })}`;
    for (const version of [1, 2]) {
      await sql`insert into personal_finance_item_versions
        ${sql({ item_id: itemId, version, owner_id: owner, saved_at: new Date(), ...row(version) })}`;
    }
    // Rows no key opens: one moved from another line, one from an unknown key.
    const [movedId, unknownId] = [randomUUID(), randomUUID()];
    await sql`insert into personal_finance_items ${sql({ id: movedId, owner_id: owner, section: "expenses", version: 3, ...row(3) })}`;
    await sql`insert into personal_finance_items ${sql({ id: unknownId, owner_id: owner, section: "expenses", version: 1, ...row(1), kek_version: 9 })}`;

    // ── the script
    const before = await everything();
    const wrong = rotate(randomBytes(32), "--apply");
    check("a wrong old key is refused", !wrong.ok && wrong.output.includes("Nothing was changed"));
    check("and changes nothing", (await everything()) === before);
    const dry = rotate(oldKek.key);
    check("a dry run counts every row it would re-wrap",
      dry.ok && dry.output.includes("would re-wrap 1 document key(s), 3 statement line key(s) and 1 share(s)"));
    check("and changes nothing", (await everything()) === before);

    const applied = rotate(oldKek.key, "--apply");
    check("applying succeeds", applied.ok);
    check("it lists the rows it couldn't open",
      applied.output.includes(`line ${movedId}\n`) &&
        applied.output.includes(`line ${unknownId} (unknown key version)`) &&
        applied.output.includes("Skipped 2 row(s)"));
    check("it prints no key", ![oldKek, newKek].some((k) => applied.output.includes(k.key.toString("base64"))));

    // ── afterwards, with the new key alone
    const ring: KekRing = { current: newKek, previous: null };
    const [d] = await sql`select * from personal_finance_documents`;
    check("a document's key opens", unwrapDek(ring, d!.wrapped_dek, d!.kek_version, doc).equals(docKey));
    const [s] = await sql`select * from personal_finance_shares`;
    check("a share's seal checks out", isShareSealed(ring, share, s!.seal, s!.kek_version));
    const opens = (r: Record<string, unknown>) =>
      decryptItemPayload(
        unwrapItemDek(ring, r.wrapped_dek as string, r.kek_version as number, identity(r.version as number)),
        r.payload_ciphertext as string,
        identity(r.version as number),
      ).trim() === `{"made up":${r.version}}`;
    const [current] = await sql`select * from personal_finance_items where id = ${itemId}`;
    check("a line opens", opens(current!));
    const earlier = await sql`select * from personal_finance_item_versions order by version`;
    check("its earlier versions open", earlier.length === 2 && earlier.every(opens));
    const left = await sql`select id from personal_finance_items where kek_version <> 2`;
    check("rows it couldn't open are untouched",
      left.map((r) => r.id).sort().join() === [movedId, unknownId].sort().join());
    check("rotating adds nothing to the log or the history",
      (await sql`select 1 from personal_finance_events where event like 'item%'`).length === 0 && earlier.length === 2);
    const after = await everything();
    const again = rotate(oldKek.key, "--apply");
    check("running it again changes nothing, and says why",
      again.output.includes("only rows it skipped are left") && (await everything()) === after);

    await sql`delete from auth.users where id in ${sql([owner, grantee])}`;
    await sql`delete from profiles where id in ${sql([owner, grantee])}`;
    check("an account's lines and history go with it", (await everything()) === "[[],[],[],[]]");
  } finally {
    await sql.end();
  }
  console.log(failed ? `\n${failed} FAILED` : "\nGATE: pass");
  process.exit(failed ? 1 : 0);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
