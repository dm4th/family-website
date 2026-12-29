// Reading and saving statement lines (PRD 42, slice 2). SERVER ONLY.
//
// Logging rule, as in the vault's actions: ids and error codes only. Never a
// name, a figure, a note or a request payload.

import {
  decryptItemPayload,
  encryptItemPayload,
  newDek,
  unwrapItemDek,
  wrapItemDek,
  type ItemIdentity,
  type KekRing,
} from "./keys";
import {
  readBalance,
  readFlow,
  type BalanceDetails,
  type BalanceLine,
  type FlowDetails,
  type FlowLine,
  type StatementSection,
} from "./statements";
import { mayDecrypt, type ShareRow, type Vault } from "./vault";

const ITEM_COLUMNS =
  "id, owner_id, section, version, payload_ciphertext, wrapped_dek, kek_version, updated_at";

export type ItemRow = {
  id: string;
  owner_id: string;
  section: StatementSection;
  version: number;
  payload_ciphertext: string;
  wrapped_dek: string;
  kek_version: number;
  updated_at: string;
};

type Sealed = Pick<ItemRow, "payload_ciphertext" | "wrapped_dek" | "kek_version">;

/** Null when the row can't be unlocked, or doesn't hold a line for its section. */
export function unlockItem(
  ring: KekRing,
  item: ItemIdentity,
  row: Sealed,
): BalanceDetails | FlowDetails | null {
  try {
    const dek = unwrapItemDek(ring, row.wrapped_dek, row.kek_version, item);
    const value: unknown = JSON.parse(
      decryptItemPayload(dek, row.payload_ciphertext, item),
    );
    return item.section === "balance_sheet" ? readBalance(value) : readFlow(value);
  } catch {
    return null;
  }
}

export type Statements = {
  balance: BalanceLine[];
  income: FlowLine[];
  expenses: FlowLine[];
  /** Lines that can't be read, by section. Their totals are incomplete. */
  unreadable: Record<StatementSection, number>;
};

/**
 * One person's statements, from the sections asked for that the caller may
 * read. For someone else's, log the view first: see logStatementView().
 */
export async function loadStatements(
  vault: Vault,
  shares: ShareRow[],
  ownerId: string,
  sections: StatementSection[],
): Promise<Statements> {
  const out: Statements = {
    balance: [],
    income: [],
    expenses: [],
    unreadable: { balance_sheet: 0, income: 0, expenses: 0 },
  };
  const allowed = sections.filter((s) => mayDecrypt(vault, shares, ownerId, s));
  if (allowed.length === 0) return out;

  const { data, error } = await vault.supabase
    .from("personal_finance_items")
    .select(ITEM_COLUMNS)
    .eq("owner_id", ownerId)
    .in("section", allowed)
    .order("created_at")
    .order("id")
    .returns<ItemRow[]>();
  if (error) throw new Error("could not load finance statements");

  for (const row of data) {
    const details = unlockItem(vault.ring, identityOf(row), row);
    if (!details) {
      console.error(`[finance] line ${row.id} can't be unlocked`);
      out.unreadable[row.section]++;
      continue;
    }
    const line = { ...details, id: row.id, version: row.version, savedAt: row.updated_at };
    if (row.section === "balance_sheet") out.balance.push(line as BalanceLine);
    else out[row.section].push(line as FlowLine);
  }
  return out;
}

function identityOf(row: ItemRow): ItemIdentity {
  return { id: row.id, ownerId: row.owner_id, section: row.section, version: row.version };
}

/**
 * Record that the caller is opening someone else's statement. False when it
 * couldn't be recorded, and then the statement must not be shown.
 */
export async function logStatementView(
  vault: Vault,
  ownerId: string,
  sections: StatementSection[],
): Promise<boolean> {
  const { error } = await vault.supabase.from("personal_finance_events").insert(
    sections.map((section) => ({
      owner_id: ownerId,
      actor_id: vault.userId,
      event: "statement_viewed",
      section,
    })),
  );
  if (error) console.error("[finance] could not log a statement view", error.code);
  return !error;
}

/** One of the caller's own lines, as stored. */
export async function loadOwnItem(vault: Vault, id: string): Promise<ItemRow | null> {
  const { data } = await vault.supabase
    .from("personal_finance_items")
    .select(ITEM_COLUMNS)
    .eq("id", id)
    .eq("owner_id", vault.userId)
    .maybeSingle<ItemRow>();
  return data;
}

/** Every saved version of one of the caller's own lines, newest first. */
export async function loadItemHistory(vault: Vault, current: ItemRow) {
  const { data, error } = await vault.supabase
    .from("personal_finance_item_versions")
    .select("version, payload_ciphertext, wrapped_dek, kek_version, saved_at")
    .eq("item_id", current.id)
    .order("version", { ascending: false })
    .limit(100)
    .returns<(Sealed & { version: number; saved_at: string })[]>();
  if (error) throw new Error("could not load a line's history");
  return [{ ...current, saved_at: current.updated_at }, ...data].map((row) => ({
    version: row.version,
    savedAt: row.saved_at,
    details: unlockItem(
      vault.ring,
      { ...identityOf(current), version: row.version },
      row,
    ),
  }));
}

/**
 * Save a line under a fresh key. `baseVersion` is the version being changed,
 * or 0 for a new line. The database keeps the version it replaces and writes
 * the log. Returns the database's error code, or null.
 */
export async function saveItem(
  vault: Vault,
  item: { id: string; section: StatementSection; baseVersion: number },
  details: BalanceDetails | FlowDetails,
): Promise<string | null> {
  const identity: ItemIdentity = {
    id: item.id,
    ownerId: vault.userId,
    section: item.section,
    version: item.baseVersion + 1,
  };
  const dek = newDek();
  const { error } = await vault.supabase.rpc("save_personal_finance_item", {
    p_id: item.id,
    p_section: item.section,
    p_base_version: item.baseVersion,
    p_payload_ciphertext: encryptItemPayload(dek, JSON.stringify(details), identity),
    p_wrapped_dek: wrapItemDek(vault.ring.current, dek, identity),
    p_kek_version: vault.ring.current.version,
  });
  return error ? error.code || "unknown" : null;
}
