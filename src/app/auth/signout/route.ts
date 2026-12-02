import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

/** Signs out this browser only, so signing out on one device or in dev leaves the other sessions signed in. */
export async function POST(request: Request) {
  const supabase = await createClient();
  await supabase.auth.signOut({ scope: "local" });
  const origin = process.env.NEXT_PUBLIC_SITE_URL ?? new URL(request.url).origin;
  return NextResponse.redirect(`${origin}/login`, { status: 303 });
}
