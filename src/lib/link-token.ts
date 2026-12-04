/**
 * Builds and sends the /link/token/create request for Plaid Link: a new connection, or update mode (Fix) for 1
 * Item. The module is plain (not `server-only`) and takes the Plaid client as an argument, so
 * `scripts/test-reconnect.ts` checks the request with a capturing fake; `/api/plaid/link-token` passes the real one.
 */
import { CountryCode, Products, type LinkTokenCreateRequest, type LinkTokenCreateResponse } from "plaid";
import type { PlaidEnv } from "@/lib/plaid";

/** Read-only products only. Never add auth, transfer, or payment_initiation. */
export const PLAID_PRODUCTS: Products[] = [Products.Transactions];
export const PLAID_OPTIONAL_PRODUCTS: Products[] = [Products.Investments, Products.Liabilities];
export const PLAID_COUNTRY_CODES: CountryCode[] = [CountryCode.Us];

/** The 1 Plaid call Link needs; `PlaidApi` satisfies it. */
export interface LinkClient {
  linkTokenCreate(req: LinkTokenCreateRequest): Promise<{ data: LinkTokenCreateResponse }>;
}

/**
 * Creates a link token and returns it. With `item` (its opened access token and stored error code), the token opens
 * update mode for that Item, with no products and account selection on when the bank reported new accounts. A new
 * Item asks for 2 years of history. In production both register the webhook URL, so a Fix also repoints an Item
 * whose webhook was never set or went stale.
 */
export async function createLinkToken(
  plaid: LinkClient, env: PlaidEnv, siteUrl: string, item?: { accessToken: string; errorCode: string | null },
): Promise<string> {
  const base = {
    user: { client_user_id: "owner" },
    client_name: "personal-finance",
    country_codes: PLAID_COUNTRY_CODES,
    language: "en",
    ...(env === "production" ? { webhook: `${siteUrl}/api/plaid/webhook` } : {}),
    // OAuth institutions (Chase, WF, US Bank) return here. Must be registered in the Plaid dashboard for production.
    ...(env === "production" ? { redirect_uri: `${siteUrl}/accounts` } : {}),
  };
  const req: LinkTokenCreateRequest = item ? {
    ...base,
    access_token: item.accessToken,
    ...(item.errorCode === "NEW_ACCOUNTS_AVAILABLE" ? { update: { account_selection_enabled: true } } : {}),
  } : {
    ...base,
    products: PLAID_PRODUCTS,
    optional_products: PLAID_OPTIONAL_PRODUCTS,
    transactions: { days_requested: 730 },
  };
  const { data } = await plaid.linkTokenCreate(req);
  return data.link_token;
}
