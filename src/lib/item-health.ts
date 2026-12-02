/**
 * Sync health of a bank connection in plain words: why it is broken, a warning a Plaid webhook stored, consent
 * that runs out within 30 days, or a sync that stopped. The Accounts page shows the text next to the bank's chip
 * with its Fix button, and the Home page counts the connections that need attention.
 */
import { longDate } from "@/lib/format";

export interface ItemHealthRow {
  status: string;
  error_code: string | null;
  error_message: string | null;
  consent_expires_at: string | null;
  last_synced_at: string | null;
}

const DAY_MS = 86_400_000;

/** Plain text for Plaid errors whose own message is written for developers. */
const PLAIN: Record<string, string> = {
  ITEM_LOGIN_REQUIRED: "The bank needs you to sign in again. Use Fix.",
  INVALID_CREDENTIALS: "The bank rejected the saved sign-in. Use Fix.",
  ITEM_LOCKED: "The bank locked the sign-in. Unlock it at the bank, then use Fix.",
  INSTITUTION_DOWN: "The bank is not responding. The next sync retries.",
  INSTITUTION_NOT_RESPONDING: "The bank is not responding. The next sync retries.",
  ACCESS_NOT_GRANTED: "The bank shares less than this app needs. Use Fix to grant access.",
};

/**
 * Returns what needs the owner's attention on 1 connection, or null when it is healthy. `fixable` says whether
 * update mode (the Fix button) is the remedy.
 */
export function itemHealth(i: ItemHealthRow, now = Date.now()): { text: string; fixable: boolean } | null {
  if (i.status === "removed") return null;
  if (i.status !== "active" || i.error_code === "NEW_ACCOUNTS_AVAILABLE") {
    const code = i.error_code ?? "";
    const text = PLAIN[code] ?? i.error_message ?? (i.status === "login_required" ? PLAIN.ITEM_LOGIN_REQUIRED! :
      "The last sync failed.");
    return { text, fixable: !code.startsWith("INSTITUTION_") };
  }
  const ends = i.consent_expires_at ? Date.parse(i.consent_expires_at) : NaN;
  if (ends - now < 30 * DAY_MS) {
    const when = longDate(new Date(ends));
    return { text: ends <= now ? `Bank access expired ${when}. Use Fix.` : `Bank access ends ${when}. Use Fix.`,
      fixable: true };
  }
  const synced = i.last_synced_at ? Date.parse(i.last_synced_at) : NaN;
  if (now - synced > 3 * DAY_MS) return { text: `Not synced since ${longDate(new Date(synced))}.`, fixable: false };
  return null;
}
