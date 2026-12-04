import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

const PUBLIC_PATHS = ["/login", "/auth/callback", "/auth/dev", "/auth/signout", "/privacy"];

/**
 * Refreshes the Supabase session cookie on every request and gates the dashboard.
 * Route handlers under /api do their own auth (session or CRON_SECRET).
 */
export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        },
      },
    },
  );

  // getClaims refreshes an expired session (writing the new cookies) and verifies the JWT locally against the
  // project's signing keys, so the gate costs no Auth server round trip.
  const { data } = await supabase.auth.getClaims();
  const user = data?.claims ? { email: typeof data.claims.email === "string" ? data.claims.email : undefined } : null;
  const path = request.nextUrl.pathname;
  const isPublic = PUBLIC_PATHS.some((p) => path.startsWith(p));
  const isApi = path.startsWith("/api/");

  // Same rule as allowedEmails() in lib/auth, which is server-only and cannot load here.
  const allowed = (process.env.ALLOWED_EMAIL ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  const isOwner = !!user?.email && allowed.includes(user.email.toLowerCase());

  if (!isPublic && !isApi && !isOwner) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.searchParams.set("next", path);
    if (user && !isOwner) url.searchParams.set("error", "not_allowed");
    return NextResponse.redirect(url);
  }
  if (path === "/login" && isOwner) {
    const url = request.nextUrl.clone();
    url.pathname = "/";
    url.search = "";
    return NextResponse.redirect(url);
  }
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)"],
};
