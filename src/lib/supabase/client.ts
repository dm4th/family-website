import { createBrowserClient } from "@supabase/ssr";
import { getSupabasePublicKey, getSupabaseUrl } from "./env";

export function createClient() {
  return createBrowserClient(getSupabaseUrl(), getSupabasePublicKey(), {
    // Passkeys (PRD 44) are an opt-in experimental API in supabase-js. Every
    // WebAuthn ceremony runs in the browser, so only this client needs it.
    auth: { experimental: { passkey: true } },
  });
}
