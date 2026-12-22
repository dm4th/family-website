// The strict Content-Security-Policy for My Finances (PRD 42, "Leak hygiene").
//
// Unlike the site-wide policy in next.config.ts it is ENFORCED, allows no
// third-party origin at all, and only runs scripts carrying this response's
// nonce. The browser may talk to this site and to Supabase, nothing else, so
// a decrypted file or its key has nowhere to be sent.

import { FINANCE_PATH } from "@/lib/personal-finance/shared";

export function isFinancePath(pathname: string): boolean {
  return pathname === FINANCE_PATH || pathname.startsWith(`${FINANCE_PATH}/`);
}

export function financeCsp(nonce: string, supabaseUrl: string): string {
  const isDev = process.env.NODE_ENV === "development";
  const supabase = new URL(supabaseUrl).origin;
  return [
    `default-src 'self'`,
    // 'unsafe-eval' is React's dev-only error overlay, as in next.config.ts.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ""}`,
    // React sets inline style attributes; styles can't read or send a file.
    `style-src 'self' 'unsafe-inline'`,
    `img-src 'self' blob: data:`,
    `connect-src 'self' ${supabase}`,
    `font-src 'self'`,
    `frame-src 'none'`,
    `worker-src 'none'`,
    `object-src 'none'`,
    `base-uri 'none'`,
    `form-action 'self'`,
    `frame-ancestors 'none'`,
  ].join("; ");
}
