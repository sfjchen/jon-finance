/**
 * Development-only sign-in: on `npm run dev` at localhost, signs the owner in with no email step, so a
 * local page never stops at the sign-in form. Mints a one-time token with the service role and redeems it
 * into the session cookie, the same way the emailed link does. Returns 404 anywhere else: a Vercel build
 * always runs with NODE_ENV=production, so the deployed site keeps the emailed link as its only way in.
 */
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { allowedEmails, isDevLocal } from "@/lib/auth";

/** Signs the owner in and redirects to `next`, or to the sign-in form with an error when the token fails. */
export async function GET(request: Request) {
  const url = new URL(request.url);
  if (!isDevLocal(url.hostname)) return new NextResponse("Not found", { status: 404 });
  const nextParam = url.searchParams.get("next") ?? "/";
  const next = nextParam.startsWith("/") && !nextParam.startsWith("//") ? nextParam : "/";
  const { data, error } = await createAdminClient().auth.admin
      .generateLink({ type: "magiclink", email: allowedEmails()[0] });
  const hash = data?.properties?.hashed_token;
  if (error || !hash) return NextResponse.redirect(`${url.origin}/login?error=auth`);
  const supabase = await createClient();
  const { error: e } = await supabase.auth.verifyOtp({ token_hash: hash, type: "magiclink" });
  return NextResponse.redirect(`${url.origin}${e ? "/login?error=auth" : next}`);
}
