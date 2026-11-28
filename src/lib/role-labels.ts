/**
 * Friendly names for `profiles.role` / `invitations.role` (PRD 31). The enum
 * stays the submitted value; members only ever see these labels.
 */
export const ROLE_LABELS = {
  member: "Family member",
  admin: "Admin",
  guest: "Guest (one home)",
} as const;

export function roleLabel(role: string): string {
  return ROLE_LABELS[role as keyof typeof ROLE_LABELS] ?? role;
}
