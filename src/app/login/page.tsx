/**
 * Sign-in page: 1 email field that sends the owner a sign-in link. On the local dev server it skips the form
 * and signs the owner in through /auth/dev, unless a sign-in just failed.
 */
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { isDevLocal } from "@/lib/auth";
import { LoginForm } from "./login-form";

export const metadata = { title: "Sign in · personal-finance" };

export default async function LoginPage({ searchParams }: PageProps<"/login">) {
  const params = await searchParams;
  const error = typeof params.error === "string" ? params.error : undefined;
  const next = typeof params.next === "string" ? params.next : "/";
  const host = ((await headers()).get("host") ?? "").replace(/:\d+$/, "");
  if (!error && isDevLocal(host)) redirect(`/auth/dev?next=${encodeURIComponent(next)}`);
  return (
    <main className="flex min-h-screen items-center justify-center bg-background p-6">
      <div className="w-full max-w-sm space-y-6">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold tracking-tight">personal-finance</h1>
          <p className="text-sm text-muted-foreground">Private. Read-only. One allowed email.</p>
        </div>
        <LoginForm next={next} error={error} />
      </div>
    </main>
  );
}
