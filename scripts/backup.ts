/**
 * Local daily backup of the database, since Supabase Free keeps none. Every public table named in
 * `supabase/migrations/*.sql` is read through the service-role client, 1,000 rows a page in primary-key order, and
 * written as 1 gzip JSON file to ~/dev/backups/personal-finance/YYYY-MM-DD.json.gz (file mode 600, directory 700).
 * The newest 30 files are kept. Only table names and row counts are printed. The file holds the owner's real
 * transactions, so it never leaves this Mac. `plaid_items.access_token` is stored sealed (AES-256-GCM, see
 * `src/lib/crypto.ts`), so the file holds no usable bank token without TOKEN_ENC_KEY, which it does not contain.
 * Rows are read with offset paging and no snapshot, so a webhook sync during the run can shift a page; the counts
 * that `--verify` prints show it, and the next day's file is whole again. Run it from the repo root.
 * Usage: npm run backup                (writes today's file)
 *        npm run backup -- --verify    (reopens the newest file and compares its row counts with the live tables)
 */
import { config } from "dotenv";
import { createClient } from "@supabase/supabase-js";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

config({ path: ".env.local", quiet: true });

const DIR = join(homedir(), "dev", "backups", "personal-finance");
const KEEP = 30;
const PAGE = 1000;
const FILE_RE = /^\d{4}-\d{2}-\d{2}\.json\.gz$/;

interface Backup {
  created_at: string;
  tables: Record<string, Record<string, unknown>[]>;
}

const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false } });

/**
 * Reads every `create table` in the migrations with its primary-key columns, so a table added by a later
 * migration is backed up without editing this list. Fails when a table has no primary key to page by.
 */
function tables(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const dir = "supabase/migrations";
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) {
    const sql = readFileSync(join(dir, f), "utf8");
    for (const m of sql.matchAll(/create table if not exists (\w+) \(([\s\S]*?)\n\);/gi)) {
      const [, name, body] = m as unknown as [string, string, string];
      const composite = /primary key \(([^)]+)\)/i.exec(body)?.[1];
      const inline = /^\s*(\w+)\s[^\n]*primary key/im.exec(body)?.[1];
      const pk = composite ? composite.split(",").map((c) => c.trim()) : inline ? [inline] : [];
      if (!pk.length) throw new Error(`${name}: no primary key found`);
      out.set(name, pk);
    }
    for (const m of sql.matchAll(/drop table if exists (\w+)/gi)) out.delete(m[1]!);
  }
  return out;
}

/** Reopens the newest backup and compares each table's row count with the live table; exits 1 on a mismatch. */
async function verify() {
  const newest = readdirSync(DIR).filter((n) => FILE_RE.test(n)).sort().at(-1);
  if (!newest) throw new Error(`no backup in ${DIR}`);
  const b = JSON.parse(gunzipSync(readFileSync(join(DIR, newest))).toString("utf8")) as Backup;
  let bad = 0;
  for (const name of tables().keys()) {
    const { count: live, error } = await db.from(name).select("*", { count: "exact", head: true });
    if (error) throw new Error(`${name}: ${error.message}`);
    const file = b.tables[name]?.length;
    const same = file === live;
    if (!same) bad++;
    process.stdout.write(`${same ? "ok  " : "DIFF"} ${name} file ${file ?? "missing"} live ${live}\n`);
  }
  process.stdout.write(`${newest} from ${b.created_at}: ${bad ? `${bad} tables differ` : "all counts match"}\n`);
  if (bad) process.exit(1);
}

/** Pages every table into memory, writes today's gzip file atomically, then prunes old files. */
async function backup() {
  const b: Backup = { created_at: new Date().toISOString(), tables: {} };
  for (const [name, pk] of tables()) {
    const rows: Record<string, unknown>[] = [];
    for (let from = 0; ; from += PAGE) {
      let q = db.from(name).select("*");
      for (const c of pk) q = q.order(c, { ascending: true });
      const { data, error } = await q.range(from, from + PAGE - 1);
      if (error) throw new Error(`${name}: ${error.message}`);
      rows.push(...(data as Record<string, unknown>[]));
      if (data.length < PAGE) break;
    }
    b.tables[name] = rows;
    process.stdout.write(`${name} ${rows.length}\n`);
  }

  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  chmodSync(DIR, 0o700);
  const file = join(DIR, `${new Date().toLocaleDateString("en-CA")}.json.gz`), tmp = `${file}.tmp`;
  writeFileSync(tmp, gzipSync(JSON.stringify(b)), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  const old = readdirSync(DIR).filter((n) => FILE_RE.test(n)).sort().slice(0, -KEEP);
  for (const n of old) rmSync(join(DIR, n));
  process.stdout.write(`wrote ${file}, pruned ${old.length}\n`);
}

(process.argv.includes("--verify") ? verify() : backup()).catch((e) => {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
