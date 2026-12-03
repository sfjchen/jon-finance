import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

/** Pins the workspace root here, so Next never adopts a lockfile from a parent folder. */
const root = dirname(fileURLToPath(import.meta.url));

const nextConfig: NextConfig = {
  turbopack: { root },
  // keeps `next dev` from appending its own agent notes to CLAUDE.md
  agentRules: false,
};

export default nextConfig;
