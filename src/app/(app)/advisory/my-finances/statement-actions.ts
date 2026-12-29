"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";

import { FINANCE_PATH } from "@/lib/personal-finance/shared";
import {
  loadItemHistory,
  loadOwnItem,
  saveItem,
  unlockItem,
} from "@/lib/personal-finance/items";
import {
  checkDraft,
  isStatementSection,
  type BalanceDetails,
  type Draft,
  type FlowDetails,
  type StatementSection,
} from "@/lib/personal-finance/statements";
import { REFUSAL_MESSAGES, openVault, type Vault } from "@/lib/personal-finance/vault";

// Logging rule for this file: ids and error codes only. Never a name, a
// figure, a note, or a request payload.

type Failure = { ok: false; message: string };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const GONE = "That line couldn't be found. Please reload the page.";

async function requireOwnVault(): Promise<{ ok: true; vault: Vault } | Failure> {
  const opened = await openVault();
  if (!opened.ok) return { ok: false, message: REFUSAL_MESSAGES[opened.reason] };
  if (opened.vault.isGuest) {
    return { ok: false, message: "Guests can view shared finances, but not change them." };
  }
  return opened;
}

/** Add a line, or save a change to the version the person was looking at. */
export async function saveStatementLine(
  section: StatementSection,
  existing: { id: string; version: number } | null,
  draft: Draft,
): Promise<{ ok: true } | Failure> {
  const gate = await requireOwnVault();
  if (!gate.ok) return gate;
  const { vault } = gate;
  if (!isStatementSection(section)) return { ok: false, message: GONE };
  const checked = checkDraft(section, draft);
  if (!checked.ok) return checked;

  if (existing) {
    if (!Number.isSafeInteger(existing.version) || existing.version < 1) {
      return { ok: false, message: GONE };
    }
    const id = String(existing.id);
    const row = UUID.test(id) ? await loadOwnItem(vault, id) : null;
    if (!row || row.section !== section) return { ok: false, message: GONE };
    const before = unlockItem(
      vault.ring,
      { id: row.id, ownerId: row.owner_id, section: row.section, version: row.version },
      row,
    );
    // Saving without a change adds nothing to the history or the log.
    if (row.version === existing.version && before && same(before, checked.details)) {
      return { ok: true };
    }
  }

  const code = await saveItem(
    vault,
    {
      id: existing?.id ?? randomUUID(),
      section,
      baseVersion: existing?.version ?? 0,
    },
    checked.details,
  );
  if (code === "PT409") {
    return {
      ok: false,
      message:
        "This line was changed in another window, so your change wasn't saved. Reload the page to see the latest.",
    };
  }
  if (code === "54000") {
    return { ok: false, message: "Your statements are full, at 500 lines. Remove one first." };
  }
  if (code) {
    console.error("[finance] could not save a line", code);
    return { ok: false, message: "We couldn't save that. Please try again." };
  }
  revalidatePath(FINANCE_PATH, "layout");
  return { ok: true };
}

function same(a: BalanceDetails | FlowDetails, b: BalanceDetails | FlowDetails): boolean {
  const ordered = (d: object) => JSON.stringify(Object.entries(d).sort());
  return ordered(a) === ordered(b);
}

/** Remove a line for good, with its history and every key to it. */
export async function removeStatementLine(id: string): Promise<{ ok: true } | Failure> {
  const gate = await requireOwnVault();
  if (!gate.ok) return gate;
  const { supabase, userId } = gate.vault;
  if (!UUID.test(String(id))) return { ok: false, message: GONE };
  const { error } = await supabase
    .from("personal_finance_items")
    .delete()
    .eq("id", id)
    .eq("owner_id", userId);
  if (error) {
    console.error("[finance] could not remove a line", error.code);
    return { ok: false, message: "We couldn't remove that line. Please try again." };
  }
  // Already gone is done.
  revalidatePath(FINANCE_PATH, "layout");
  return { ok: true };
}

export type LineVersion = {
  version: number;
  savedAt: string;
  /** Null when this version can't be unlocked. */
  details: BalanceDetails | FlowDetails | null;
};

/** What a line said each time it was saved, newest first. Owner only. */
export async function loadLineHistory(
  id: string,
): Promise<{ ok: true; versions: LineVersion[] } | Failure> {
  const gate = await requireOwnVault();
  if (!gate.ok) return gate;
  const row = UUID.test(String(id)) ? await loadOwnItem(gate.vault, id) : null;
  if (!row) return { ok: false, message: GONE };
  try {
    return { ok: true, versions: await loadItemHistory(gate.vault, row) };
  } catch {
    return { ok: false, message: "We couldn't load this line's history. Please try again." };
  }
}
