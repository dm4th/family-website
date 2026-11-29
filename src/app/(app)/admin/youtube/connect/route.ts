import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";

import { buildConnectUrl, youTubeConnectConfigured } from "@/lib/youtube/channel";
import { STATE_COOKIE, connectRedirectUri, isSiteAdmin } from "../shared";

/**
 * Start connecting the family YouTube channel (PRD 41). Site admins only.
 * Sends the admin to Google's consent screen, where they pick the Mathieson
 * Family Brand channel. The callback checks it really is that channel.
 */
export async function GET() {
  if (!(await isSiteAdmin())) {
    return new NextResponse("Not found", { status: 404 });
  }
  if (!youTubeConnectConfigured()) {
    return new NextResponse(
      "The YouTube OAuth client and channel ID aren't set on this deployment.",
      { status: 400 },
    );
  }

  const state = randomBytes(24).toString("base64url");
  const res = NextResponse.redirect(
    buildConnectUrl({ redirectUri: connectRedirectUri(), state }),
  );
  res.cookies.set(STATE_COOKIE, state, {
    httpOnly: true,
    secure: process.env.NODE_ENV !== "development",
    sameSite: "lax",
    path: "/admin/youtube",
    maxAge: 600,
  });
  res.headers.set("Cache-Control", "no-store");
  return res;
}
