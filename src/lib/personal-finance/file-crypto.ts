// File encryption for My Finances (PRD 42), in the browser with WebCrypto.
//
// The file is cut into 1 MiB chunks and each is sealed with AES-256-GCM under
// the document's own data key. Layout:
//
//   header  "MFV1" | nonce prefix (7 random bytes)
//   chunk*  ciphertext (up to 1 MiB) | tag (16 bytes)
//
// Each chunk's 12-byte nonce is prefix | chunk number (4 bytes) | last flag
// (1 byte), and the document id is authenticated with every chunk. So chunks
// can't be reordered, dropped, or moved to another document, and a file cut
// short fails to open instead of opening as if it were whole.

const MAGIC = new Uint8Array([0x4d, 0x46, 0x56, 0x31]); // "MFV1"
const PREFIX_BYTES = 7;
const HEADER_BYTES = MAGIC.length + PREFIX_BYTES;
const CHUNK_BYTES = 1024 * 1024;
const TAG_BYTES = 16;

/** Exact size of the encrypted file, so the server can check it all arrived. */
export function encryptedSize(plainBytes: number): number {
  return (
    HEADER_BYTES + plainBytes + Math.ceil(plainBytes / CHUNK_BYTES) * TAG_BYTES
  );
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function importKey(dekBase64: string, usage: "encrypt" | "decrypt") {
  return crypto.subtle.importKey(
    "raw",
    decodeBase64(dekBase64),
    "AES-GCM",
    false,
    [usage],
  );
}

function chunkParams(
  prefix: Uint8Array,
  index: number,
  last: boolean,
  documentId: string,
) {
  const iv = new Uint8Array(12);
  iv.set(prefix, 0);
  new DataView(iv.buffer).setUint32(PREFIX_BYTES, index);
  iv[11] = last ? 1 : 0;
  return {
    name: "AES-GCM",
    iv,
    additionalData: new TextEncoder().encode(`mfv1:file:${documentId}`),
  };
}

export async function encryptFile(
  file: Blob,
  dekBase64: string,
  documentId: string,
): Promise<Blob> {
  if (file.size === 0) throw new Error("empty file");
  const key = await importKey(dekBase64, "encrypt");
  const prefix = crypto.getRandomValues(new Uint8Array(PREFIX_BYTES));
  const parts: BlobPart[] = [MAGIC, prefix];
  const chunks = Math.ceil(file.size / CHUNK_BYTES);
  for (let i = 0; i < chunks; i++) {
    const plain = await file
      .slice(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES)
      .arrayBuffer();
    parts.push(
      await crypto.subtle.encrypt(
        chunkParams(prefix, i, i === chunks - 1, documentId),
        key,
        plain,
      ),
    );
  }
  return new Blob(parts, { type: "application/octet-stream" });
}

/** Throws if the file was altered, cut short, or belongs to another document. */
export async function decryptFile(
  encrypted: ArrayBuffer,
  dekBase64: string,
  documentId: string,
  mime: string,
): Promise<Blob> {
  const bytes = new Uint8Array(encrypted);
  if (
    bytes.length <= HEADER_BYTES + TAG_BYTES ||
    MAGIC.some((b, i) => bytes[i] !== b)
  ) {
    throw new Error("not an encrypted vault file");
  }
  const key = await importKey(dekBase64, "decrypt");
  const prefix = bytes.slice(MAGIC.length, HEADER_BYTES);
  const parts: BlobPart[] = [];
  const step = CHUNK_BYTES + TAG_BYTES;
  const chunks = Math.ceil((bytes.length - HEADER_BYTES) / step);
  for (let i = 0; i < chunks; i++) {
    const start = HEADER_BYTES + i * step;
    parts.push(
      await crypto.subtle.decrypt(
        chunkParams(prefix, i, i === chunks - 1, documentId),
        key,
        bytes.subarray(start, start + step),
      ),
    );
  }
  return new Blob(parts, { type: mime });
}
