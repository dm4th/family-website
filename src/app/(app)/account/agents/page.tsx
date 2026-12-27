import { notFound } from "next/navigation";

import { PageIntro } from "@/components/shell";
import { resolveViewer } from "@/lib/guest";
import { createClient } from "@/lib/supabase/server";
import { agentDisplayName } from "@/lib/mcp/client-name";
import { ConnectedAgents, type AgentRow, type CallRow } from "./connected-agents";

export const dynamic = "force-dynamic";

export const metadata = { title: "Connected Agents" };

/** How much of the member's own call log to show. */
const RECENT_CALLS = 50;

/**
 * Account -> Connected Agents (PRD 43). Advisory mode: every AI agent the
 * member has let act as them, when it was connected and last used, what it
 * has done lately, and a Disconnect button. Open to members and guests,
 * since both can connect an agent.
 *
 * The call log is the member's own: agent_tool_calls RLS shows each member
 * only their rows. Admins get daily counts elsewhere, never this detail.
 */
export default async function ConnectedAgentsPage() {
  const viewer = await resolveViewer();
  if (!viewer) notFound();

  const supabase = await createClient();
  const [grants, calls] = await Promise.all([
    supabase.auth.oauth.listGrants(),
    supabase
      .from("agent_tool_calls")
      .select("id, client_id, tool, status, created_at")
      .order("created_at", { ascending: false })
      .limit(RECENT_CALLS),
  ]);

  // Last use per agent comes from the newest row of each client in the log.
  // The log above is capped, so ask once per agent for its newest call.
  const grantList = grants.data ?? [];
  const lastUsed = await Promise.all(
    grantList.map(async (g) => {
      const { data } = await supabase
        .from("agent_tool_calls")
        .select("created_at")
        .eq("client_id", g.client.id)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      return [g.client.id, data?.created_at ?? null] as const;
    }),
  );
  const lastUsedBy = new Map(lastUsed);

  const agents: AgentRow[] = grantList.map((g) => ({
    clientId: g.client.id,
    name: agentDisplayName(g.client.name, "Unnamed app"),
    connectedAt: g.granted_at,
    lastUsedAt: lastUsedBy.get(g.client.id) ?? null,
  }));

  const names = new Map(agents.map((a) => [a.clientId, a.name]));
  const recent: CallRow[] = (calls.data ?? []).map((c) => ({
    id: c.id as string,
    agent: names.get(c.client_id as string) ?? "A disconnected agent",
    tool: c.tool as string,
    status: c.status as CallRow["status"],
    at: c.created_at as string,
  }));

  return (
    <div className="flex flex-col gap-10">
      <PageIntro
        mode="advisory"
        eyebrow="Your account"
        title="Connected Agents"
        context="AI agents you've allowed to act as you on the family site. Each one can see what you can see, and changes things only through its connection. What it does there is listed here."
      />
      <ConnectedAgents
        agents={agents}
        recent={recent}
        agentsFailed={Boolean(grants.error)}
        activityFailed={Boolean(calls.error)}
      />
    </div>
  );
}
