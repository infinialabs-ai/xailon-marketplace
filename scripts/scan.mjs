#!/usr/bin/env node
// Scans every catalog item with NVIDIA SkillSpector (https://github.com/NVIDIA/SkillSpector)
// and records the verdicts in catalog/scans/skillspector.json.
//
//   node scripts/scan.mjs [--jobs 8] [--force] [name ...]
//
// Each item is scanned exactly as Xailon installs it: a local plugin folder, or the
// pinned commit of an upstream repository read from git objects. A result is stored
// with a digest of the files it covered (see contentDigest in catalog.mjs); the build
// shows an item as "Scanned and clear by NVIDIA SkillSpector" only while that digest
// still matches and SkillSpector's recommendation was SAFE. Unchanged items are not
// scanned again unless --force is given or the SkillSpector version changed.
// Static analysis only (--no-llm), so results are reproducible without an LLM key.

import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { contentDigest, loadCatalogEntries, sourceTree } from "./catalog.mjs";

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RESULTS = path.join(ROOT, "catalog", "scans", "skillspector.json");
const WORK = path.join(ROOT, ".cache", "scan");

const argv = process.argv.slice(2);
const force = argv.includes("--force");
const jobsAt = argv.indexOf("--jobs");
const jobs = jobsAt >= 0 ? Number(argv[jobsAt + 1]) : Math.max(2, Math.min(8, os.cpus().length - 2));
const only = new Set(argv.filter((a, i) => !a.startsWith("--") && argv[i - 1] !== "--jobs"));

let version;
try {
  version = execFileSync("skillspector", ["--version"], { encoding: "utf8" }).match(/v?(\d+\.\d+\.\d+)/)[1];
} catch {
  console.error("skillspector is not on PATH. Install it with:\n  uv tool install --python 3.13 git+https://github.com/NVIDIA/SkillSpector.git");
  process.exit(2);
}

const results = fs.existsSync(RESULTS) ? JSON.parse(fs.readFileSync(RESULTS, "utf8")) : {};
const entries = loadCatalogEntries().filter((e) => !only.size || only.has(e.name));
fs.mkdirSync(WORK, { recursive: true });

// Writes the item's files into a scratch folder, with executable bits kept.
function materialize(name, tree) {
  const dir = path.join(WORK, name);
  fs.rmSync(dir, { recursive: true, force: true });
  for (const file of tree.files) {
    if (file.submodule) continue;
    const full = path.join(dir, file.path);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, tree.readBuffer(file.path) ?? "");
    if (file.executable) fs.chmodSync(full, 0o755);
  }
  return dir;
}

async function scanOne(entry) {
  const tree = sourceTree(entry.source);
  const digest = contentDigest(tree);
  const previous = results[entry.name];
  // Flagged results from before findings were recorded are scanned again to fill them in.
  const complete = previous?.recommendation === "SAFE" || Array.isArray(previous?.findings);
  if (!force && previous?.digest === digest && previous?.version === version && complete) return "cached";
  const dir = materialize(entry.name, tree);
  const out = path.join(WORK, `${entry.name}.json`);
  try {
    await run("skillspector", ["scan", dir, "--no-llm", "--format", "json", "--output", out], {
      timeout: 600_000,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, NO_COLOR: "1" },
    });
  } catch (error) {
    // SkillSpector exits non-zero when it finds risk; the report is still written.
    if (!fs.existsSync(out)) {
      results[entry.name] = { version, digest, at: today(), recommendation: "ERROR", error: String(error.message).split("\n")[0].slice(0, 200) };
      return "error";
    }
  }
  const report = JSON.parse(fs.readFileSync(out, "utf8"));
  const risk = report.risk_assessment ?? {};
  const issues = report.issues ?? [];
  results[entry.name] = {
    version,
    mode: "static",
    digest,
    at: today(),
    recommendation: risk.recommendation ?? "CAUTION",
    score: risk.score ?? null,
    severity: risk.severity ?? null,
    max_issue_severity: risk.max_issue_severity ?? null,
    coverage: report.analysis_completeness?.status ?? null,
    issues: issues.length,
    rules: [...new Set(issues.map((i) => i.rule_id ?? i.id).filter(Boolean))].sort().slice(0, 12),
    findings: topFindings(issues),
  };
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(out, { force: true });
  return results[entry.name].recommendation;
}

const SEVERITY = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1, INFO: 0 };
const clip = (text, n) => {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// The most severe finding of each rule, at most six, for the item's risk notice.
function topFindings(issues) {
  const byRule = new Map();
  for (const issue of issues) {
    const id = issue.rule_id ?? issue.id;
    if (!id) continue;
    const current = byRule.get(id);
    if (!current || (SEVERITY[issue.severity] ?? 0) > (SEVERITY[current.severity] ?? 0)) byRule.set(id, issue);
  }
  return [...byRule.values()]
    .sort((a, b) => (SEVERITY[b.severity] ?? 0) - (SEVERITY[a.severity] ?? 0) || (b.confidence ?? 0) - (a.confidence ?? 0))
    .slice(0, 6)
    .map((issue) => ({
      id: issue.rule_id ?? issue.id,
      category: clip(issue.category, 60),
      severity: issue.severity ?? null,
      pattern: clip(issue.pattern, 140),
      explanation: clip(issue.explanation, 260),
      file: issue.location?.file ?? null,
      line: issue.location?.start_line ?? null,
    }));
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function save() {
  const known = new Set(loadCatalogEntries().map((e) => e.name));
  const sorted = Object.fromEntries(Object.keys(results).filter((k) => known.has(k)).sort().map((k) => [k, results[k]]));
  fs.mkdirSync(path.dirname(RESULTS), { recursive: true });
  fs.writeFileSync(RESULTS, `${JSON.stringify(sorted, null, 2)}\n`);
}

const tally = {};
let done = 0;
let next = 0;
async function worker() {
  while (next < entries.length) {
    const entry = entries[next++];
    let outcome;
    try {
      outcome = await scanOne(entry);
    } catch (error) {
      outcome = "error";
      console.error(`${entry.name}: ${error.message.split("\n")[0]}`);
    }
    tally[outcome] = (tally[outcome] ?? 0) + 1;
    if (++done % 50 === 0) {
      save();
      console.log(`${done}/${entries.length} ${JSON.stringify(tally)}`);
    }
  }
}
await Promise.all(Array.from({ length: jobs }, worker));
save();
console.log(`Scanned ${entries.length} items with SkillSpector ${version}: ${JSON.stringify(tally)}`);
