import { timingSafeEqual } from "node:crypto";
import Link from "next/link";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";

import { BriefingPanel, PageIntro } from "@/components/shell";
import { Button } from "@/components/ui/button";
import { exchangeConnectCode } from "@/lib/youtube/channel";
import { STATE_COOKIE, connectRedirectUri, isSiteAdmin } from "../shared";
import { CopyTokenField } from "./copy-token-field";

export const dynamic = "force-dynamic";

type SearchParams = Promise<{ code?: string; state?: string; error?: string }>;

function sameState(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * Google sends the admin back here after consent (PRD 41).
 *
 * The site can't write its own Vercel environment, so the refresh token is
 * shown ONCE, to the site admin who just authorized it, to paste into Vercel as
 * YOUTUBE_REFRESH_TOKEN (Production only). It is never stored in the database
 * and never logged. It is shown only after the channel check passes: a token
 * from any other Google account or channel is revoked and refused.
 */
export default async function YouTubeCallbackPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  if (!(await isSiteAdmin())) notFound();

  const { code, state, error } = await searchParams;
  const cookieState = (await cookies()).get(STATE_COOKIE)?.value;

  let outcome:
    | { ok: true; refreshToken: string; channelTitle: string; channelId: string }
    | { ok: false; reason: string };

  if (error) {
    outcome = { ok: false, reason: "Google sign-in was cancelled. Nothing was saved." };
  } else if (!code || !sameState(state, cookieState)) {
    outcome = {
      ok: false,
      reason: "This sign-in link has expired or didn't start here. Start again from the YouTube admin page.",
    };
  } else {
    outcome = await exchangeConnectCode({ code, redirectUri: connectRedirectUri() });
  }

  return (
    <div className="flex flex-col gap-10">
      <PageIntro
        mode="advisory"
        eyebrow="Governance"
        title="Connect the Family Channel"
      />
      <BriefingPanel>
        {outcome.ok ? (
          <div className="flex max-w-prose flex-col gap-5">
            <p className="text-sm text-foreground">
              Connected to <strong>{outcome.channelTitle}</strong>. This is the
              family channel.
            </p>
            <ol className="flex list-decimal flex-col gap-2 pl-5 text-sm text-foreground-muted">
              <li>Copy the token below. It is shown only this once.</li>
              <li>
                In Vercel, open Project Settings, then Environment Variables,
                and add <code>YOUTUBE_REFRESH_TOKEN</code> with this value.
                Tick <strong>Production only</strong>, never Preview or
                Development.
              </li>
              <li>Redeploy production, then come back to the YouTube admin page to check the connection.</li>
            </ol>
            <CopyTokenField value={outcome.refreshToken} />
            <p className="text-xs text-foreground-subtle">
              Treat this like a password: it lets the holder upload to the
              family channel, and edit or delete its videos. Don&rsquo;t paste it anywhere else. If it ever
              leaks, revoke it as described on the YouTube admin page.
            </p>
          </div>
        ) : (
          <div className="flex max-w-prose flex-col gap-4">
            <p role="alert" className="text-sm text-foreground">
              {outcome.reason}
            </p>
          </div>
        )}
        <div className="mt-6">
          <Button asChild variant="outline" size="sm">
            <Link href="/admin/youtube">Back to YouTube Settings</Link>
          </Button>
        </div>
      </BriefingPanel>
    </div>
  );
}
