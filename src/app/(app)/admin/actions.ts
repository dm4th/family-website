"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { sendEmail } from "@/lib/email/resend";
import {
  signInSecurityResetAdminNotice,
  signInSecurityResetEmail,
} from "@/lib/email/security-email";
import { sendInvitationEmail } from "@/lib/invitations";
import { saveChange } from "@/lib/property-changes";

type AdminCheckedClient = Awaited<ReturnType<typeof createClient>>;

type AdminContext = {
  supabase: AdminCheckedClient;
  userId: string;
};

async function requireAdmin(): Promise<AdminContext> {
  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();
  if (authError || !user) {
    throw new Error("Not signed in");
  }
  const { data: adminCheck } = await supabase.rpc("is_admin");
  if (adminCheck !== true) {
    throw new Error("Admin only");
  }
  return { supabase, userId: user.id };
}

// Any signed-in member (not a guest). Used by the invite actions, which PRD 24
// opens up from admin-only to all members. The database is the real authority
// (change_invitation(), and RLS on `invitations`); this is the app-layer mirror
// so a guest never even reaches the write.
async function requireMember(): Promise<AdminContext> {
  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();
  if (authError || !user) {
    throw new Error("Not signed in");
  }
  const { data: isGuest } = await supabase.rpc("is_guest");
  if (isGuest === true) {
    throw new Error("Members only");
  }
  return { supabase, userId: user.id };
}

function readText(formData: FormData, key: string): string | null {
  const v = formData.get(key);
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length ? t : null;
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}

function getOrigin(headerList: Awaited<ReturnType<typeof headers>>) {
  const env = process.env.NEXT_PUBLIC_SITE_URL;
  if (env) return env.replace(/\/$/, "");
  const host = headerList.get("x-forwarded-host") ?? headerList.get("host");
  const proto = headerList.get("x-forwarded-proto") ?? "https";
  if (!host) throw new Error("Cannot determine site origin");
  return `${proto}://${host}`;
}

// ============================================================================
// Members
// ============================================================================

export type MemberActionState =
  | { status: "idle" }
  | { status: "saved" }
  | {
      status: "error";
      message: string;
      /** The change needs "Confirm it's you" first (PRD 44). */
      needsStrong?: boolean;
    };

/**
 * Changes to who is an administrator need a strong session (PRD 44). The
 * database refuses them otherwise; this recognises that refusal.
 */
function isConfirmFirst(error: { code?: string; message: string }): boolean {
  return error.code === "42501" && error.message.startsWith("Confirm it");
}

