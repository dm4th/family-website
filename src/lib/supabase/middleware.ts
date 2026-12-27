import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { getSupabasePublicKey, getSupabaseUrl } from "./env";
import { personCookies } from "./person-cookies";
import {
  CONSENT_RETURN_COOKIE,
  consentReturnPath,
} from "@/lib/auth/consent-return";

export async function updateSession(request: NextRequest) {
  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    getSupabaseUrl(),
    getSupabasePublicKey(),
    {
      cookies: {
        getAll() {
          return personCookies(request.cookies.getAll());
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value),
          );
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options),
          );
        },
      },
    },
  );

  // Refreshes the auth session if needed. Do not run other Supabase
  // queries between createServerClient and getUser — see @supabase/ssr docs.
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { pathname } = request.nextUrl;
  const isPublicPath =
    pathname.startsWith("/login") ||
    // Where an uninvited sign-in lands (PRD 24). Must be reachable without a
    // session, since the rejected user has none.
    pathname.startsWith("/no-invite") ||
    // Where a deactivated (but still-authenticated) user lands (PRD 26). Must
    // stay reachable while a session exists, or the redirect below would loop;
    // it also hosts the sign-out form (a server-action POST to this path).
    pathname.startsWith("/deactivated") ||
    pathname.startsWith("/auth") ||
    // ICS calendar feeds authorize via a per-member `?token=`, not the session
    // cookie, so external calendar pollers (Google/Apple) can reach them. The
    // route itself returns 401 without a valid token. Nothing else under /api
    // is exempted.
    pathname.startsWith("/api/ics/") ||
    // The agent connector (PRD 43) authorizes with an OAuth bearer token in
    // the Authorization header, never the session cookie; the route returns
    // 401 without a valid connector token. Its RFC 9728 metadata must be
    // readable by an agent that has no session at all.
    pathname === "/api/mcp" ||
    pathname.startsWith("/.well-known/oauth-protected-resource") ||
    pathname.startsWith("/_next") ||
    pathname === "/favicon.ico";

  if (!user && !isPublicPath) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    const redirect = NextResponse.redirect(url);
    // An agent's sign-in (PRD 43) lands on the consent page; someone signed
    // out must sign in first and then come back to it. Remember just that
    // one destination for a few minutes. Every sign-in path reads it back
    // through consentReturnPath(), which accepts nothing else.
    const consentReturn = consentReturnPath(pathname + request.nextUrl.search);
    if (consentReturn) {
      redirect.cookies.set(CONSENT_RETURN_COOKIE, consentReturn, {
        httpOnly: true,
        secure: request.nextUrl.protocol === "https:",
        sameSite: "lax",
        path: "/",
        maxAge: 15 * 60,
      });
    }
    return redirect;
  }

  // Deactivation gate (PRD 26, defense layer 2 — UX + early block). RLS is the
  // real guarantee (the is_active() restrictive policies deny all data); this
  // just keeps a deactivated user from ever seeing an app shell and lands them
  // on the calm /deactivated page. Only redirect on an explicit `false` so a
  // transient RPC error never locks out an active member. Runs before the guest
  // check so a deactivated guest is caught here, not bounced to /properties.
  if (user && !isPublicPath) {
    const { data: isActive } = await supabase.rpc("is_active");
    if (isActive === false) {
      const url = request.nextUrl.clone();
      url.pathname = "/deactivated";
      url.search = "";
      return NextResponse.redirect(url);
    }
  }

  // Guest route gating (PRD 15, defense layer 2 — UX + early block). RLS is the
  // real guarantee; this just keeps a guest from ever seeing a forbidden shell.
  // The role lookup runs AFTER getUser() returns, never between it and
  // createServerClient (see the @supabase/ssr note above).
  if (user && !isPublicPath) {
    const { data: isGuest } = await supabase.rpc("is_guest");
    if (isGuest === true && !isGuestAllowedPath(pathname)) {
      const url = request.nextUrl.clone();
      // Land them on /properties — that page does the 0 / 1 / 2+ routing and is
      // itself RLS-scoped to only their granted properties.
      url.pathname = "/properties";
      url.search = "";
      return NextResponse.redirect(url);
    }
  }

  return response;
}

// Top-level routes a guest may reach. Everything else (/, /family, /admin,
// /calendar, /photos, /coming-soon, …) bounces to /properties. Per-property
// authorization is enforced again by RLS + the page's can_view_property gate,
// so a granted-properties prefix here is safe even for non-granted slugs.
function isGuestAllowedPath(pathname: string): boolean {
  return (
    pathname === "/properties" ||
    pathname.startsWith("/properties/") ||
    pathname === "/profile" ||
    pathname.startsWith("/profile/") ||
    // Sign-in security (PRD 44): passkeys and the authenticator app are
    // offered to every member and guest. The page only touches the caller's
    // own Auth factors.
    pathname === "/account" ||
    pathname.startsWith("/account/") ||
    // Agent connector consent (PRD 43): a guest may connect an agent, which
    // then has exactly the guest's permissions.
    pathname === "/oauth/consent" ||
    // Advisory (PRD 40): the trust's adviser and accountant are guest-role
    // accounts holding per-document grants. Same posture as the properties
    // prefix — RLS + the page's default-deny access model do the real work,
    // so an ungranted guest who navigates here sees an empty shell, not data.
    pathname === "/advisory" ||
    pathname.startsWith("/advisory/") ||
    pathname.startsWith("/sign-out")
  );
}
