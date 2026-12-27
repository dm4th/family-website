import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { BriefingPanel, Eyebrow } from "@/components/shell";
import { Button } from "@/components/ui/button";
import { FormStatus } from "@/components/form-status";
import { createClient } from "@/lib/supabase/server";
import { displayName } from "@/lib/display-name";
import { agentDisplayName } from "@/lib/mcp/client-name";
import { decideConsent } from "./actions";

export const metadata: Metadata = { title: "Connect an Agent" };
export const dynamic = "force-dynamic";

type SearchParams = Promise<{ authorization_id?: string; failed?: string }>;

/**
 * Agent connector consent (PRD 43). Supabase Auth's OAuth 2.1 server sends
 * the member here, signed in, with ?authorization_id= when their AI agent
 * (Claude, Duet, Muse, ...) asks to connect. Advisory mode, older-user bar:
 * one plain sentence about what Allow means, where they'll go next, and two
 * large buttons.
 *
 * No opt-in boxes yet: the finance and trust opt-ins arrive with slices 4–5.
 */
export default async function ConsentPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const { authorization_id: authorizationId, failed } = await searchParams;

  if (!authorizationId) {
    return (
      <Notice
        title="This link is incomplete."
        body="Go back to your agent app and start connecting again. It will bring you back here."
      />
    );
  }

  const supabase = await createClient();
  const { data, error } =
    await supabase.auth.oauth.getAuthorizationDetails(authorizationId);

  if (error || !data) {
    return (
      <Notice
        title="This request has expired."
        body="Requests to connect only last a few minutes. Go back to your agent app and start connecting again."
      />
    );
  }

  // Already allowed earlier for the same access: Auth sends them straight on.
  if (!("authorization_id" in data)) {
    redirect(data.redirect_url);
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("full_name, email")
    .eq("id", data.user.id)
    .maybeSingle();
  const who = displayName(profile?.full_name, profile?.email ?? data.user.email);
  const agent = agentDisplayName(data.client.name, "An app");
  // Trust documents stay closed to every agent until PRD 43 s5's opt-in
  // (enforced in RLS, 20261221000001). Say so only to people who'd notice.
  const [{ data: isTrustManager }, { data: trustDocs }] = await Promise.all([
    supabase.rpc("is_trust_manager"),
    supabase.from("trust_documents").select("id").limit(1),
  ]);
  const hasTrustAccess = isTrustManager === true || (trustDocs?.length ?? 0) > 0;
  const returnHost = hostOf(data.redirect_uri);

  return (
    <BriefingPanel className="bg-surface-raised">
      <header className="mb-6 flex flex-col gap-2">
        <Eyebrow>Connect an agent</Eyebrow>
        <h1 className="font-display text-[1.875rem] leading-[1.05] text-foreground">
          {agent} wants to act as you.
        </h1>
      </header>

      <div className="space-y-4 text-base leading-relaxed text-foreground-muted">
        <p>
          If you allow it, {agent} can see what you can see on the Mathieson
          Family site, and make only the changes its tools allow, signed in
          as{" "}
          <span className="text-foreground">{who}</span>
          {profile?.email || data.user.email ? (
            <> ({profile?.email ?? data.user.email})</>
          ) : null}
          .{hasTrustAccess ? " The trust documents stay closed to agents." : null}
        </p>
        <p>
          The site keeps a list of what it does through this connection. You
          can see that list and disconnect it at any time under Connected
          Agents in your account menu.
        </p>
        <p>
          Only allow this if you started connecting {agent} yourself just now.
          {returnHost ? (
            <>
              {" "}
              Afterwards you&rsquo;ll go back to{" "}
              <span className="text-foreground">{returnHost}</span>.
            </>
          ) : null}
        </p>
      </div>

      <FormStatus tone="error" className="mt-4">
        {failed ? "That didn't go through. Please try again." : null}
      </FormStatus>

      <form action={decideConsent} className="mt-8 flex flex-col gap-3 sm:flex-row">
        <input type="hidden" name="authorization_id" value={data.authorization_id} />
        <Button type="submit" name="decision" value="allow" size="lg" className="sm:flex-1">
          Allow
        </Button>
        <Button
          type="submit"
          name="decision"
          value="deny"
          variant="outline"
          size="lg"
          className="sm:flex-1"
        >
          Don&rsquo;t Allow
        </Button>
      </form>
    </BriefingPanel>
  );
}

function Notice({ title, body }: { title: string; body: string }) {
  return (
    <BriefingPanel className="bg-surface-raised">
      <header className="mb-6 flex flex-col gap-2">
        <Eyebrow>Connect an agent</Eyebrow>
        <h1 className="font-display text-[1.875rem] leading-[1.05] text-foreground">
          {title}
        </h1>
        <p className="text-base leading-relaxed text-foreground-muted">{body}</p>
      </header>
      <Button asChild variant="outline">
        <Link href="/">Go to the Family Site</Link>
      </Button>
    </BriefingPanel>
  );
}

/** The host an agent's redirect goes to, shown so a look-alike app stands out. */
function hostOf(uri: string | undefined): string | null {
  if (!uri) return null;
  try {
    const url = new URL(uri);
    return url.protocol === "https:" || url.protocol === "http:" ? url.host : url.protocol.replace(/:$/, "");
  } catch {
    return null;
  }
}
