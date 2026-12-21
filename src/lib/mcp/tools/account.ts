// Account tools (PRD 43). Slice 1a ships only `whoami`: the connection test.

import { z } from "zod";

import { displayName } from "@/lib/display-name";
import { roleLabel } from "@/lib/role-labels";
import { defineTool, ToolRefusal } from "../registry";

export const whoami = defineTool({
  name: "whoami",
  title: "Who Am I",
  description:
    "Who this connection is signed in as on the Mathieson Family site: the member's name, email and role (family member, admin or guest). Use it to confirm the connection works.",
  roles: ["member", "admin", "guest"],
  input: z.object({}),
  annotations: { readOnlyHint: true, idempotentHint: true },
  async run(_args, { supabase, identity, role }) {
    // Read through RLS as the member, exactly like their own profile page.
    const { data: profile, error } = await supabase
      .from("profiles")
      .select("id, full_name, email")
      .eq("id", identity.userId)
      .maybeSingle();
    if (error) throw error;
    if (!profile) throw new ToolRefusal("No profile is visible for this account.");

    return {
      site: "Mathieson Family",
      member: {
        id: profile.id,
        name: displayName(profile.full_name, profile.email),
        email: profile.email,
        role,
        role_label: roleLabel(role),
      },
      connection: {
        // The agent app's OAuth client id, as shown on Connected Agents.
        client_id: identity.clientId,
        acts_as: "this member, with exactly their permissions",
      },
    };
  },
});
