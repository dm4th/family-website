// Re-wrap every My Finances key under the current master key (PRD 42).
// Runbook: docs/finance-key-rotation.md. Read it first.
//
//   DATABASE_URL, FINANCE_KEK, FINANCE_KEK_VERSION,
//   FINANCE_KEK_OLD, FINANCE_KEK_OLD_VERSION
//
//   npx tsx scripts/rotate-finance-kek.ts            # dry run: checks, changes nothing
//   npx tsx scripts/rotate-finance-kek.ts --apply
//
// It never decrypts a file, a name or a figure: only the small wrapped keys change. It
// runs in one transaction and prints counts, never keys.

import postgres from "postgres";

import {
  isShareSealed,
  loadKekRing,
  sealShare,
  unwrapDek,
  unwrapItemDek,
  wrapDek,
  wrapItemDek,
} from "../src/lib/personal-finance/keys";

async function main() {
  const apply = process.argv.includes("--apply");
  const ring = loadKekRing();
  const url = process.env.DATABASE_URL;
  if (!url || !ring?.previous) {
    throw new Error(
      "Set DATABASE_URL, FINANCE_KEK, FINANCE_KEK_VERSION, FINANCE_KEK_OLD and FINANCE_KEK_OLD_VERSION.",
    );
  }
  const { current, previous } = ring;
  const sql = postgres(url, { max: 1, prepare: false });

  try {
    await sql.begin(async (tx) => {
      // Rows no key here can open. Members can write junk into their own
      // vault through the API, so these are reported, never fatal: otherwise
      // one bad row could block a rotation.
      const skipped: string[] = (
        await tx`
          select 'document ' || id as what from public.personal_finance_documents
           where kek_version not in (${current.version}, ${previous.version})
          union all
          select 'share ' || id from public.personal_finance_shares
           where kek_version not in (${current.version}, ${previous.version})
          union all
          select 'line ' || id from public.personal_finance_items
           where kek_version not in (${current.version}, ${previous.version})
          union all
          select 'line ' || item_id || ' version ' || version
            from public.personal_finance_item_versions
           where kek_version not in (${current.version}, ${previous.version})`
      ).map((r) => `${r.what} (unknown key version)`);

      const docs = await tx`
        select id, owner_id, section, wrapped_dek
          from public.personal_finance_documents
         where kek_version = ${previous.version} for update`;
      let docsDone = 0;
      for (const d of docs) {
        const identity = { id: d.id, ownerId: d.owner_id, section: d.section };
        let dek: Buffer;
        try {
          dek = unwrapDek(ring, d.wrapped_dek, previous.version, identity);
        } catch {
          skipped.push(`document ${d.id}`);
          continue;
        }
        docsDone++;
        const wrapped = wrapDek(current, dek, identity);
        if (!unwrapDek(ring, wrapped, current.version, identity).equals(dek)) {
          throw new Error(`document ${d.id} did not survive re-wrapping`);
        }
        if (apply) {
          await tx`update public.personal_finance_documents
                      set wrapped_dek = ${wrapped}, kek_version = ${current.version}
                    where id = ${d.id}`;
        }
      }

      // Statement lines, and the earlier versions kept as their history. Items
      // are locked first, as a save does, so the two can't deadlock.
      const lines = await tx`
        select id, version, owner_id, section, wrapped_dek, true as is_current
          from public.personal_finance_items
         where kek_version = ${previous.version} for update`;
      const earlier = await tx`
        select v.item_id as id, v.version, v.owner_id, i.section, v.wrapped_dek,
               false as is_current
          from public.personal_finance_item_versions v
          join public.personal_finance_items i on i.id = v.item_id
         where v.kek_version = ${previous.version} for update of v`;
      let linesDone = 0;
      for (const l of [...lines, ...earlier]) {
        const label = `line ${l.id}${l.is_current ? "" : ` version ${l.version}`}`;
        const identity = {
          id: l.id,
          ownerId: l.owner_id,
          section: l.section,
          version: l.version,
        };
        let dek: Buffer;
        try {
          dek = unwrapItemDek(ring, l.wrapped_dek, previous.version, identity);
        } catch {
          skipped.push(label);
          continue;
        }
        linesDone++;
        const wrapped = wrapItemDek(current, dek, identity);
        if (!unwrapItemDek(ring, wrapped, current.version, identity).equals(dek)) {
          throw new Error(`${label} did not survive re-wrapping`);
        }
        if (!apply) continue;
        if (l.is_current) {
          await tx`update public.personal_finance_items
                      set wrapped_dek = ${wrapped}, kek_version = ${current.version}
                    where id = ${l.id}`;
        } else {
          await tx`update public.personal_finance_item_versions
                      set wrapped_dek = ${wrapped}, kek_version = ${current.version}
                    where item_id = ${l.id} and version = ${l.version}`;
        }
      }

      const shares = await tx`
        select id, owner_id, grantee_id, section, seal
          from public.personal_finance_shares
         where kek_version = ${previous.version} for update`;
      let sharesDone = 0;
      for (const s of shares) {
        const identity = {
          ownerId: s.owner_id,
          granteeId: s.grantee_id,
          section: s.section,
        };
        // Never re-seal a row we didn't make: that would launder a forged one.
        if (!isShareSealed(ring, identity, s.seal, previous.version)) {
          skipped.push(`share ${s.id}`);
          continue;
        }
        sharesDone++;
        if (apply) {
          await tx`update public.personal_finance_shares
                      set seal = ${sealShare(current, identity)},
                          kek_version = ${current.version}
                    where id = ${s.id}`;
        }
      }

      if (
        docs.length + lines.length + earlier.length + shares.length > 0 &&
        docsDone + linesDone + sharesDone === 0
      ) {
        throw new Error(
          "Not one row opened with FINANCE_KEK_OLD. It is probably the wrong key. " +
            "If this has already been applied once, only rows it skipped are left, and there is nothing more to do.",
        );
      }
      console.log(
        `${apply ? "Re-wrapped" : "Dry run: would re-wrap"} ${docsDone} document key(s), ${linesDone} statement line key(s) and ${sharesDone} share(s), version ${previous.version} to ${current.version}.`,
      );
      if (skipped.length > 0) {
        console.log(
          `Skipped ${skipped.length} row(s) that can't be opened:\n  ${skipped.join("\n  ")}`,
        );
      }
    });
  } finally {
    await sql.end();
  }
}

main().catch((error: unknown) => {
  console.error(`Nothing was changed. ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
