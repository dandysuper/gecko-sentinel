#!/usr/bin/env bash
# Write <app-dir>/app-config.json (AppSail runtime config) with env vars read from a local
# secrets env file. Output is chmod 600 and must never be committed.
# Usage: write-config.sh <app-dir> <secrets-env-file> <public-base-url>
set -euo pipefail
APP="${1:?app dir}"; ENVF="${2:?env file}"; PUBLIC="${3:-}"
node - "$APP" "$ENVF" "$PUBLIC" <<'JS'
const fs = require("fs");
const [app, envf, pub] = process.argv.slice(2);
const env = {};
for (const l of fs.readFileSync(envf, "utf8").split("\n")) {
  const m = l.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
}
const keep = ["COINGECKO_PRO_API_KEY", "LLM_API_KEY", "LLM_BASE_URL", "LLM_MODEL", "EDGE_SECRET", "ASSET_VERSION"];
const vars = { TRUST_PROXY: "1", DAILY_UPSTREAM_CAP: "3000", NODE_ENV: "production" };
for (const k of keep) if (env[k]) vars[k] = env[k];
if (pub) vars.PUBLIC_BASE_URL = pub;
const cfg = { command: "node dist/server/index.js", build_path: ".", stack: "node22", env_variables: vars, memory: 256, scripts: {} };
fs.writeFileSync(app + "/app-config.json", JSON.stringify(cfg, null, 2), { mode: 0o600 });
console.log("wrote app-config.json with keys:", Object.keys(vars).join(", "));
JS