export async function changeMemberRole(
  profileId: string,
  _prev: MemberActionState,
  formData: FormData,
): Promise<MemberActionState> {
  try {
    const { supabase } = await requireAdmin();
    const role = readText(formData, "role");
    if (!role || !["admin", "member", "guest"].includes(role)) {
      return { status: "error", message: "Invalid role" };
    }
    const { error } = await supabase
      .from("profiles")
      .update({ role })
      .eq("id", profileId);
    if (error) {
      if (isConfirmFirst(error)) {
        return {
          status: "error",
          message: "Confirm it's you first, then save the role again.",
          needsStrong: true,
        };
      }
      return { status: "error", message: error.message };
    }
    revalidatePath("/admin");
    revalidatePath("/family");
    revalidatePath(`/family/${profileId}`);
    return { status: "saved" };
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

export async function setMemberActivation(
  profileId: string,
  deactivate: boolean,
) {
  const { supabase } = await requireAdmin();

  // Deactivation is now DB-enforced (PRD 26): the is_active() restrictive RLS
  // policies deny a deactivated user every read/write the moment this stamp
  // lands. Two triggers follow it: the person's calendar link is replaced, so
  // the old one stays dead even if they are reactivated, and their pending
  // invitations are revoked. Reactivation just clears the stamp.
  const { error } = await supabase
    .from("profiles")
    .update({ deactivated_at: deactivate ? new Date().toISOString() : null })
    .eq("id", profileId);
  if (error) throw new Error(error.message);

  // Deactivation must fully lock a user out. is_guest() is activation-agnostic
  // by design (it can't widen access), so a deactivated guest would still see
  // their granted property until the grant is gone — revoke all their grants
  // here. (PRD 15: enforce deactivation separately and bluntly.)
  if (deactivate) {
    await supabase.from("property_guests").delete().eq("profile_id", profileId);

    // Kill any live session at the source so a still-valid access token can't
    // be refreshed. RLS already denies data to the current token; this deletes
    // the user's auth.sessions rows so the logout is permanent within one token
    // lifetime. Admin-guarded SECURITY DEFINER RPC (PRD 26) — best-effort: the
    // RLS gate + middleware redirect are the real guarantee, so a transient
    // failure here must not block the deactivation the admin already committed.
    const { error: revokeError } = await supabase.rpc("revoke_user_sessions", {
      p_user_id: profileId,
    });
    if (revokeError) {
      console.error("revoke_user_sessions failed", revokeError);
    }
  }

  revalidatePath("/admin");
  revalidatePath("/family");
}

/**
 * Lost-device reset (PRD 44): remove a member's passkeys, authenticator app
 * and recovery codes, and sign them out everywhere, so they can enroll again.
 * The admin-guarded SECURITY DEFINER RPC is the authority and writes the
 * `security_events` audit row. It only deletes: resetting someone gives the
 * admin no access to that person's account or to any vault.
 */
export async function resetStrongSignIn(profileId: string) {
  const { supabase, userId } = await requireAdmin();
  // The RPC is the gate (PRD 44): it refuses a reset of your own account and
  // a reset from a session that is not strong, whatever the roster showed.
  if (profileId === userId) {
    throw new Error(
      "You can't reset your own sign-in security. Use a recovery code, or ask another administrator.",
    );
  }
  const { data, error } = await supabase.rpc("admin_reset_strong_signin", {
    p_user_id: profileId,
  });
  if (error) {
    console.error("admin_reset_strong_signin failed", error);
    if (error.code === "42501") {
      throw new Error("Confirm it's you first, then try the reset again.");
    }
    throw new Error("The reset didn't go through. Please try again.");
  }

  // Always tell the member, and every other admin (PRD 44, decided on PR
  // #69): a reset nobody asked for must never pass silently, and a reset is
  // never seen by one inbox alone. The addresses come back from the RPC and
  // are the Auth sign-in addresses, not profiles.email, which the member can
  // edit. Best-effort like every other email, so a mail hiccup can't undo or
  // block the reset that already happened.
  const notify = (data ?? {}) as {
    member_email?: string | null;
    admin_emails?: string[] | null;
  };
  const { data: people } = await supabase
    .from("profiles")
    .select("id, full_name")
    .in("id", [profileId, userId]);
  const adminName =
    people?.find((p) => p.id === userId)?.full_name?.trim() ||
    "A family administrator";
  const memberName =
    people?.find((p) => p.id === profileId)?.full_name?.trim() ||
    "a family member";
  const origin = getOrigin(await headers());

  if (notify.member_email) {
    const email = signInSecurityResetEmail({
      adminName,
      securityUrl: `${origin}/account/security`,
    });
    const result = await sendEmail({ to: [notify.member_email], ...email });
    if (!result.ok && !result.skipped) {
      console.error("sign-in reset email failed", result.error);
    }
  }
  const otherAdmins = notify.admin_emails ?? [];
  if (otherAdmins.length > 0) {
    const notice = signInSecurityResetAdminNotice({
      adminName,
      memberName,
      adminUrl: `${origin}/admin`,
    });
    // One message each, so no administrator's address is shown to another.
    for (const to of otherAdmins) {
      const result = await sendEmail({ to: [to], ...notice });
      if (!result.ok && !result.skipped) {
        console.error("sign-in reset admin notice failed", result.error);
      }
    }
  }

  revalidatePath("/admin");
}

// ============================================================================
// Invitations
// ============================================================================

export type InvitationActionState =
  | { status: "idle" }
  | {
      status: "created";
      email: string;
      /** False when the invitation saved but the welcome email didn't go out. */
      emailed: boolean;
    }
  | { status: "sent"; email: string }
  | { status: "error"; message: string; needsStrong?: boolean };

export async function createInvitation(
  _prev: InvitationActionState,
  formData: FormData,
): Promise<InvitationActionState> {
  try {
    const { supabase, userId } = await requireMember();
    const email = readText(formData, "email")?.toLowerCase() ?? "";
    const role = readText(formData, "role");
    const isGuest = role === "guest";
    const grantPropertyId = isGuest
      ? readText(formData, "grant_property_id")
      : null;

    const origin = getOrigin(await headers());

    // Who may invite whom is change_invitation()'s to say. A guest invitation
    // carries the property, and optionally the stay, that handle_new_user()
    // grants on first sign-in (PRD 15). The kinship is a hint for the invitee's
    // tree step (PRD 39), kept only for members and admins.
    const saved = await saveChange(
      supabase,
      "invite_member",
      {
        email,
        role,
        property_id: grantPropertyId,
        booking_id: isGuest ? readText(formData, "booking_id") : null,
        relation: readText(formData, "relation_to_inviter"),
        relation_note: readText(formData, "relation_note"),
      },
      "Couldn't create the invitation. Please try again.",
    );
    if (!saved.ok) {
      return {
        status: "error",
        message: saved.message,
        ...(saved.needs_strong ? { needsStrong: true } : {}),
      };
    }

    // The invitation now actually invites (PRD 39). Best-effort, exactly like
    // the booking emails: a send failure must not undo a row that was written
    // successfully, or the inviter sees an error for an invite that exists.
    const emailed = await sendInvitationEmail({
      supabase,
      inviterId: userId,
      invitedEmail: email,
      isGuest,
      grantPropertyId,
      origin,
    });

    revalidatePath("/admin");
    revalidatePath("/invite");
    return { status: "created", email, emailed };
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

export async function revokeInvitation(invitationId: string) {
  // RLS restricts the UPDATE to the inviter or an admin.
  const { supabase } = await requireMember();
  const { error } = await supabase
    .from("invitations")
    .update({ status: "revoked" })
    .eq("id", invitationId);
  if (error) throw new Error(error.message);
  revalidatePath("/admin");
  revalidatePath("/invite");
}

/**
 * Trigger a magic-link email to the invitee. They don't strictly need this —
 * any sign-in (Google or magic link) will trigger the profile-creation flow
 * that adopts the invitation. But it's the smoothest UX when the family member
 * doesn't already have the family-portal URL in their head.
 */
export async function sendInviteMagicLink(invitationId: string) {
  // RLS on invitations SELECT restricts a member to their own invites.
  const { supabase } = await requireMember();
  const { data: invitation, error } = await supabase
    .from("invitations")
    .select("email, status")
    .eq("id", invitationId)
    .single();
  if (error || !invitation) throw new Error("Invitation not found");
  if (invitation.status !== "pending") {
    throw new Error(`Cannot send: invitation is ${invitation.status}`);
  }

  const headerList = await headers();
  const origin = getOrigin(headerList);

  const { error: otpErr } = await supabase.auth.signInWithOtp({
    email: invitation.email,
    options: {
      emailRedirectTo: `${origin}/auth/callback`,
      shouldCreateUser: true,
    },
  });
  if (otpErr) throw new Error(otpErr.message);

  revalidatePath("/admin");
  revalidatePath("/invite");
}

// ============================================================================
// Properties (admin-only ops)
// ============================================================================

export type PropertyAdminState =
  | { status: "idle" }
  | { status: "created"; slug: string }
  | { status: "error"; message: string };

export async function createProperty(
  _prev: PropertyAdminState,
  formData: FormData,
): Promise<PropertyAdminState> {
  try {
    const { supabase } = await requireAdmin();
    const name = readText(formData, "name");
    if (!name) return { status: "error", message: "Name is required." };
    const explicitSlug = readText(formData, "slug");
    const slug = explicitSlug ?? slugify(name);
    if (!/^[a-z0-9-]+$/.test(slug)) {
      return {
        status: "error",
        message:
          "Slug must use lowercase letters, numbers, and hyphens only.",
      };
    }
    const location = readText(formData, "location");

    const { error } = await supabase
      .from("properties")
      .insert({ slug, name, location });
    if (error) {
      if (/duplicate key/i.test(error.message)) {
        return {
          status: "error",
          message: `A property with slug "${slug}" already exists.`,
        };
      }
      return { status: "error", message: error.message };
    }
    revalidatePath("/admin");
    revalidatePath("/properties");
    return { status: "created", slug };
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

export async function setPropertyStatus(
  propertyId: string,
  status: "active" | "maintenance" | "inactive",
) {
  // Site admin OR property admin: change_property_status() checks, and leaves
  // the history entry.
  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();
  if (authError || !user) throw new Error("Not signed in");

  const saved = await saveChange(
    supabase,
    "set_property_status",
    { property_id: propertyId, status },
    "Please try again.",
  );
  if (!saved.ok) throw new Error(saved.message);
  revalidatePath("/admin");
  revalidatePath("/properties");
}
