// Checks for My Finances' encryption (PRD 42). No network, no database.
//   npx tsx evals/finance-crypto/run.ts

import { randomBytes } from "node:crypto";

import {
  decryptFile,
  encryptFile,
  encryptedSize,
} from "../../src/lib/personal-finance/file-crypto";
import {
  decryptItemPayload,
  decryptName,
  deviceHash,
  encryptItemPayload,
  encryptName,
  isShareSealed,
  loadKekRing,
  newDek,
  parseKek,
  sealShare,
  unwrapDek,
  unwrapItemDek,
  wrapDek,
  wrapItemDek,
  type KekRing,
} from "../../src/lib/personal-finance/keys";
import {
  financeMimeFromName,
  financeOpenMode,
} from "../../src/lib/personal-finance/shared";

let failed = 0;
function check(label: string, ok: boolean) {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
}
function throws(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}
async function rejects(p: Promise<unknown>): Promise<boolean> {
  return p.then(
    () => false,
    () => true,
  );
}

async function main() {
  // ── files
  const MB = 1024 * 1024;
  const dek = newDek().toString("base64");
  for (const size of [1, 1000, MB - 1, MB, MB + 1, 3 * MB, 3 * MB + 17]) {
    const plain = randomBytes(size);
    const sealed = await encryptFile(new Blob([plain]), dek, "doc-1");
    const opened = await decryptFile(await sealed.arrayBuffer(), dek, "doc-1", "x/y");
    check(
      `file of ${size} bytes comes back the same, at the predicted size`,
      plain.equals(Buffer.from(await opened.arrayBuffer())) &&
        sealed.size === encryptedSize(size),
    );
  }

  const text = "NET WORTH 1234567 ".repeat(130_000);
  const sealed = Buffer.from(
    await (await encryptFile(new Blob([text]), dek, "doc-1")).arrayBuffer(),
  );
  const open = (b: Buffer, key = dek, id = "doc-1") =>
    decryptFile(new Uint8Array(b).buffer, key, id, "x/y");
  check("the encrypted file holds no plaintext", !sealed.includes("NET WORTH"));
  check("the wrong key is refused", await rejects(open(sealed, newDek().toString("base64"))));
  check("another document's id is refused", await rejects(open(sealed, dek, "doc-2")));
  const flipped = Buffer.from(sealed);
  flipped[500]! ^= 1;
  check("one changed bit is refused", await rejects(open(flipped)));
  const step = MB + 16;
  check("a file cut at a chunk boundary is refused", await rejects(open(sealed.subarray(0, 11 + step))));
  check("a file cut mid-chunk is refused", await rejects(open(sealed.subarray(0, -5))));
  check(
    "swapped chunks are refused",
    await rejects(
      open(
        Buffer.concat([
          sealed.subarray(0, 11),
          sealed.subarray(11 + step, 11 + 2 * step),
          sealed.subarray(11, 11 + step),
          sealed.subarray(11 + 2 * step),
        ]),
      ),
    ),
  );
  check("an unencrypted file is refused", await rejects(open(Buffer.from("%PDF-1.7 ".repeat(50)))));

  // ── keys
  const v1 = { version: 1, key: randomBytes(32) };
  const v2 = { version: 2, key: randomBytes(32) };
  const ring: KekRing = { current: v1, previous: null };
  const doc = { id: "d1", ownerId: "o1", section: "income" };
  const key = newDek();
  const wrapped = wrapDek(v1, key, doc);
  check("a wrapped key opens in its own row", unwrapDek(ring, wrapped, 1, doc).equals(key));
  check("not under another owner", throws(() => unwrapDek(ring, wrapped, 1, { ...doc, ownerId: "o2" })));
  check("not under another document", throws(() => unwrapDek(ring, wrapped, 1, { ...doc, id: "d2" })));
  check("not in another section", throws(() => unwrapDek(ring, wrapped, 1, { ...doc, section: "other" })));
  check("not with another master key", throws(() => unwrapDek({ current: { ...v2, version: 1 }, previous: null }, wrapped, 1, doc)));
  check("during a rotation the old version still opens", unwrapDek({ current: v2, previous: v1 }, wrapped, 1, doc).equals(key));
  check("after a rotation it doesn't", throws(() => unwrapDek({ current: v2, previous: null }, wrapped, 1, doc)));
  const name = "2025 Balance Sheet – Zoë's copy.xlsx";
  const sealedName = encryptName(key, name, "d1");
  check("a name round-trips and is not visible", decryptName(key, sealedName, "d1") === name && !Buffer.from(sealedName, "base64").includes("Balance"));
  check("a name won't open under another document", throws(() => decryptName(key, sealedName, "d2")));

  // ── statement lines
  const item = { id: "i1", ownerId: "o1", section: "income", version: 2 };
  const itemKey = newDek();
  const itemWrap = wrapItemDek(v1, itemKey, item);
  check("a line's key opens in its own row", unwrapItemDek(ring, itemWrap, 1, item).equals(itemKey));
  for (const [what, moved] of Object.entries({
    "under another owner": { ...item, ownerId: "o2" },
    "in another line": { ...item, id: "i2" },
    "in another section": { ...item, section: "expenses" },
    "as another version": { ...item, version: 1 },
  })) {
    check(`a line's key won't open ${what}`, throws(() => unwrapItemDek(ring, itemWrap, 1, moved)));
  }
  check("a line's key and a document's key can't stand in for each other",
    throws(() => unwrapItemDek(ring, wrapDek(v1, key, { ...item }), 1, item)) &&
      throws(() => unwrapDek(ring, itemWrap, 1, item)));
  const small = JSON.stringify({ name: "Boat", cents: "1" });
  const large = JSON.stringify({ name: "A much longer name for a line", cents: "99999999999999" });
  const sealedItem = encryptItemPayload(itemKey, small, item);
  check("a line round-trips", decryptItemPayload(itemKey, sealedItem, item).trim() === small);
  check("its text isn't visible", !Buffer.from(sealedItem, "base64").includes("Boat"));
  check("its length doesn't give the text away", sealedItem.length === encryptItemPayload(itemKey, large, item).length);
  check("the same line never encrypts to the same bytes", sealedItem !== encryptItemPayload(itemKey, small, item));
  check("a line won't open as another version or line",
    throws(() => decryptItemPayload(itemKey, sealedItem, { ...item, version: 3 })) &&
      throws(() => decryptItemPayload(itemKey, sealedItem, { ...item, id: "i2" })));

  // ── seals
  const share = { ownerId: "o1", granteeId: "g1", section: "income" as string | null };
  const seal = sealShare(v1, share);
  check("a share's own seal checks out", isShareSealed(ring, share, seal, 1));
  check("not for another person", !isShareSealed(ring, { ...share, granteeId: "g2" }, seal, 1));
  check("not widened to everything", !isShareSealed(ring, { ...share, section: null }, seal, 1));
  check("a made-up seal is refused", !isShareSealed(ring, share, "s".repeat(43), 1));
  check("an unknown key version is refused, not thrown", !isShareSealed(ring, share, seal, 9));
  check("a browser hash differs per person", deviceHash(v1, "u1", "c") !== deviceHash(v1, "u2", "c"));

  // ── the environment
  const b64 = randomBytes(32).toString("base64");
  check("base64 and hex keys are both read", parseKek(b64)?.length === 32 && parseKek("ab".repeat(32))?.length === 32);
  check("a trailing newline is tolerated", parseKek(`${b64}\n`)?.length === 32);
  check("short or passphrase-like keys are refused", !parseKek("hunter2") && !parseKek(randomBytes(16).toString("base64")) && !parseKek("x".repeat(60)));
  check("no key means no vault", loadKekRing({}) === null);
  check("a preview build never gets a key", loadKekRing({ VERCEL_ENV: "preview", FINANCE_KEK: b64 }) === null);
  check("production does", loadKekRing({ VERCEL_ENV: "production", FINANCE_KEK: b64 })?.current.version === 1);

  // ── file types
  check("script-capable types are not accepted", ["a.html", "a.svg", "a.xml", "a.js", "a"].every((n) => financeMimeFromName(n) === null));
  check("a hand-written type never opens in a tab", ["text/html", "image/svg+xml", "text/csv", ""].every((m) => financeOpenMode(m) === "download"));

  console.log(failed ? `\n${failed} FAILED` : "\nGATE: pass");
  process.exit(failed ? 1 : 0);
}
void main();
