#!/usr/bin/env node
/**
 * One-command Cloudflare deploy (Workers Free): static pages + the API Worker, always built from wrangler.jsonc.
 *
 *   npm run deploy              # build, check, migrate D1, deploy
 *   npm run deploy -- --dry-run # everything except the D1 migration and the upload
 *   npm run deploy -- --dry-run --config wrangler.fork.jsonc   # build against another config (fork rehearsal)
 *
 * Steps:
 *   1. Read `vars` from wrangler.jsonc and build the static pages (next build → out/) with exactly those NEXT_PUBLIC_*
 *      values, so the pages and the API always agree (the hub address is baked into the pages at build time).
 *   2. Bundle the Worker (wrangler --dry-run) and run scripts/check-prod-bundle.mjs over out/ and the Worker bundle.
 *   3. Apply D1 migrations (web/migrations) to the remote database.
 *   4. wrangler deploy, with APP_COMMIT set to the current git SHA (shown by /api/health).
 *
 * Wrangler must be logged in to the Cloudflare account that owns the Worker (see docs/DEPLOY.md).
 */
import { execSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dryRun = process.argv.includes("--dry-run");
const configIdx = process.argv.indexOf("--config");
const configFile = configIdx >= 0 ? process.argv[configIdx + 1] : "wrangler.jsonc";
const cfgFlag = configFile === "wrangler.jsonc" ? "" : ` -c ${JSON.stringify(configFile)}`;

/** Drops // and /* *\/ comments outside strings, then trailing commas, so JSON.parse can read wrangler.jsonc. */
export function parseJsonc(text) {
  let out = "";
  for (let i = 0, inStr = false; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === "\\") out += text[++i];
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const wrangler = parseJsonc(readFileSync(configFile, "utf8"));
const vars = wrangler.vars ?? {};
if (vars.NEXT_PUBLIC_CHAIN_MODE !== "mainnet") {
  console.error("cf-deploy: wrangler.jsonc vars must set NEXT_PUBLIC_CHAIN_MODE=mainnet");
  process.exit(2);
}

// Only the NEXT_PUBLIC_* values from wrangler.jsonc reach the page build. Secrets never do.
const buildEnv = { ...process.env };
for (const k of Object.keys(buildEnv)) if (k.startsWith("NEXT_PUBLIC_")) delete buildEnv[k];
for (const [k, v] of Object.entries(vars)) if (k.startsWith("NEXT_PUBLIC_")) buildEnv[k] = String(v);
let commit = "local";
try {
  commit = execSync("git rev-parse --short=12 HEAD", { encoding: "utf8" }).trim();
} catch {
  /* not a git checkout: /api/health reports "local" */
}
buildEnv.APP_COMMIT = commit;

const run = (cmd) => execSync(cmd, { stdio: "inherit", env: buildEnv });

console.log(`cf-deploy: building pages (hub ${vars.NEXT_PUBLIC_HUB_ADDRESS || "not set: direct wallet payments only"}, commit ${commit})`);
rmSync("out", { recursive: true, force: true });
run("npx next build");

const workerOut = mkdtempSync(path.join(tmpdir(), "ap-worker-"));
run(`npx wrangler deploy --dry-run --outdir ${JSON.stringify(workerOut)}${cfgFlag}`);
run(`node scripts/check-prod-bundle.mjs out ${JSON.stringify(workerOut)}`);
rmSync(workerOut, { recursive: true, force: true });

if (dryRun) {
  console.log("cf-deploy: --dry-run, stopping before the D1 migration and the upload.");
  process.exit(0);
}

const dbName = wrangler.d1_databases?.[0]?.database_name ?? "anchorium-pulse";
run(`npx wrangler d1 migrations apply ${dbName} --remote${cfgFlag}`);
run(`npx wrangler deploy --var APP_COMMIT:${commit}${cfgFlag}`);
