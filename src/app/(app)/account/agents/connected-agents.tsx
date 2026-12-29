"use client";

import { useRouter } from "next/navigation";

import { BriefingPanel, Eyebrow } from "@/components/shell";
import { ConfirmButton } from "@/components/confirm-button";
import { FormStatus } from "@/components/form-status";
import { disconnectAgent } from "./actions";

export type AgentRow = {
  clientId: string;
  name: string;
  connectedAt: string;
  lastUsedAt: string | null;
};

export type CallRow = {
  id: string;
  agent: string;
  tool: string;
  status: "ok" | "error" | "refused" | "preview" | "repeat";
  at: string;
};

const STATUS_LABEL: Record<CallRow["status"], string> = {
  ok: "Done",
  error: "Didn't work",
  refused: "Not allowed",
  preview: "Preview only, nothing changed",
  repeat: "Already done, nothing changed",
};

/** Plain English for each tool, so the log reads as a list of things done. */
const TOOL_LABEL: Record<string, string> = {
  whoami: "Checked who it's signed in as",
  list_properties: "Listed the properties",
  get_property: "Read a property's page",
  search_how_to: "Searched the property how-tos",
  get_video_transcript: "Read a how-to video's transcript",
  get_calendar: "Read the calendar",
  get_availability: "Checked which dates are free",
  list_pending_requests: "Read the requests waiting for approval",
  request_booking: "Requested a stay",
  cancel_my_booking: "Cancelled your stay",
  approve_booking: "Approved a booking request",
  decline_booking: "Declined a booking request",
  add_property_how_to: "Added to a property's how-to or house rules",
  update_property_how_to: "Changed a section of a property's how-to or house rules",
  add_property_contact: "Added a property contact",
  update_property_contact: "Changed a property contact",
  add_reminder: "Added a property reminder",
  request_photo_upload: "Asked to add photos to a property",
  attach_photos: "Added photos to a property",
  add_property_video: "Added a how-to video to a property",
  submit_feedback: "Sent feedback about the site",
  invite_member: "Invited a family member",
  invite_guest: "Invited a guest to a property",
  set_property_status: "Changed a property's status",
  list_members: "Read the list of accounts",
  list_feedback: "Read the feedback from the family",
  search_directory: "Searched the family directory",
  get_person: "Read about someone in the family",
  search_family_history: "Searched the family history",
};

function when(iso: string | null, withTime = false): string {
  if (!iso) return "Not yet";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
  });
}

export function ConnectedAgents({
  agents,
  recent,
  agentsFailed,
  activityFailed,
}: {
  agents: AgentRow[];
  recent: CallRow[];
  agentsFailed: boolean;
  activityFailed: boolean;
}) {
  const router = useRouter();

  return (
    <div className="flex flex-col gap-8">
      <BriefingPanel>
        <Eyebrow>Agents</Eyebrow>
        <FormStatus tone="error" className="mt-3">
          {agentsFailed ? "We couldn't load your agents just now. Please refresh the page." : null}
        </FormStatus>

        {agents.length === 0 && !agentsFailed ? (
          <p className="mt-4 text-base leading-relaxed text-foreground-muted">
            No agents are connected. To connect one, add the Mathieson Family
            connector in your agent app, then sign in here when it asks.
          </p>
        ) : null}

        {agents.length > 0 ? (
          <ul className="mt-4 divide-y divide-border">
            {agents.map((agent) => (
              <li
                key={agent.clientId}
                className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex flex-col gap-1">
                  <span className="text-base text-foreground">{agent.name}</span>
                  <span className="text-sm text-foreground-muted" suppressHydrationWarning>
                    Connected {when(agent.connectedAt)} · Last used{" "}
                    {when(agent.lastUsedAt)}
                  </span>
                </div>
                <ConfirmButton
                  triggerVariant="outline"
                  triggerSize="default"
                  destructive
                  title={`Disconnect ${agent.name}?`}
                  description={`${agent.name} will be disconnected from the family site. Its access ends right away. You can connect it again later from the agent app.`}
                  confirmLabel="Disconnect"
                  pendingLabel="Disconnecting…"
                  successMessage={`${agent.name} is disconnected.`}
                  errorTitle="Couldn't disconnect"
                  onConfirm={async () => {
                    const res = await disconnectAgent(agent.clientId);
                    if (!res.ok) throw new Error(res.message);
                    router.refresh();
                  }}
                >
                  Disconnect
                </ConfirmButton>
              </li>
            ))}
          </ul>
        ) : null}
      </BriefingPanel>

      <BriefingPanel>
        <Eyebrow>Recent activity</Eyebrow>
        <FormStatus tone="error" className="mt-3">
          {activityFailed ? "We couldn't load the activity list just now. Please refresh the page." : null}
        </FormStatus>
        {activityFailed ? null : recent.length === 0 ? (
          <p className="mt-4 text-base leading-relaxed text-foreground-muted">
            Nothing yet. Each time an agent does something as you through its
            connection, it&rsquo;s listed here.
          </p>
        ) : (
          <table className="mt-4 w-full text-left text-sm">
            <thead className="text-foreground-subtle">
              <tr>
                <th scope="col" className="py-2 pr-4 font-normal">When</th>
                <th scope="col" className="py-2 pr-4 font-normal">Agent</th>
                <th scope="col" className="py-2 pr-4 font-normal">What it did</th>
                <th scope="col" className="py-2 font-normal">Result</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border text-foreground">
              {recent.map((call) => (
                <tr key={call.id}>
                  <td className="py-2 pr-4 whitespace-nowrap" suppressHydrationWarning>
                    {when(call.at, true)}
                  </td>
                  <td className="py-2 pr-4">{call.agent}</td>
                  <td className="py-2 pr-4">{TOOL_LABEL[call.tool] ?? call.tool}</td>
                  <td className="py-2">{STATUS_LABEL[call.status]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </BriefingPanel>
    </div>
  );
}
