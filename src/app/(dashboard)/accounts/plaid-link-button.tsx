"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { usePlaidLink } from "react-plaid-link";
import { toast } from "sonner";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Where the link token waits while a bank's OAuth page has the browser, keyed by what is being linked. */
const OAUTH_KEY = "plaid-oauth";

/**
 * Starts Plaid Link for a new institution, or in update mode for `itemId`. Banks that sign in on their
 * own site (Chase, Wells Fargo, U.S. Bank) can send the whole tab away and back to /accounts with
 * `?oauth_state_id=`; Link then has to reopen with the same token, so the token is kept in
 * sessionStorage for that round trip and cleared when Link finishes or exits.
 * Plaid's bank list cannot be filtered, so picking a bank whose id is in `linked` asks first whether this is
 * another login at that bank, and closes Link before its sign-in if not. A new bank's first sync runs on the
 * server after the exchange, leaving the button free. After an update-mode session, `/api/plaid/repair` sets the Item back to active and syncs it.
 */
export function PlaidLinkButton(
  { itemId, label = "Link account", linked = [] }: { itemId?: string; label?: string; linked?: string[] },
) {
  const router = useRouter();
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [returnUri, setReturnUri] = useState<string | undefined>(undefined);
  const exitRef = useRef<((opts?: { force?: boolean }) => void) | null>(null);

  const fetchToken = useCallback(async () => {
    const res = await fetch("/api/plaid/link-token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(itemId ? { item_id: itemId } : {}) });
    const json = (await res.json()) as { link_token?: string; error?: string };
    if (!res.ok || !json.link_token) throw new Error(json.error ?? "Could not create link token");
    return json.link_token;
  }, [itemId]);

  const { open, ready, exit } = usePlaidLink({
    token,
    receivedRedirectUri: returnUri,
    onSuccess: async (public_token) => {
      sessionStorage.removeItem(OAUTH_KEY);
      if (returnUri) window.history.replaceState(null, "", "/accounts");
      setReturnUri(undefined);
      if (itemId) {
        setBusy(true);
        const t = toast.loading("Connection updated. Syncing…");
        const res = await fetch("/api/plaid/repair", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ item_id: itemId }),
        }).catch(() => null);
        const json = ((await res?.json().catch(() => null)) ?? {}) as { ok?: boolean; error?: string };
        if (json.ok) toast.success("Connection fixed and synced", { id: t });
        else toast.error(json.error ?? "The sync after the fix failed", { id: t });
        setBusy(false);
        router.refresh();
        return;
      }
      const t = toast.loading("Linking…");
      setToken(null);
      try {
        const res = await fetch("/api/plaid/exchange", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ public_token }),
        });
        const json = (await res.json()) as { ok?: boolean; institution?: string; error?: string };
        if (!res.ok || !json.ok) throw new Error(json.error ?? "Exchange failed");
        toast.success(`${json.institution ?? "Account"} linked. Its first sync runs in the background.`, { id: t });
        router.refresh();
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Link failed", { id: t });
      }
    },
    onEvent: (name, meta) => {
      if (itemId || name !== "SELECT_INSTITUTION" || !meta.institution_id) return;
      if (!linked.includes(meta.institution_id)) return;
      const bank = meta.institution_name ?? "That bank";
      if (!window.confirm(`${bank} is already linked. Link another ${bank} login?`)) exitRef.current?.({ force: true });
    },
    onExit: (err) => {
      sessionStorage.removeItem(OAUTH_KEY);
      if (err) toast.error(err.display_message ?? err.error_message ?? "Link exited");
      setToken(null);
      setReturnUri(undefined);
    },
  });

  useEffect(() => {
    exitRef.current = exit;
  }, [exit]);

  useEffect(() => {
    if (token && ready) open();
  }, [token, ready, open]);

  // Back from a bank's OAuth page: reopen Link with the stored token, on the button that started it.
  useEffect(() => {
    if (!new URLSearchParams(window.location.search).has("oauth_state_id")) return;
    const saved = JSON.parse(sessionStorage.getItem(OAUTH_KEY) ?? "null") as
        { token: string; itemId: string | null } | null;
    if (!saved || saved.itemId !== (itemId ?? null)) return;
    // The URL and sessionStorage exist only after mount, so this state cannot be set during render.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setReturnUri(window.location.href);
    setToken(saved.token);
  }, [itemId]);

  const start = useCallback(async () => {
    setBusy(true);
    try {
      const fresh = await fetchToken();
      sessionStorage.setItem(OAUTH_KEY, JSON.stringify({ token: fresh, itemId: itemId ?? null }));
      setToken(fresh);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not start Plaid Link");
    } finally {
      setBusy(false);
    }
  }, [fetchToken, itemId]);

  return (
    <Button onClick={start} disabled={busy} size="sm" variant={itemId ? "outline" : "default"}>
      {itemId ? null : <Plus className="size-4" />} {busy ? "Working…" : label}
    </Button>
  );
}
