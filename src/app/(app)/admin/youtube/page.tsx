import Link from "next/link";
import { notFound } from "next/navigation";

import { createClient } from "@/lib/supabase/server";
import { BriefingPanel, PageIntro } from "@/components/shell";
import { Button } from "@/components/ui/button";
import { formatLongDate } from "@/lib/dates";
import {
  captionsAllowed,
  connectedChannel,
  expectedChannelId,
  youTubeConnectConfigured,
  youTubeUploadConfigured,
} from "@/lib/youtube/channel";
import { youTubeWatchUrl } from "@/lib/youtube/ids";
import { isSiteAdmin } from "./shared";

export const dynamic = "force-dynamic";

/**
 * Family YouTube channel settings (PRD 41). Site admins only.
 *
 * Shows whether site uploads are set up, which channel the stored token
 * belongs to, the upload audit log, and how to revoke the token.
 */
export default async function YouTubeAdminPage() {
  if (!(await isSiteAdmin())) notFound();

  const connectReady = youTubeConnectConfigured();
  const uploadReady = youTubeUploadConfigured();

  let channelLine: string;
  if (!uploadReady) {
    channelLine = connectReady
      ? "Not connected yet. Uploads through the site are off; pasting a YouTube link still works."
      : "Not set up on this deployment. Uploads through the site are off; pasting a YouTube link still works.";
  } else {
    try {
      const channel = await connectedChannel();
      if (!channel) {
        channelLine = "The stored token didn't return a channel. Reconnect below.";
      } else if (channel.id !== expectedChannelId()) {
        channelLine = `Connected to "${channel.title}", which is NOT the configured family channel. Reconnect below.`;
      } else {
        channelLine = `Connected to "${channel.title}". Uploads through the site are on. ${
          (await captionsAllowed())
            ? "Automatic transcripts are on."
            : "Automatic transcripts aren't set up: reconnect the channel to add that permission."
        }`;
      }
    } catch (err) {
      channelLine =
        err instanceof Error ? err.message : "Couldn't reach YouTube to check the connection.";
    }
  }

  const supabase = await createClient();
  const { data: uploads } = await supabase
    .from("property_video_uploads")
    .select(
      "id, title, file_size, youtube_id, started_at, completed_at, profiles:user_id ( full_name, email ), properties:property_id ( name, slug )",
    )
    .order("started_at", { ascending: false })
    .limit(25);

  return (
    <div className="flex flex-col gap-10">
      <PageIntro
        mode="advisory"
        eyebrow="Governance"
        title="Family YouTube Channel"
        context="How-To Videos upload to an unlisted family channel. This is the one place the site holds a standing Google credential."
      />

      <BriefingPanel>
        <section className="flex max-w-prose flex-col gap-4">
          <h2 className="font-display text-2xl leading-tight text-foreground">
            Connection
          </h2>
          <p className="text-sm text-foreground">{channelLine}</p>
          {connectReady ? (
            <div>
              <Button asChild size="sm" variant={uploadReady ? "outline" : "default"}>
                {/* A plain link, not next/link: this is a full redirect to Google. */}
                <a href="/admin/youtube/connect">
                  {uploadReady ? "Reconnect the Channel" : "Connect the Channel"}
                </a>
              </Button>
            </div>
          ) : (
            <p className="text-sm text-foreground-muted">
              Set <code>YOUTUBE_OAUTH_CLIENT_ID</code>,{" "}
              <code>YOUTUBE_OAUTH_CLIENT_SECRET</code> and{" "}
              <code>YOUTUBE_CHANNEL_ID</code> in Vercel (Production only), then
              redeploy.
            </p>
          )}
          <p className="text-xs text-foreground-subtle">
            When Google asks which account to use, choose the Mathieson Family
            channel, not a personal account. The site checks this and refuses
            any other channel. Leave every permission ticked: the site needs them all
            to upload videos and read their captions.
          </p>
        </section>
      </BriefingPanel>

      <BriefingPanel>
        <section className="flex flex-col gap-4">
          <h2 className="font-display text-2xl leading-tight text-foreground">
            Recent Uploads
          </h2>
          <p className="max-w-prose text-sm text-foreground-muted">
            Every upload started through the site, including ones that never
            finished. Each person can start five a day. To take a video down,
            remove it from its property page and delete it in YouTube Studio.
          </p>
          {!uploads || uploads.length === 0 ? (
            <p className="text-sm italic text-foreground-subtle">No uploads yet.</p>
          ) : (
            <ul className="divide-y divide-border border-y border-border">
              {uploads.map((u) => {
                const who = Array.isArray(u.profiles) ? u.profiles[0] : u.profiles;
                const prop = Array.isArray(u.properties) ? u.properties[0] : u.properties;
                return (
                  <li
                    key={u.id}
                    className="flex flex-wrap items-baseline justify-between gap-3 py-3"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-sm text-foreground">
                        {u.title}
                        {prop?.name && (
                          <span className="text-foreground-subtle"> · {prop.name}</span>
                        )}
                      </p>
                      <p className="mt-1 text-xs text-foreground-subtle">
                        {who?.full_name ?? who?.email ?? "Unknown"} ·{" "}
                        {formatLongDate(u.started_at as string)} ·{" "}
                        {u.completed_at ? "Finished" : "Not finished"}
                      </p>
                    </div>
                    {u.youtube_id && (
                      <a
                        href={youTubeWatchUrl(u.youtube_id as string)}
                        target="_blank"
                        rel="noreferrer"
                        className="text-sm text-foreground underline-offset-4 hover:underline"
                      >
                        Open on YouTube
                      </a>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </BriefingPanel>

      <BriefingPanel>
        <section className="flex max-w-prose flex-col gap-4">
          <h2 className="font-display text-2xl leading-tight text-foreground">
            If the Token Ever Leaks
          </h2>
          <ol className="flex list-decimal flex-col gap-2 pl-5 text-sm text-foreground-muted">
            <li>
              Sign in to Google as the channel owner and open the Google
              Account&rsquo;s Security page, then third-party connections.
              Remove the family site&rsquo;s access. The token stops working at
              once.
            </li>
            <li>
              Delete <code>YOUTUBE_REFRESH_TOKEN</code> in Vercel. Uploads and
              automatic transcripts turn off; pasted links and transcripts keep
              working.
            </li>
            <li>
              Check YouTube Studio for videos nobody here uploaded, and delete
              them. Check that no video was changed or is missing too.
            </li>
            <li>When it&rsquo;s safe, connect the channel again from this page.</li>
          </ol>
          <p className="text-xs text-foreground-subtle">
            Whoever holds the token can upload to the family channel, and edit or
            delete its videos: Google has no narrower permission for reading
            captions. The site itself only uploads and reads. The token
            can&rsquo;t reach Gmail, Drive or this site&rsquo;s data.
          </p>
        </section>
      </BriefingPanel>

      <div>
        <Button asChild variant="outline" size="sm">
          <Link href="/admin">Back to Admin</Link>
        </Button>
      </div>
    </div>
  );
}
