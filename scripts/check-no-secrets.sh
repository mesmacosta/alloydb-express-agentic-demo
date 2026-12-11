#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="$REPO_ROOT/.env"

# Scan every non-ignored file in the repository for sensitive values loaded from local `.env`
# plus universal credential/billing/private-DNS patterns before committing to a public repository.

node -e '
const fs = require("fs");
const path = require("path");

const repoRoot = process.argv[1];
const envFile = process.argv[2];

function parseEnv(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const raw of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf("=");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("\x27") && val.endsWith("\x27"))) {
      val = val.slice(1, -1);
    }
    if (val) out[key] = val;
  }
  return out;
}

const env = parseEnv(envFile);
const sensitiveLiterals = [
  { label: "GCP_PROJECT_ID", value: env.GCP_PROJECT_ID },
  { label: "GCP_EXPECTED_PROJECT_ID", value: env.GCP_EXPECTED_PROJECT_ID },
  { label: "GCP_EXPECTED_PROJECT_NUMBER", value: env.GCP_EXPECTED_PROJECT_NUMBER },
  { label: "GCP_EXPECTED_ACCOUNT", value: env.GCP_EXPECTED_ACCOUNT },
  { label: "ALLOYDB_CLUSTER_ID", value: env.ALLOYDB_CLUSTER_ID },
  { label: "ALLOYDB_INSTANCE_ID", value: env.ALLOYDB_INSTANCE_ID },
  { label: "DB_PASSWORD", value: env.DB_PASSWORD },
  { label: "BILLING_ACCOUNT_ID", value: env.BILLING_ACCOUNT_ID },
].filter((item) =>
  item.value &&
  item.value.length >= 6 &&
  !item.value.includes("replace-with") &&
  !item.value.includes("your-gcp") &&
  item.value !== "my-express-cluster" &&
  item.value !== "my-express-primary"
);

const excludedDirs = new Set([
  ".git",
  "node_modules",
  ".terraform",
  "bin",
  ".local",
  ".venv",
  "__pycache__",
  ".pytest_cache",
  ".ruff_cache",
]);
const excludedFilePatterns = [
  /^\.env$/,
  /^\.env\..+$/,
  /\.tfvars(\.json)?$/,
  /\.tfstate(\..+)?$/,
  /\.terraform\.lock\.hcl$/,
  /\.py[cod]$/,
];

function isExcludedRel(relPath) {
  const base = path.basename(relPath);
  if (base === ".env.example") return false;
  return excludedFilePatterns.some((re) => re.test(base));
}

function collectFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (excludedDirs.has(entry.name) || entry.name.endsWith(".egg-info")) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(repoRoot, full);
    if (entry.isDirectory()) {
      files.push(...collectFiles(full));
    } else if (entry.isFile() && !isExcludedRel(rel)) {
      files.push({ full, rel });
    }
  }
  return files;
}

function isBinaryBuffer(buf) {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

const regexDetectors = [
  { label: "GCP billing account ID", re: /\b0[0-9A-F]{5}-[0-9A-F]{6}-[0-9A-F]{6}\b/i },
  { label: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { label: "Google OAuth token", re: /\bya29\.[0-9A-Za-z_-]{20,}\b/ },
  { label: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { label: "Private key PEM block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: "GCP SA private_key_id", re: /"private_key_id"\s*:\s*"[0-9a-f]{20,}"/ },
  {
    label: "AlloyDB Express instance Public DNS UUID",
    re: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9-]+\.alloydb\.s\.cloud\.goog/i,
  },
];

function decodeSvgEntities(text) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "\x27")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/\u00a0/g, " ");
}

function scanLines(rel, lines) {
  lines.forEach((line, idx) => {
    for (const item of sensitiveLiterals) {
      if (line.includes(item.value)) {
        findings.push(`${rel}:${idx + 1}: matched sensitive ${item.label}`);
      }
    }
    for (const detector of regexDetectors) {
      if (detector.re.test(line)) {
        findings.push(`${rel}:${idx + 1}: matched ${detector.label}`);
      }
    }
  });
}

const findings = [];
const candidates = collectFiles(repoRoot);

for (const { full, rel } of candidates) {
  const buf = fs.readFileSync(full);
  if (isBinaryBuffer(buf)) continue;
  const rawText = buf.toString("utf8");
  scanLines(rel, rawText.split(/\r?\n/));

  if (rel.toLowerCase().endsWith(".svg")) {
    const stripped = decodeSvgEntities(rawText.replace(/<[^>]+>/g, ""));
    scanLines(`${rel} (svg-text)`, stripped.split(/\r?\n/));
  }
}

if (findings.length > 0) {
  console.error("SECRET/PROJECT LEAK CHECK FAILED:");
  for (const f of findings) console.error("  - " + f);
  process.exit(1);
}

console.log(`check-no-secrets: clean (${candidates.length} tracked/candidate files scanned, 0 leaks).`);
' "$REPO_ROOT" "$ENV_FILE"
