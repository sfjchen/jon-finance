"use client";

/**
 * Sign-in form: emails the owner a one-time link. The link carries the session itself (implicit flow), so it
 * works in whichever browser opens it. The default PKCE flow only works in the browser that asked for the link,
 * because the proof it needs is a cookie there, and a link opened from a mail app elsewhere failed as "invalid
 * or expired". On return the form reads the session from the address's fragment and stores it.
 */
import { useState, useCallback, useEffect, type FormEvent } from "react";
import { createClient as createMailClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** Renders the email field, the send button and the status line, and completes a sign-in from the link. */
export function LoginForm({ next, error }: { next: string; error?: string }) {
  const [email, setEmail] = useState("");
  const [status, setStatus] = useState<"idle" | "sending" | "sent" | "error">("idle");
  const [message, setMessage] = useState<string | null>(
    error === "not_allowed" ? "That email is not allowed to access this app." :
        error === "auth" ? "Sign-in link was invalid or expired." : null,
  );

  // Finishes a sign-in when the emailed link lands here with the session, or says why it could not.
  useEffect(() => {
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const access_token = hash.get("access_token"), refresh_token = hash.get("refresh_token");
    if (!access_token && !hash.get("error_code")) return;
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    void (async () => {
      const failed = access_token && refresh_token ?
          (await createClient().auth.setSession({ access_token, refresh_token })).error : true;
      if (!failed) return window.location.replace(next.startsWith("/") && !next.startsWith("//") ? next : "/");
      setStatus("error");
      setMessage("That link was already used or has expired. Each link works once: send a new one.");
    })();
  }, [next]);

  const onSubmit = useCallback(async (e: FormEvent) => {
    e.preventDefault();
    setStatus("sending");
    setMessage(null);
    const supabase = createMailClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      { auth: { flowType: "implicit", persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } },
    );
    const redirectTo = `${window.location.origin}/login?next=${encodeURIComponent(next)}`;
    const { error: err } = await supabase.auth
        .signInWithOtp({ email, options: { emailRedirectTo: redirectTo, shouldCreateUser: true } });
    if (err) {
      setStatus("error");
      setMessage(err.message);
    } else {
      setStatus("sent");
      setMessage("Check your email for a sign-in link.");
    }
  }, [email, next]);

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="email">Email</Label>
        <Input id="email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
      </div>
      <Button type="submit" className="w-full" disabled={status === "sending" || status === "sent"}>
        {status === "sending" ? "Sending…" : status === "sent" ? "Link sent" : "Email me a sign-in link"}
      </Button>
      {message ? <p className={`text-sm ${status === "error" || error ? "text-destructive" : "text-muted-foreground"}`}>{message}</p> : null}
    </form>
  );
}
