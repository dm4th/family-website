// Browser-safe My Finances constants and helpers (PRD 42). No server imports:
// the upload surface runs in the browser.

export const FINANCE_BUCKET = "personal";
export const FINANCE_PATH = "/advisory/my-finances";

/** Encrypted files are opaque to Storage, and the bucket accepts nothing else. */
export const FINANCE_CIPHERTEXT_MIME = "application/octet-stream";

/**
 * Ceiling per file, before encryption. Encryption adds a little, and the
 * bucket (like the project) stops at 50MB, so this leaves room.
 */
export const MAX_FINANCE_BYTES = 45 * 1024 * 1024;

export type FinanceSection =
  | "estate_plan"
  | "income"
  | "expenses"
  | "balance_sheet"
  | "other";

export const FINANCE_SECTIONS: {
  key: FinanceSection;
  label: string;
  description: string;
}[] = [
  {
    key: "estate_plan",
    label: "Estate Plan",
    description: "Wills, trusts, powers of attorney and letters of wishes.",
  },
  {
    key: "income",
    label: "Income",
    description: "Income statements, pay, pensions and distributions.",
  },
  {
    key: "expenses",
    label: "Expenses",
    description: "Household budgets, bills and yearly summaries.",
  },
  {
    key: "balance_sheet",
    label: "Balance Sheet",
    description: "What you own and what you owe.",
  },
  {
    key: "other",
    label: "Other",
    description: "Anything that doesn't fit above.",
  },
];

export function isFinanceSection(value: unknown): value is FinanceSection {
  return FINANCE_SECTIONS.some((s) => s.key === value);
}

/** "Estate Plan", or "Everything" for a share with no section. */
export function financeSectionLabel(section: string | null): string {
  if (section === null) return "Everything";
  return FINANCE_SECTIONS.find((s) => s.key === section)?.label ?? "Other";
}

/**
 * The file types the vault takes, by extension. The extension decides, not
 * the browser's guess: Windows reports a CSV as an Excel file or as nothing.
 *
 * `inline` types open in a browser tab. They must be types that can't run
 * script, because the decrypted file is shown from this site's own origin.
 * Never add HTML, SVG or XML to that list. Everything else downloads.
 */
const FILE_TYPES: Record<string, { mime: string; inline: boolean }> = {
  pdf: { mime: "application/pdf", inline: true },
  jpg: { mime: "image/jpeg", inline: true },
  jpeg: { mime: "image/jpeg", inline: true },
  png: { mime: "image/png", inline: true },
  webp: { mime: "image/webp", inline: true },
  heic: { mime: "image/heic", inline: false },
  heif: { mime: "image/heif", inline: false },
  csv: { mime: "text/csv", inline: false },
  xls: { mime: "application/vnd.ms-excel", inline: false },
  xlsx: {
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    inline: false,
  },
  doc: { mime: "application/msword", inline: false },
  docx: {
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    inline: false,
  },
};

export const FINANCE_ACCEPT = Object.keys(FILE_TYPES)
  .map((ext) => `.${ext}`)
  .join(",");

/** The type we record for a file name, or null when the vault doesn't take it. */
export function financeMimeFromName(name: string): string | null {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  return FILE_TYPES[name.slice(dot + 1).toLowerCase()]?.mime ?? null;
}

/**
 * How to hand a decrypted file to the person. An unknown stored type (a row
 * written by hand) is never shown in a tab: it downloads as plain bytes.
 */
export function financeOpenMode(mime: string): "tab" | "download" {
  const known = Object.values(FILE_TYPES).find((t) => t.mime === mime);
  return known?.inline ? "tab" : "download";
}

export function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  return `${Math.max(1, Math.round(bytes / 1024))}KB`;
}
