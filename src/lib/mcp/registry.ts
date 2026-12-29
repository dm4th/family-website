// Tool registry for the agent connector (PRD 43).
//
// Each tool declares which roles see it. The list an agent is shown is
// filtered by its user's role when the request starts, to keep the list
// short and relevant. That filtering is for usability only: every tool runs
// through the user's own JWT, so RLS and the site's helpers still decide
// what it can read or change.
//
// Every call that reaches a tool is audited (see audit.ts). For a read, the row
// is written after it, and if it can't be the answer is withheld. For a change,
// the database logs the call in the same transaction as the change, so neither
// exists without the other; the tool returns a LoggedAnswer (see two-step.ts).
//
// Results are structured data (JSON), never prose instructions: text other
// family members wrote travels as data the agent can quote, not as something
// that reads like an instruction from the site.

import type { McpServer } from "@modelcontextprotocol/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { z } from "zod";

import type { ViewerRole } from "@/lib/guest";
import { recordToolCall } from "./audit";
import type { AgentIdentity } from "./auth";

/** Everything a tool needs to act as its user. */
export type AgentContext = {
  supabase: SupabaseClient;
  identity: AgentIdentity;
  role: ViewerRole;
  /** The site's own origin, for links back to its pages. */
  origin: string;
};

/** A tool's answer: JSON-serializable structured data. */
export type ToolData = Record<string, unknown>;

/** Thrown by a tool to refuse (not allowed, not found) rather than fail. */
export class ToolRefusal extends Error {}

/** Thrown when a tool failed and there's something useful to say about it. */
export class ToolFailure extends Error {}

/** The answer of a call the database has already logged. */
export class LoggedAnswer {
  constructor(
    readonly data: ToolData,
    readonly isError = false,
    /** JPEGs to show with it. */
    readonly pictures: readonly Buffer[] = [],
  ) {}
}

export type ToolDef<S extends z.ZodObject> = {
  name: string;
  title: string;
  description: string;
  roles: readonly ViewerRole[];
  input: S;
  /** readOnlyHint / destructiveHint, so clients know when to prompt. */
  annotations: {
    readOnlyHint: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  run: (args: z.infer<S>, ctx: AgentContext) => Promise<ToolData | LoggedAnswer>;
};

/** A tool with its input type erased, so a mixed list can be registered. */
export type AnyTool = {
  name: string;
  roles: readonly ViewerRole[];
  register: (server: McpServer, ctx: AgentContext) => void;
};

function result(data: ToolData, isError = false, pictures: readonly Buffer[] = []) {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(data) },
      ...pictures.map((p) => ({
        type: "image" as const,
        data: p.toString("base64"),
        mimeType: "image/jpeg",
      })),
    ],
    structuredContent: data,
    ...(isError ? { isError: true } : {}),
  };
}

export function defineTool<S extends z.ZodObject>(def: ToolDef<S>): AnyTool {
  return {
    name: def.name,
    roles: def.roles,
    register(server, ctx) {
      server.registerTool(
        def.name,
        {
          title: def.title,
          description: def.description,
          // Erased to the base object type: the SDK's generic callback typing
          // can't follow a generic S. The SDK still validates args against it.
          inputSchema: def.input as z.ZodObject,
          annotations: { ...def.annotations, openWorldHint: false },
        },
        async (args: Record<string, unknown>) => {
          let data: ToolData;
          let status: "ok" | "error" | "refused" = "ok";
          try {
            const answer = await def.run(args as z.infer<S>, ctx);
            if (answer instanceof LoggedAnswer) {
              return result(answer.data, answer.isError, answer.pictures);
            }
            data = answer;
          } catch (err) {
            if (err instanceof ToolRefusal) {
              status = "refused";
              data = { error: "refused", message: err.message };
            } else {
              status = "error";
              console.error(`[mcp] ${def.name} failed`, err);
              data = {
                error: "failed",
                message:
                  err instanceof ToolFailure
                    ? err.message
                    : "That didn't work. Try again in a moment.",
              };
            }
          }

          const recorded = await recordToolCall(ctx.supabase, {
            clientId: ctx.identity.clientId,
            tool: def.name,
            args,
            status,
          });
          if (!recorded) {
            return result(
              {
                error: "failed",
                message:
                  status === "error"
                    ? (data.message as string)
                    : "The site couldn't record this request, so it wasn't answered.",
              },
              true,
            );
          }
          return result(data, status !== "ok");
        },
      );
    },
  };
}

/** Register the tools this role may see. */
export function registerTools(
  server: McpServer,
  tools: readonly AnyTool[],
  ctx: AgentContext,
): string[] {
  const visible = tools.filter((t) => t.roles.includes(ctx.role));
  for (const tool of visible) tool.register(server, ctx);
  return visible.map((t) => t.name);
}
