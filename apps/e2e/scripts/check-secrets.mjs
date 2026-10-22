// Fails when a known credential appears in anything a run leaves behind (test-results/, playwright-report/, .run logs).
// Secrets: passwords of the stage databases from .env (same sourcing as the suite) and the per-run user passwords.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const e2e = path.resolve(here, "..");
const root = path.resolve(e2e, "../..");
const secrets = new Set();

const envFile = path.join(root, ".env");
if (existsSync(envFile)) {
  const out = spawnSync("bash", ["-c", 'set -a; . "$1" >/dev/null 2>&1; env -0', "bash", envFile], { encoding: "utf8", env: {} }).stdout ?? "";
  for (const entry of out.split("\0")) {
    const eq = entry.indexOf("=");
    const name = entry.slice(0, eq);
    const value = entry.slice(eq + 1);
    if (!/^(DATABASE_URL|GPTDBA_TEST_\w+_URL|PGPASSWORD|OPENAI_API_KEY|GPTDBA_MASTER_KEY)$/.test(name) || !value) continue;
    if (name === "PGPASSWORD" || name === "OPENAI_API_KEY" || name === "GPTDBA_MASTER_KEY") secrets.add(value);
    else {
      try {
        const u = new URL(value);
        if (u.password) {
          secrets.add(decodeURIComponent(u.password));
          secrets.add(u.password);
        }
      } catch {
        /* not a URL */
      }
    }
  }
}
const run = path.join(e2e, ".run", "secrets.json");
if (existsSync(run)) {
  for (const v of JSON.parse(readFileSync(run, "utf8"))) secrets.add(v);
}
const needles = [...secrets].filter((s) => s.length >= 6).flatMap((s) => [s, encodeURIComponent(s)]);
if (needles.length === 0) {
  console.error("check-secrets: no secrets to look for (is .env present?)");
  process.exit(1);
}

const hits = [];
function walk(dir) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) walk(file);
    else if (file !== run) {
      const data = readFileSync(file);
      const text = data.toString("latin1");
      for (const n of needles) if (text.includes(Buffer.from(n, "utf8").toString("latin1"))) hits.push(path.relative(e2e, file));
    }
  }
}
for (const d of ["test-results", "playwright-report", ".run"]) walk(path.join(e2e, d));
rmSync(run, { force: true });
if (hits.length > 0) {
  console.error(`check-secrets: a known credential was found in: ${[...new Set(hits)].join(", ")}`);
  process.exit(1);
}
console.log(`check-secrets: ${needles.length} values, none found in test-results/, playwright-report/, .run/`);
