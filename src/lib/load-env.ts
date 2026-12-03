/**
 * Loads the app's secrets for local scripts and the MCP server. On the owner's Mac they live in macOS Keychain under
 * the kc project "personal-finance" (`~/dev/scripts/kc`), so no plaintext env file sits in the checkout. A `.env.local`
 * in the given folder still wins when present (a fresh clone, or a temporary override). Keys already in the
 * environment are never replaced, so `kc run -- ...` and Vercel's own env keep precedence.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { config } from "dotenv";

/**
 * Fills process.env from `<dir>/.env.local`, else from Keychain through `kc run`, which prints its environment
 * NUL-separated to this process only. Leaves the environment as it is when neither source is available.
 */
export function loadEnv(dir = process.cwd()): void {
  const file = join(dir, ".env.local");
  if (existsSync(file)) {
    config({ path: file, quiet: true });
    return;
  }
  const kc = join(homedir(), "dev", "scripts", "kc");
  if (!existsSync(kc)) return;
  const out = execFileSync(kc, ["run", "-p", "personal-finance", "--", "env", "-0"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  });
  for (const kv of out.split("\0")) {
    const i = kv.indexOf("=");
    if (i > 0 && process.env[kv.slice(0, i)] === undefined) process.env[kv.slice(0, i)] = kv.slice(i + 1);
  }
}
