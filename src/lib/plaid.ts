import "server-only";

import { Configuration, PlaidApi, PlaidEnvironments } from "plaid";

export type PlaidEnv = "sandbox" | "production";

export function plaidEnv(): PlaidEnv {
  return process.env.PLAID_ENV === "production" ? "production" : "sandbox";
}

let cached: PlaidApi | null = null;

export function plaidClient(): PlaidApi {
  if (cached) return cached;
  const clientId = process.env.PLAID_CLIENT_ID;
  const secret = process.env.PLAID_SECRET;
  if (!clientId || !secret) throw new Error("PLAID_CLIENT_ID / PLAID_SECRET missing");
  const config = new Configuration({
    basePath: PlaidEnvironments[plaidEnv()],
    baseOptions: {
      timeout: 30000,
      headers: {
        "PLAID-CLIENT-ID": clientId,
        "PLAID-SECRET": secret,
        "Plaid-Version": "2020-09-14",
      },
    },
  });
  cached = new PlaidApi(config);
  return cached;
}

/** The country list also opens new Links in `@/lib/link-token`, where the read-only product list lives. */
export { PLAID_COUNTRY_CODES } from "@/lib/link-token";
