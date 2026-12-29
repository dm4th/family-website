// Key handling for My Finances (PRD 42). SERVER ONLY.
//
// The master key (KEK) lives only in Vercel's Production env. Each document
// has its own random data key (DEK), stored wrapped by the KEK. Nothing here
// logs a key, a name or any plaintext.
//
// Rotation: FINANCE_KEK / FINANCE_KEK_VERSION is the current key. During a
// rotation the previous one stays readable as FINANCE_KEK_OLD /
// FINANCE_KEK_OLD_VERSION until scripts/rotate-finance-kek.ts has re-wrapped
// every row. See docs/finance-key-rotation.md.

import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export type Kek = { version: number; key: Buffer };
export type KekRing = { current: Kek; previous: Kek | null };

/** 32 bytes, written as base64 (`openssl rand -base64 32`) or as 64 hex digits. */
export function parseKek(value: string | undefined): Buffer | null {
  const text = value?.trim();
  if (!text) return null;
  if (/^[0-9a-f]{64}$/i.test(text)) return Buffer.from(text, "hex");
  if (!/^[A-Za-z0-9+/_-]{43}=?$/.test(text)) return null;
  const key = Buffer.from(text, "base64");
  return key.length === 32 ? key : null;
}

function parseVersion(value: string | undefined, fallback: number): number | null {
  if (!value?.trim()) return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * The keys this deployment holds, or null when the vault can't run here.
 * Preview builds run branch code, so they never get to use a key even if one
 * is put in their environment by mistake.
 */
export function loadKekRing(
  env: Record<string, string | undefined> = process.env,
): KekRing | null {
  if (env.VERCEL_ENV && env.VERCEL_ENV !== "production") return null;
  const key = parseKek(env.FINANCE_KEK);
  const version = parseVersion(env.FINANCE_KEK_VERSION, 1);
  if (!key || !version) {
    if (env.FINANCE_KEK) {
      console.error("[finance] FINANCE_KEK or its version is not usable");
    }
    return null;
  }
  const oldKey = parseKek(env.FINANCE_KEK_OLD);
  const oldVersion = parseVersion(env.FINANCE_KEK_OLD_VERSION, version - 1);
  return {
    current: { version, key },
    previous:
      oldKey && oldVersion && oldVersion !== version
        ? { version: oldVersion, key: oldKey }
        : null,
  };
}

function kekFor(ring: KekRing, version: number): Buffer {
  if (ring.current.version === version) return ring.current.key;
  if (ring.previous?.version === version) return ring.previous.key;
  throw new Error(`no master key for version ${version}`);
}

// ── AES-256-GCM, as base64(iv | ciphertext | tag) ───────────────────────────

function seal(key: Buffer, plain: Buffer, aad: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  return Buffer.concat([
    iv,
    cipher.update(plain),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64");
}

function unseal(key: Buffer, sealed: string, aad: string): Buffer {
  const bytes = Buffer.from(sealed, "base64");
  if (bytes.length < 28) throw new Error("sealed value too short");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12), {
    authTagLength: 16,
  });
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([
    decipher.update(bytes.subarray(12, -16)),
    decipher.final(),
  ]);
}

// ── Document keys ───────────────────────────────────────────────────────────

/** The row a data key belongs to. The wrap is bound to all three. */
export type DocumentIdentity = { id: string; ownerId: string; section: string };

/**
 * Binding the wrap to its row is what stops a copied key from being opened
 * elsewhere: someone who kept a wrapped key from a share that has since ended
 * can't paste it into a document of their own and have the server unwrap it.
 */
function dekAad(doc: DocumentIdentity): string {
  return `mfv1:dek:${doc.id}:${doc.ownerId}:${doc.section}`;
}

export function newDek(): Buffer {
  return randomBytes(32);
}

export function wrapDek(kek: Kek, dek: Buffer, doc: DocumentIdentity): string {
  return seal(kek.key, dek, dekAad(doc));
}

export function unwrapDek(
  ring: KekRing,
  wrapped: string,
  kekVersion: number,
  doc: DocumentIdentity,
): Buffer {
  return unseal(kekFor(ring, kekVersion), wrapped, dekAad(doc));
}

export function encryptName(dek: Buffer, name: string, documentId: string): string {
  return seal(dek, Buffer.from(name, "utf8"), `mfv1:name:${documentId}`);
}

export function decryptName(dek: Buffer, sealed: string, documentId: string): string {
  return unseal(dek, sealed, `mfv1:name:${documentId}`).toString("utf8");
}

// ── Statement lines ─────────────────────────────────────────────────────────

/** One saved version of a statement line. The wrap is bound to all four. */
export type ItemIdentity = {
  id: string;
  ownerId: string;
  section: string;
  version: number;
};

function itemDekAad(item: ItemIdentity): string {
  return `mfv1:item-dek:${item.id}:${item.ownerId}:${item.section}:${item.version}`;
}

/** An item's data key never leaves the server, unlike a document's. */
export function wrapItemDek(kek: Kek, dek: Buffer, item: ItemIdentity): string {
  return seal(kek.key, dek, itemDekAad(item));
}

export function unwrapItemDek(
  ring: KekRing,
  wrapped: string,
  kekVersion: number,
  item: ItemIdentity,
): Buffer {
  return unseal(kekFor(ring, kekVersion), wrapped, itemDekAad(item));
}

const PAYLOAD_BLOCK = 512;

/**
 * Encrypt a line's JSON. It is padded with spaces, which JSON ignores, so the
 * stored length doesn't track how long a name or how large a figure is.
 */
export function encryptItemPayload(dek: Buffer, json: string, item: ItemIdentity): string {
  const plain = Buffer.from(json, "utf8");
  const padded = Buffer.alloc(
    Math.ceil(plain.length / PAYLOAD_BLOCK) * PAYLOAD_BLOCK,
    " ",
  );
  plain.copy(padded);
  return seal(dek, padded, `mfv1:item:${item.id}:${item.version}`);
}

export function decryptItemPayload(dek: Buffer, sealed: string, item: ItemIdentity): string {
  return unseal(dek, sealed, `mfv1:item:${item.id}:${item.version}`).toString("utf8");
}

// ── Seals: values only this server can make ─────────────────────────────────

function hmac(kek: Buffer, purpose: string, message: string): string {
  const key = Buffer.from(
    hkdfSync("sha256", kek, Buffer.alloc(0), `mfv1:${purpose}`, 32),
  );
  return createHmac("sha256", key).update(message).digest("base64url");
}

export type ShareIdentity = {
  ownerId: string;
  granteeId: string;
  /** Null means every section. */
  section: string | null;
};

function shareMessage(share: ShareIdentity): string {
  return `${share.ownerId}:${share.granteeId}:${share.section ?? "*"}`;
}

export function sealShare(kek: Kek, share: ShareIdentity): string {
  return hmac(kek.key, "share", shareMessage(share));
}

/** False for a share row this server didn't make, however it got there. */
export function isShareSealed(
  ring: KekRing,
  share: ShareIdentity,
  sealValue: string,
  kekVersion: number,
): boolean {
  let expected: Buffer;
  try {
    expected = Buffer.from(
      hmac(kekFor(ring, kekVersion), "share", shareMessage(share)),
    );
  } catch {
    return false;
  }
  const actual = Buffer.from(sealValue);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * What the database stores for a browser that has opened a vault. A rotation
 * changes it, so each browser is announced once more afterwards.
 */
export function deviceHash(kek: Kek, userId: string, cookie: string): string {
  return hmac(kek.key, "device", `${userId}:${cookie}`);
}
