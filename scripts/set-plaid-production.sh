#!/bin/bash
# Switch Plaid to production without the secret ever appearing on screen.
# 1) In dashboard.plaid.com → Developers → Keys, click the copy icon next to the *Production* secret.
# 2) Run this script. It reads the clipboard, stores PLAID_SECRET/PLAID_ENV in Keychain (kc),
#    pushes both to Vercel production, clears the clipboard, and redeploys.
set -euo pipefail
cd "$(dirname "$0")/.."

SECRET="$(pbpaste | tr -d '[:space:]')"
if [[ ! "$SECRET" =~ ^[a-f0-9]{30}$ ]]; then
  echo "Clipboard does not look like a Plaid secret (expected 30 hex chars). Copy the Production secret first." >&2
  exit 1
fi

# Store both keys in Keychain, where loadEnv and `kc run` read them.
printf '%s' "$SECRET" | ~/dev/scripts/kc set PLAID_SECRET -p personal-finance >/dev/null
printf 'production' | ~/dev/scripts/kc set PLAID_ENV -p personal-finance >/dev/null

printf '%s' "$SECRET" | vercel env add PLAID_SECRET production --force >/dev/null
printf 'production' | vercel env add PLAID_ENV production --force >/dev/null
printf '' | pbcopy
unset SECRET

echo "Plaid production secret stored locally and in Vercel. Clipboard cleared. Redeploying…"
vercel redeploy "$(vercel ls personal-finance --prod 2>/dev/null | grep -m1 -o 'https://[^ ]*')" >/dev/null && echo "Redeploy started."
