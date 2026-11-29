// Strong sign-in, server side (PRD 44).

import { createClient } from "@/lib/supabase/server";

/**
 * Is the current request's session strong? Asks the database, which is the
 * same predicate every vault policy uses, so a page gate and RLS always agree.
 * Any error reads as "not strong" (fail closed).
 */
export async function isStrongSession(): Promise<boolean> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("is_strong_session");
  if (error) return false;
  return data === true;
}
