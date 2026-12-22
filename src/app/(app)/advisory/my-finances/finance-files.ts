// Browser side of the vault's file handling (PRD 42): encrypt and send,
// fetch and decrypt. Plaintext exists only in this tab.

import { createClient } from "@/lib/supabase/client";
import { decryptFile, encryptFile } from "@/lib/personal-finance/file-crypto";
import {
  FINANCE_BUCKET,
  FINANCE_CIPHERTEXT_MIME,
  MAX_FINANCE_BYTES,
  financeMimeFromName,
  financeOpenMode,
  type FinanceSection,
} from "@/lib/personal-finance/shared";
import {
  beginFinanceUpload,
  finishFinanceUpload,
  openFinanceDocument,
} from "./actions";

type Result = { ok: true } | { ok: false; message: string };

export async function uploadFinanceFile(
  file: File,
  section: FinanceSection,
  replacesId?: string,
): Promise<Result> {
  try {
    if (!financeMimeFromName(file.name)) {
      return {
        ok: false,
        message: "Only PDFs, photos, and Word, Excel or CSV files can be added.",
      };
    }
    if (file.size === 0) return { ok: false, message: "That file is empty." };
    if (file.size > MAX_FINANCE_BYTES) {
      return {
        ok: false,
        message: `Larger than ${Math.round(MAX_FINANCE_BYTES / 1024 / 1024)}MB.`,
      };
    }

    const begun = await beginFinanceUpload({
      section,
      name: file.name,
      sizeBytes: file.size,
      replacesId,
    });
    if (!begun.ok) return begun;

    const encrypted = await encryptFile(file, begun.dek, begun.documentId);
    const { error } = await createClient()
      .storage.from(FINANCE_BUCKET)
      .upload(begun.storagePath, encrypted, {
        contentType: FINANCE_CIPHERTEXT_MIME,
        upsert: false,
      });
    if (error) {
      return { ok: false, message: "The upload was interrupted. Please try it again." };
    }
    return await finishFinanceUpload(begun.documentId);
  } catch {
    return {
      ok: false,
      message: "Something went wrong with this file. Please try it again.",
    };
  }
}

/**
 * Fetch, decrypt and show one document. PDFs and photos open in `tab`, which
 * the caller opens inside the click (popup blockers stop a later one).
 * Everything else, or a blocked tab, downloads.
 */
export async function openFinanceFile(
  documentId: string,
  tab: Window | null,
): Promise<Result> {
  try {
    const opened = await openFinanceDocument(documentId);
    if (!opened.ok) {
      tab?.close();
      return opened;
    }
    const response = await fetch(opened.url, { cache: "no-store" });
    if (!response.ok) throw new Error("fetch failed");

    const inTab = financeOpenMode(opened.mime) === "tab";
    const blob = await decryptFile(
      await response.arrayBuffer(),
      opened.dek,
      documentId,
      // A type that isn't shown in a tab never becomes a live one here.
      inTab ? opened.mime : FINANCE_CIPHERTEXT_MIME,
    );
    const url = URL.createObjectURL(blob);
    if (inTab && tab && !tab.closed) {
      tab.location.href = url;
    } else {
      tab?.close();
      const link = document.createElement("a");
      link.href = url;
      link.download = opened.name;
      link.click();
    }
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return { ok: true };
  } catch {
    tab?.close();
    return { ok: false, message: "We couldn't open that document. Please try again." };
  }
}
