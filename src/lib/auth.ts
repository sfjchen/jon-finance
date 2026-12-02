import "server-only";

import { cache } from "react";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

/**
 * Lists the owner's sign-in emails from ALLOWED_EMAIL (comma-separated, lowercased). The first one is the
 * primary: the dev sign-in and the scripts use it. Each one also needs a row in `allowed_users` for RLS.
 */
export function allowedEmails(): string[] {
  return (process.env.ALLOWED_EMAIL ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
}

/** Returns true when `email` is one of the owner's sign-in emails. */
export function isAllowedEmail(email: string | null | undefined): boolean {
  return !!email && allowedEmails().includes(email.trim().toLowerCase());
}

/**
 * Returns true only on the local dev server (`npm run dev` reached at localhost), where /auth/dev may sign the
 * owner in without the emailed link. NODE_ENV is the real gate: every deployed build runs as production.
 */
export function isDevLocal(host: string): boolean {
  return process.env.NODE_ENV === "development" && ["localhost", "127.0.0.1", "[::1]"].includes(host);
}

/**
 * For Server Components: redirects to /login unless the signed-in user is the owner. Cached per request, so the
 * layout and the page share 1 auth round trip and 1 client.
 */
export const requireOwner = cache(async () => {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user || !isAllowedEmail(user.email)) redirect("/login");
  return { supabase, user };
});

/** For Route Handlers: true if the request carries an owner session or the cron secret. */
export async function isAuthorizedRequest(req: Request): Promise<boolean> {
  const auth = req.headers.get("authorization");
  const secret = process.env.CRON_SECRET;
  if (secret && auth === `Bearer ${secret}`) return true;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  return !!user && isAllowedEmail(user.email);
}
