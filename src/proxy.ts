import { NextResponse, type NextRequest } from "next/server";
import { financeCsp, isFinancePath } from "@/lib/security/finance-csp";
import { getSupabaseUrl } from "@/lib/supabase/env";
import { updateSession } from "@/lib/supabase/middleware";

export async function proxy(request: NextRequest) {
  // TEMPORARY (PRD 47 s2 preview test): no sign-in, and no call to Supabase.
  if (request.nextUrl.pathname === "/api/youtube-test") return NextResponse.next();
  if (!isFinancePath(request.nextUrl.pathname)) {
    return await updateSession(request);
  }

  // My Finances gets its own enforced CSP (PRD 42). Next reads the nonce from
  // the request header and puts it on its own scripts; the root layout passes
  // it to the theme script.
  const nonce = btoa(crypto.randomUUID());
  const csp = financeCsp(nonce, getSupabaseUrl());
  request.headers.set("x-nonce", nonce);
  request.headers.set("Content-Security-Policy", csp);
  const response = await updateSession(request);
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = {
  matcher: [
    // Run on every request except static assets, image optimization, and favicon.
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
