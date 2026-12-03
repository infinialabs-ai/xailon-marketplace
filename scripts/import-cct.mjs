#!/usr/bin/env node
// Converts the components of davila7/claude-code-templates into Xailon marketplace items.
//
//   node scripts/import-cct.mjs <checkout-of-claude-code-templates> [--offline]
//
// Re-running replaces every item an earlier run wrote (catalog entries carrying
// `origin: claude-code-templates` and their plugins/ folders) and leaves the rest of the
// catalog alone. Writes a report of what was converted and what was skipped, and why,
// to catalog/imports/claude-code-templates.md.
//
// How each upstream kind becomes a Xailon plugin:
//   skills/<cat>/<name>/     skill item pinned to the upstream folder at the checkout's commit
//   agents/<cat>/<name>.md   plugin with agents/<name>.md and the same instructions as a skill
//   commands/<cat>/<name>.md plugin with commands/<name>.md
//   hooks/<cat>/<name>.json  plugin with hooks/hooks.json run through a Claude Code input shim
//   mcps/<cat>/<name>.json   mcp item with .mcp.json, every package pinned, secrets as ${VAR}
//   loops/<cat>/<name>.md    skill item
//   plugins/<cat>/<name>/source.json   plugin item pinned to the repository it names
// mods (Claude Code function-hook modules), settings (Claude Code settings.json) and
// sandbox (Claude Code launchers) have no Xailon equivalent and are reported as skipped.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { sourceTree } from "./catalog.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "claude-code-templates";
const UPSTREAM_REPO = "https://github.com/davila7/claude-code-templates";
const UPSTREAM_GIT = `${UPSTREAM_REPO}.git`;
const REVIEWER = "claude-code-templates-import";
const TODAY = new Date().toISOString().slice(0, 10);
const LICENSES = new Set(["Apache-2.0", "MIT", "Apache-2.0 OR MIT", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MPL-2.0"]);
const PIN_CACHE = path.join(ROOT, ".cache", "cct-pins.json");

const [checkout, ...flags] = process.argv.slice(2);
if (!checkout) {
  console.error("usage: import-cct.mjs <checkout-of-claude-code-templates> [--offline]");
  process.exit(2);
}
const OFFLINE = flags.includes("--offline");
const UP = path.resolve(checkout);
const COMP = path.join(UP, "cli-tool", "components");
const SHA = execFileSync("git", ["rev-parse", "HEAD"], { cwd: UP, encoding: "utf8" }).trim();
const UPSTREAM_LICENSE = fs.readFileSync(path.join(UP, "LICENSE"), "utf8");

const report = { converted: {}, skipped: [] };
const skip = (kind, id, reason) => report.skipped.push({ kind, id, reason });
const count = (kind) => (report.converted[kind] = (report.converted[kind] ?? 0) + 1);

// ---------------------------------------------------------------- helpers

function rel(p) {
  return path.relative(UP, p).split(path.sep).join("/");
}

function walk(dir, pred, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const item of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) walk(full, pred, out);
    else if (pred(full)) out.push(full);
  }
  return out;
}

// Frontmatter as Claude Code reads it: strict YAML first, then `key: value` lines.
function splitFrontmatter(text) {
  const m = text.match(/^﻿?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { data: {}, body: text, raw: null, strict: true };
  let data;
  let strict = true;
  try {
    data = YAML.parse(m[1]);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not a mapping");
  } catch {
    strict = false;
    data = {};
    let key = null;
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^([A-Za-z0-9_-]+):\s?(.*)$/);
      if (kv) {
        key = kv[1];
        data[key] = kv[2].replace(/^["']|["']$/g, "");
      } else if (key && /^\s+/.test(line)) {
        data[key] = `${data[key]} ${line.trim()}`.trim();
      }
    }
  }
  return { data, body: m[2], raw: m[1], strict };
}

function frontmatter(data, body) {
  const doc = YAML.stringify(data, { lineWidth: 0 }).trimEnd();
  return `---\n${doc}\n---\n\n${body.replace(/^\s+/, "")}`;
}

function slug(s) {
  return String(s)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 64)
    .replace(/[-._]+$/g, "");
}

const ACRONYMS = new Set(
  "ai api apis aws gcp ui ux mcp sql nosql ci cd seo llm llms pdf csv json yaml xml html css js ts jsx tsx rest grpc graphql sdk cli tdd bdd e2e qa ios sso oauth jwt k8s gpu cpu ml nlp rag dns cdn sre devops vpc iam id url http https ssh db rds ec2 s3 gcs ab adr erp crm hr kpi okr pr prs svg png ocr tts stt aso b2b b2c saas ide vm sms".split(" "),
);
function titleOf(name) {
  return name
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => (ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)))
    .join(" ")
    .slice(0, 80);
}

function cleanDescription(desc) {
  let d = String(desc ?? "")
    .replace(/\\n/g, "\n")
    .replace(/\\"/g, '"');
  d = d.split(/<example>|\n\s*\n|Examples?:\s*\n/i)[0];
  return d.replace(/\s+/g, " ").trim();
}

function summaryOf(desc, fallback) {
  let d = cleanDescription(desc) || fallback;
  if (d.length <= 160) return d;
  const sentence = d.match(/^(.{40,159}?[.!?])\s/);
  if (sentence) return sentence[1];
  d = d.slice(0, 157);
  return `${d.slice(0, d.lastIndexOf(" ") > 100 ? d.lastIndexOf(" ") : 157).replace(/[,;:\s]+$/, "")}…`;
}

function tagsOf(...lists) {
  const out = [];
  for (const t of lists.flat()) {
    const tag = slug(String(t ?? "")).slice(0, 32);
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out.slice(0, 6);
}

// Upstream folder -> a catalog category, reusing the categories already on the page.
const CATEGORY = {
  accessibility: "design", "ai-specialists": "ai", "data-ai": "ai", "ai-research": "ai", "ai-maestro": "ai",
  "api-graphql": "dev-tools", "blockchain-web3": "dev-tools", "business-marketing": "marketing", marketing: "marketing",
  database: "data", "deep-research-team": "research", research: "research", deepresearch: "research",
  "development-team": "dev-tools", "development-tools": "dev-tools", development: "dev-tools", devtools: "dev-tools",
  "devops-infrastructure": "infra", deployment: "infra", azure: "infra", "nextjs-vercel": "web", svelte: "web",
  documentation: "docs", "expert-advisors": "business", "ffmpeg-clip-team": "content", finance: "finance",
  "game-development": "games", git: "dev-tools", "git-workflow": "dev-tools", "mcp-dev-team": "dev-tools",
  modernization: "dev-tools", "obsidian-ops-team": "productivity", "ocr-extraction-team": "content",
  "performance-testing": "testing", performance: "observability", "podcast-creator-team": "content",
  "programming-languages": "dev-tools", realtime: "dev-tools", security: "security", "ui-analysis": "design",
  "web-tools": "web", analysis: "data", automation: "operations", design: "design", doordash: "dev-tools",
  "google-workspace": "productivity", orchestration: "operations", "project-management": "project-management",
  setup: "dev-tools", simulation: "business", sync: "operations", team: "team", testing: "testing",
  utilities: "dev-tools", monitoring: "observability", "post-tool": "dev-tools", "pre-tool": "dev-tools",
  "quality-gates": "testing", agriculture: "data", audio: "content", browser_automation: "browser",
  deepgraph: "dev-tools", filesystem: "files", integration: "operations", productivity: "productivity",
  travel: "personal", web: "web", "web-data": "web", analytics: "data", career: "personal",
  "creative-design": "design", curviate: "marketing", "design-to-code": "design", "document-processing": "docs",
  "enterprise-communication": "communication", "gmod-addon-maker": "games", media: "content",
  "open-banking-io": "finance", operations: "operations", pocketbase: "data", railway: "infra", sap: "erp",
  scientific: "research", sentry: "observability", "soft-eng-skills": "dev-tools", sports: "personal",
  video: "content", "web-development": "web", "workflow-automation": "operations", engineering: "dev-tools",
  evaluation: "testing", quality: "testing",
};
const categoryOf = (folder) => CATEGORY[folder] ?? (slug(folder) || "dev-tools");

// License of a folder of upstream files: its own LICENSE file, then frontmatter, then the repo's MIT.
function classifyLicenseText(text) {
  if (/all rights reserved|proprietary|source[- ]available/i.test(text) && !/permission is hereby granted/i.test(text)) return "Proprietary";
  if (/Apache License/i.test(text) && /Version 2\.0/i.test(text)) return "Apache-2.0";
  if (/Permission is hereby granted, free of charge/i.test(text)) return "MIT";
  if (/Mozilla Public License,? (?:Version|v\.?) ?2\.0/i.test(text)) return "MPL-2.0";
  if (/Redistribution and use in source and binary forms/i.test(text))
    return /Neither the name/i.test(text) ? "BSD-3-Clause" : "BSD-2-Clause";
  if (/Permission to use, copy, modify, and\/or distribute/i.test(text)) return "ISC";
  if (/GNU (?:Affero |Lesser )?General Public License/i.test(text)) return "GPL";
  if (/Creative Commons/i.test(text)) return "CC";
  return null;
}
function normalizeSpdx(value) {
  const v = String(value ?? "").trim();
  const map = { mit: "MIT", "apache-2.0": "Apache-2.0", "apache 2.0": "Apache-2.0", "apache-2": "Apache-2.0", apache2: "Apache-2.0",
    "bsd-3-clause": "BSD-3-Clause", "bsd-2-clause": "BSD-2-Clause", isc: "ISC", "mpl-2.0": "MPL-2.0",
    "apache-2.0 or mit": "Apache-2.0 OR MIT", "mit or apache-2.0": "Apache-2.0 OR MIT" };
  return map[v.toLowerCase()] ?? v;
}
function folderLicense(dir, fmLicense) {
  const files = fs.readdirSync(dir).filter((f) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(f));
  for (const f of files) {
    const kind = classifyLicenseText(fs.readFileSync(path.join(dir, f), "utf8"));
    if (kind) return { license: kind, from: f };
  }
  if (fmLicense) {
    const spdx = normalizeSpdx(fmLicense);
    if (LICENSES.has(spdx)) return { license: spdx, from: "frontmatter" };
    if (/proprietary/i.test(spdx)) return { license: "Proprietary", from: "frontmatter" };
    if (!/LICENSE/i.test(spdx)) return { license: spdx, from: "frontmatter" };
  }
  return { license: "MIT", from: "repository" };
}

// ---------------------------------------------------------------- names

const taken = new Map(); // name -> where
function loadExisting() {
  for (const dir of ["mcp", "skills", "recipes", "mods", "plugins"]) {
    const folder = path.join(ROOT, "catalog", dir);
    if (!fs.existsSync(folder)) continue;
    for (const file of fs.readdirSync(folder)) {
      if (!file.endsWith(".yaml")) continue;
      const entry = YAML.parse(fs.readFileSync(path.join(folder, file), "utf8"));
      if (entry?.origin === ORIGIN) {
        fs.rmSync(path.join(folder, file));
        if (typeof entry.source === "string") fs.rmSync(path.join(ROOT, entry.source), { recursive: true, force: true });
        continue;
      }
      taken.set(entry.name, `catalog/${dir}/${file}`);
    }
  }
  // Folders under plugins/ that no catalog entry owns are left alone but still reserve their name.
  for (const folder of fs.readdirSync(path.join(ROOT, "plugins"))) if (!taken.has(folder)) taken.set(folder, `plugins/${folder}`);
}
function claim(base, suffixes, where) {
  const b = slug(base) || "item";
  const candidates = [b, ...suffixes.map((s) => slug(`${b}-${s}`))];
  for (const c of candidates) if (c && !taken.has(c)) return taken.set(c, where), c;
  for (let i = 2; ; i++) {
    const c = slug(`${candidates.at(-1)}-${i}`);
    if (!taken.has(c)) return taken.set(c, where), c;
  }
}

// ---------------------------------------------------------------- output

const entries = []; // { dir, entry }
const rankNext = {};
function nextRank(kindDir) {
  if (rankNext[kindDir] === undefined) {
    let max = 0;
    const folder = path.join(ROOT, "catalog", kindDir);
    if (fs.existsSync(folder))
      for (const f of fs.readdirSync(folder))
        if (f.endsWith(".yaml")) max = Math.max(max, YAML.parse(fs.readFileSync(path.join(folder, f), "utf8"))?.rank ?? 0);
    rankNext[kindDir] = max + 1;
  }
  return rankNext[kindDir]++;
}
function addEntry(kindDir, entry) {
  const ordered = {
    name: entry.name, kind: entry.kind, title: entry.title, summary: entry.summary, category: entry.category,
    tags: entry.tags, source: entry.source, license: entry.license, upstream: entry.upstream,
    ...(entry.official !== undefined ? { official: entry.official } : {}),
    rank: nextRank(kindDir), featured: false,
    ...(entry.env && Object.keys(entry.env).length ? { env: entry.env } : {}),
    ...(entry.notes ? { notes: entry.notes.slice(0, 400) } : {}),
    origin: ORIGIN,
    reviewed: { by: REVIEWER, at: TODAY },
  };
  entries.push({ kindDir, entry: ordered });
}
function writePlugin(name, files) {
  const dir = path.join(ROOT, "plugins", name);
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [file, content] of Object.entries(files)) {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (content && typeof content === "object" && "copy" in content) {
      fs.copyFileSync(content.copy, full);
      fs.chmodSync(full, content.executable ? 0o755 : 0o644);
    } else {
      fs.writeFileSync(full, content);
      fs.chmodSync(full, 0o644);
    }
  }
}
function manifest(name, description) {
  return `${JSON.stringify({ name, version: "1.0.0", description: description.replace(/[.…]$/, "") }, null, 2)}\n`;
}
function notice(name, kindLabel, upstreamPath, changes) {
  return `${name}: a Xailon ${kindLabel} from the Xailon Marketplace.

Derived from "${upstreamPath}" in davila7/claude-code-templates
(${UPSTREAM_REPO}/tree/${SHA}/${upstreamPath}),
licensed under the MIT License (see LICENSE).

Changes: ${changes}
`;
}
const treeUrl = (p) => `${UPSTREAM_REPO}/tree/${SHA}/${p}`;
const blobUrl = (p) => `${UPSTREAM_REPO}/blob/${SHA}/${p}`;

// ---------------------------------------------------------------- tools

// Claude Code tool names -> Xailon's (same table as Xailon's Claude Code hook import).
const TOOL_NAMES = {
  Bash: ["shell"], Read: ["read"], Write: ["write", "apply_patch"], Edit: ["edit", "apply_patch"],
  MultiEdit: ["edit", "apply_patch"], Glob: ["glob"], Grep: ["grep"], LS: ["tree"], WebFetch: ["web_fetch"],
  WebSearch: ["web_search"], Task: ["delegate"], Agent: ["delegate"], TodoWrite: ["todo_write"],
};
// Claude Code tools Xailon has no counterpart for.
const NO_XAILON_TOOL = new Set(["NotebookEdit", "NotebookRead", "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "PowerShell", "Monitor", "Skill", "SlashCommand", "BashOutput", "KillShell", "KillBash", "ListMcpResourcesTool", "ReadMcpResourceTool"]);

function agentTools(value) {
  const list = Array.isArray(value) ? value : String(value ?? "").split(",");
  const out = [];
  for (const raw of list) {
    const t = String(raw).trim().replace(/\(.*\)$/, "");
    if (!t) continue;
    if (t === "*") return null;
    if (TOOL_NAMES[t]) out.push(...TOOL_NAMES[t]);
    else if (t.startsWith("mcp__")) out.push(t.slice(5).replace(/__\*?$/, "__*"));
    else if (!NO_XAILON_TOOL.has(t)) out.push(t.toLowerCase());
  }
  return [...new Set(out)];
}

function hookMatcher(matcher) {
  const parts = String(matcher ?? "").split("|").map((p) => p.trim().replace(/^\^|\$$/g, "")).filter(Boolean);
  if (!parts.length || parts.includes("*") || parts.includes(".*")) return { matcher: null };
  const alts = [];
  for (const part of parts) {
    if (TOOL_NAMES[part]) alts.push(...TOOL_NAMES[part]);
    else if (part.startsWith("mcp__")) alts.push(part.slice(5));
    else if (!NO_XAILON_TOOL.has(part)) alts.push(part);
  }
  const unique = [...new Set(alts)];
  if (!unique.length) return { dropped: true };
  return { matcher: `^(?:[A-Za-z0-9_-]+__)?(?:${unique.join("|")})$` };
}

// ---------------------------------------------------------------- skills

function importSkills() {
  const base = path.join(COMP, "skills");
  const files = walk(base, (f) => path.basename(f) === "SKILL.md");
  const dirs = files.map((f) => path.dirname(f));
  for (const dir of dirs) {
    const id = rel(dir);
    // A SKILL.md inside another skill's folder ships with that skill.
    if (dirs.some((other) => other !== dir && dir.startsWith(other + path.sep))) continue;
    const parts = path.relative(base, dir).split(path.sep);
    const folder = parts.length > 1 ? parts[0] : "dev-tools";
    const text = fs.readFileSync(path.join(dir, "SKILL.md"), "utf8");
    const { data, body, strict } = splitFrontmatter(text);
    const { license, from } = folderLicense(dir, data.license);
    if (!LICENSES.has(license)) {
      skip("skill", id, `licence ${license} (${from}) is not on the allow-list`);
      continue;
    }
    if (!data.description) {
      skip("skill", id, "SKILL.md has no description");
      continue;
    }
    const all = walk(dir, () => true).map((f) => path.relative(dir, f).split(path.sep).join("/"));
    const hasHooks = all.includes("hooks/hooks.json");
    const hasMcp = all.includes(".mcp.json");
    const name = claim(path.basename(dir), [folder, "skill"], id);
    const vendored = !strict || hasHooks || hasMcp || path.basename(dir) !== slug(path.basename(dir));
    const common = {
      name, title: titleOf(String(data.name ?? path.basename(dir))), summary: summaryOf(data.description, titleOf(name)),
      category: categoryOf(folder), tags: tagsOf(data.tags ?? [], folder, "skill"), license, upstream: treeUrl(id),
    };
    if (!vendored) {
      addEntry("skills", { ...common, kind: "skill", source: { url: UPSTREAM_GIT, path: id, sha: SHA } });
    } else if (hasHooks || hasMcp) {
      skip("skill", id, `bundles ${hasHooks ? "hooks" : "an MCP server"}; not converted as a skill`);
      taken.delete(name);
      continue;
    } else {
      // Frontmatter that strict YAML rejects: vendor the folder with the frontmatter rewritten.
      const files = {};
      for (const f of all) {
        const src = path.join(dir, f);
        files[`skills/${name}/${f}`] = f === "SKILL.md"
          ? frontmatter({ ...data, name: String(data.name ?? name) }, body)
          : { copy: src, executable: (fs.statSync(src).mode & 0o111) !== 0 };
      }
      files["plugin.json"] = manifest(name, common.summary);
      if (!all.some((f) => /^licen[cs]e/i.test(f))) files.LICENSE = UPSTREAM_LICENSE;
      files.NOTICE = notice(name, "skill", id, "the SKILL.md frontmatter was rewritten as valid YAML; the skill was placed under skills/ in a plugin.");
      writePlugin(name, files);
      addEntry("skills", { ...common, kind: "skill", source: `./plugins/${name}` });
    }
    count("skill");
  }
}

// ---------------------------------------------------------------- agents

function importAgents() {
  const base = path.join(COMP, "agents");
  for (const file of walk(base, (f) => f.endsWith(".md") && !/README/i.test(path.basename(f)))) {
    const id = rel(file);
    const folder = path.relative(base, file).split(path.sep)[0];
    const { data, body } = splitFrontmatter(fs.readFileSync(file, "utf8"));
    const agentName = slug(data.name ?? path.basename(file, ".md"));
    if (!data.description || !body.trim()) {
      skip("agent", id, "no description or no instructions");
      continue;
    }
    const name = claim(agentName, ["agent", `${folder}-agent`], id);
    const desc = cleanDescription(data.description);
    const tools = agentTools(data.tools);
    const agentFm = { name: agentName, description: desc.slice(0, 1000) };
    if (tools?.length) agentFm.tools = tools;
    const skillFm = {
      name: agentName,
      description: `${desc.slice(0, 900)}${desc.length > 900 ? "…" : ""} Load this to work as the ${titleOf(agentName)} specialist.`.slice(0, 1024),
    };
    const skillBody = `# ${titleOf(agentName)}\n\nAdopt the role below for this task. When the work is self-contained, you may instead delegate it to the \`${agentName}\` agent definition shipped with this plugin.\n\n${body.trim()}\n`;
    const summary = summaryOf(data.description, titleOf(agentName));
    writePlugin(name, {
      "plugin.json": manifest(name, summary),
      [`agents/${agentName}.md`]: frontmatter(agentFm, body),
      [`skills/${agentName}/SKILL.md`]: frontmatter(skillFm, skillBody),
      LICENSE: UPSTREAM_LICENSE,
      NOTICE: notice(name, "agent plugin", id,
        `the Claude Code subagent was given Xailon agent frontmatter (tools translated to Xailon tool names${data.model ? `, model "${data.model}" dropped so the session's model is used` : ""}, examples removed from the description) and the same instructions were added as a skill so they can be called with /${name}:${agentName}.`),
    });
    addEntry("plugins", {
      name, kind: "plugin", title: titleOf(agentName), summary, category: categoryOf(folder),
      tags: tagsOf("agent", folder, data.tags ?? []), source: `./plugins/${name}`, license: "MIT", upstream: blobUrl(id),
    });
    count("agent");
  }
}

// ---------------------------------------------------------------- commands

function importCommands() {
  const base = path.join(COMP, "commands");
  for (const file of walk(base, (f) => f.endsWith(".md") && !/README/i.test(path.basename(f)))) {
    const id = rel(file);
    const folder = path.relative(base, file).split(path.sep)[0];
    const { data, body } = splitFrontmatter(fs.readFileSync(file, "utf8"));
    if (!body.trim()) {
      skip("command", id, "empty command");
      continue;
    }
    const cmdName = slug(path.basename(file, ".md"));
    const name = claim(cmdName, ["command", `${folder}-command`], id);
    let bangs = 0;
    const converted = body
      .replace(/!`([^`\n]+)`/g, (_, cmd) => (bangs++, `(run \`${cmd}\`)`))
      .replace(/^```!\s*$/gm, () => (bangs++, "```sh"));
    const fm = {};
    const description = cleanDescription(data.description) || body.trim().split("\n")[0].replace(/^#+\s*/, "");
    fm.description = description;
    if (data["argument-hint"]) fm["argument-hint"] = String(data["argument-hint"]);
    const prefix = bangs
      ? "Commands written as (run `...`) gather context: run each with the shell tool before you start, and use their output.\n\n"
      : "";
    const summary = summaryOf(description, titleOf(cmdName));
    const dropped = ["allowed-tools", "model"].filter((k) => data[k] !== undefined);
    writePlugin(name, {
      "plugin.json": manifest(name, summary),
      [`commands/${cmdName}.md`]: frontmatter(fm, prefix + converted),
      LICENSE: UPSTREAM_LICENSE,
      NOTICE: notice(name, "command plugin", id,
        [bangs ? `${bangs} Claude Code inline command(s) (!\`cmd\`) were rewritten as instructions to run them, since Xailon command files never run anything themselves` : null,
          dropped.length ? `the ${dropped.join(" and ")} frontmatter was dropped` : null].filter(Boolean).join("; ") || "none beyond packaging as a plugin.",
      ),
    });
    addEntry("plugins", {
      name, kind: "plugin", title: `/${cmdName}`, summary, category: categoryOf(folder),
      tags: tagsOf("command", folder), source: `./plugins/${name}`, license: "MIT", upstream: blobUrl(id),
    });
    count("command");
  }
}

// ---------------------------------------------------------------- hooks

const XAILON_EVENTS = new Set(["SessionStart", "SessionEnd", "UserPromptSubmit", "TurnStart", "Stop", "PreToolUse", "PostToolUse",
  "PostToolUseFailure", "BeforeReadFile", "AfterFileEdit", "BeforeShellExecution", "AfterShellExecution", "ApprovalRequested",
  "ApprovalDecided", "PreCompact", "PostCompact", "ModelSwitch", "Error", "SubagentStart", "SubagentStop"]);
const EVENT_ALIASES = { PermissionRequest: "ApprovalRequested" };
const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure", "ApprovalRequested", "ApprovalDecided"]);

const SHIM = fs.readFileSync(path.join(ROOT, "scripts", "cc-hook-shim.mjs"), "utf8");
const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

function importHooks() {
  const base = path.join(COMP, "hooks");
  for (const file of walk(base, (f) => f.endsWith(".json") && path.dirname(f) !== base)) {
    const id = rel(file);
    const folder = path.relative(base, file).split(path.sep)[0];
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      skip("hook", id, "not valid JSON");
      continue;
    }
    if (!doc?.hooks || typeof doc.hooks !== "object") {
      skip("hook", id, "no hooks");
      continue;
    }
    const hookName = slug(path.basename(file, ".json"));
    const support = {};
    const rewrites = [];
    for (const sf of doc.supportingFiles ?? []) {
      const src = path.join(path.dirname(file), sf.source);
      if (!fs.existsSync(src)) continue;
      const dest = String(sf.destination);
      const under = dest.replace(/^(?:~|\$HOME|\$\{HOME\})?\/?\.claude\/(?:hooks|scripts)\//, "");
      support[`scripts/${under}`] = { copy: src, executable: !!sf.executable };
      rewrites.push(dest.replace(/^~\//, ""));
    }
    const dropped = new Set();
    const out = {};
    for (const [rawEvent, rules] of Object.entries(doc.hooks)) {
      const event = EVENT_ALIASES[rawEvent] ?? rawEvent;
      if (!XAILON_EVENTS.has(event)) {
        dropped.add(`${rawEvent} event (Xailon has none)`);
        continue;
      }
      for (const rule of rules ?? []) {
        const actions = [];
        for (const action of rule.hooks ?? []) {
          if ((action.type ?? "command") !== "command" || !action.command) {
            dropped.add(`${action.type} hook (Xailon runs command and http hooks only)`);
            continue;
          }
          let cmd = action.command;
          // Scripts the upstream installer copied into .claude/ now live in the plugin's scripts/.
          cmd = cmd.replace(/(["']?)(?:\$CLAUDE_PROJECT_DIR|\$\{CLAUDE_PROJECT_DIR\}|\$HOME|\$\{HOME\}|~)?\1\/?\.claude\/(?:hooks|scripts)\//g,
            (m, q) => `${q}$CLAUDE_PLUGIN_ROOT${q}/scripts/`);
          actions.push({
            type: "command",
            command: `node "\${PLUGIN_ROOT}/scripts/cc-hook-shim.mjs" ${shq(cmd)}`,
            ...(action.timeout ? { timeout: action.timeout } : {}),
          });
        }
        if (!actions.length) continue;
        const r = {};
        if (TOOL_EVENTS.has(event)) {
          const m = hookMatcher(rule.matcher);
          if (m.dropped) {
            dropped.add(`rule on ${rule.matcher} (no Xailon tool matches)`);
            continue;
          }
          if (m.matcher) r.matcher = m.matcher;
        } else if (event === "SessionStart" && rule.matcher && !/startup|\*/.test(rule.matcher)) {
          dropped.add(`SessionStart rule for ${rule.matcher} (Xailon only has startup)`);
          continue;
        }
        r.hooks = actions;
        (out[event] ??= []).push(r);
      }
    }
    if (!Object.keys(out).length) {
      skip("hook", id, `nothing Xailon can run: ${[...dropped].join("; ") || "no command hooks"}`);
      continue;
    }
    const name = claim(hookName, ["hook", `${folder}-hook`], id);
    const desc = cleanDescription(doc.description) || titleOf(hookName);
    const summary = summaryOf(desc, titleOf(hookName));
    writePlugin(name, {
      "plugin.json": manifest(name, summary),
      "hooks/hooks.json": `${JSON.stringify({ hooks: out }, null, 2)}\n`,
      "scripts/cc-hook-shim.mjs": SHIM,
      ...support,
      LICENSE: UPSTREAM_LICENSE,
      NOTICE: notice(name, "hook plugin", id,
        `the Claude Code hooks were moved to hooks/hooks.json with matchers translated to Xailon tool names; each command runs through scripts/cc-hook-shim.mjs, which gives it Claude Code's input (tool names, file_path, hook_event_name) and environment (CLAUDE_PROJECT_DIR, CLAUDE_PLUGIN_ROOT, CLAUDE_TOOL_NAME, CLAUDE_TOOL_FILE_PATH)${Object.keys(support).length ? "; supporting scripts moved from .claude/ to scripts/" : ""}${dropped.size ? `; dropped: ${[...dropped].join("; ")}` : ""}.`),
    });
    addEntry("plugins", {
      name, kind: "plugin", title: titleOf(hookName), summary, category: categoryOf(folder),
      tags: tagsOf("hook", folder, Object.keys(out).map((e) => e.toLowerCase())), source: `./plugins/${name}`, license: "MIT",
      upstream: blobUrl(id),
      ...(dropped.size ? { notes: `Converted from Claude Code. Not carried over: ${[...dropped].join("; ")}.` } : {}),
    });
    count("hook");
  }
}

// ---------------------------------------------------------------- MCP servers

const pins = fs.existsSync(PIN_CACHE) ? JSON.parse(fs.readFileSync(PIN_CACHE, "utf8")) : {};
async function getJson(url) {
  if (pins[url] !== undefined) return pins[url];
  if (OFFLINE) return null;
  let value = null;
  try {
    const res = await fetch(url, { headers: { accept: "application/json", "user-agent": "xailon-marketplace-import" } });
    value = res.ok ? await res.json() : null;
  } catch {
    value = null;
  }
  pins[url] = value ? slim(url, value) : null;
  return pins[url];
}
function slim(url, v) {
  if (url.includes("pypi.org")) {
    const i = v.info ?? {};
    return { version: i.version, license: i.license_expression || i.license || null, classifiers: (i.classifiers ?? []).filter((c) => c.startsWith("License")) };
  }
  return { version: v.version, license: typeof v.license === "string" ? v.license : v.license?.type ?? null };
}
async function npmInfo(pkg, version) {
  return getJson(`https://registry.npmjs.org/${pkg.replace("/", "%2F")}/${version ?? "latest"}`);
}
async function pypiInfo(pkg, version) {
  return getJson(`https://pypi.org/pypi/${pkg}/${version ? `${version}/` : ""}json`);
}
function pypiLicense(info) {
  const l = normalizeSpdx(info?.license ?? "");
  if (LICENSES.has(l)) return l;
  for (const c of info?.classifiers ?? []) {
    if (/MIT License/.test(c)) return "MIT";
    if (/Apache Software License/.test(c)) return "Apache-2.0";
    if (/BSD License/.test(c)) return "BSD-3-Clause";
    if (/ISC License/.test(c)) return "ISC";
    if (/Mozilla Public License 2/.test(c)) return "MPL-2.0";
  }
  if (/^MIT/i.test(l)) return "MIT";
  if (/^Apache/i.test(l)) return "Apache-2.0";
  return l || null;
}
function splitPkg(spec, sep) {
  // @scope/name@1.2.3 | name@1.2.3 | name==1.2.3
  const m = sep === "=="
    ? spec.match(/^([A-Za-z0-9_.\-[\]]+?)(?:==([^\s]+))?$/)
    : spec.match(/^(@?[^@\s]+)(?:@([^\s]+))?$/);
  return m ? { pkg: m[1], version: m[2] ?? null } : null;
}

const PLACEHOLDER = /<[^>]+>|\bYOUR[_-]|\byour[_-]|\/path\/to|\/ABSOLUTE\/PATH|xxxx|\bplaceholder\b/i;
const envName = (s) => slug(s).replace(/[^a-z0-9]+/g, "_").toUpperCase().replace(/^_+|_+$/g, "");

async function convertServer(serverName, s, id, notes) {
  const env = {};
  const descr = {};
  const out = {};
  const prefix = envName(serverName);
  if (s.url || ["http", "sse", "streamable-http", "streamableHttp"].includes(s.type)) {
    let url = String(s.url ?? "");
    if (!/^https:\/\//.test(url) && !/^\$\{\w+\}/.test(url)) return { error: `remote URL ${url || "(none)"} is not https` };
    if (/[{}]/.test(url.replace(/\$\{\w+\}/g, ""))) return { error: `remote URL ${url} is a template, not an address` };
    url = url.replace(/([?&][\w-]+)=([^&]*)/g, (m, k, v) => {
      if (!PLACEHOLDER.test(v) && !/^YOUR/i.test(v)) return m;
      const name = `${prefix}_${envName(k.slice(1))}`;
      descr[name] = `Value for the ${k.slice(1)} parameter of the ${serverName} endpoint.`;
      return `${k}=\${${name}}`;
    });
    out.type = "http";
    out.url = url;
    if (s.headers && Object.keys(s.headers).length) {
      out.headers = {};
      for (const [h, v] of Object.entries(s.headers)) {
        const val = String(v);
        if (/\$\{\w+\}/.test(val)) {
          out.headers[h] = val;
          for (const m of val.matchAll(/\$\{(\w+)\}/g)) descr[m[1]] ??= `Sent in the ${h} header to ${serverName}.`;
        } else if (PLACEHOLDER.test(val) || /auth|key|token/i.test(h)) {
          const name = /authorization/i.test(h) ? `${prefix}_API_KEY` : `${prefix}_${envName(h)}`;
          const scheme = val.match(/^(Bearer|Basic|Token)\s/i)?.[1];
          out.headers[h] = scheme ? `${scheme} \${${name}}` : `\${${name}}`;
          descr[name] = `Credential sent in the ${h} header to ${serverName}.`;
        } else out.headers[h] = val;
      }
    }
    for (const m of url.matchAll(/\$\{(\w+)\}/g)) descr[m[1]] ??= `Part of the ${serverName} endpoint address.`;
    return { server: out, env: descr, remote: true };
  }

  let command = String(s.command ?? "");
  let args = (s.args ?? []).map(String);
  if (/\s/.test(command) && !args.length && !PLACEHOLDER.test(command)) [command, ...args] = command.trim().split(/\s+/);
  if (!command || PLACEHOLDER.test(command) || command.startsWith("/") || /\s/.test(command)) {
    return { error: `command "${command}" is a local path or placeholder; it needs a local checkout` };
  }
  if (args.some((a) => /^\/(?:path|full|abs|ABSOLUTE)\b/i.test(a) && !/allowed/.test(a))) {
    return { error: "arguments point at a local checkout" };
  }
  let license = null;
  let pinned = null;
  if (["npx", "pnpx", "npm"].includes(command)) {
    // `npm exec --package=x`, `npx --package x -- bin`, or the first non-flag argument.
    let pkgIdx = args.findIndex((a) => a.startsWith("--package="));
    if (pkgIdx < 0) pkgIdx = args.findIndex((a, i) => args[i - 1] === "--package");
    if (pkgIdx < 0) pkgIdx = args.findIndex((a) => !a.startsWith("-") && a !== "exec");
    if (pkgIdx < 0) return { error: "no package in the npx arguments" };
    const raw = args[pkgIdx].replace(/^--package=/, "");
    const p = splitPkg(raw, "@");
    if (!p) return { error: `cannot read package ${raw}` };
    const info = await npmInfo(p.pkg, p.version);
    if (!info?.version) return { error: `npm package ${p.pkg}${p.version ? `@${p.version}` : ""} not found` };
    pinned = `${p.pkg}@${info.version}`;
    args[pkgIdx] = (args[pkgIdx].startsWith("--package=") ? "--package=" : "") + pinned;
    license = normalizeSpdx(info.license);
    if (command === "npx" && !args.includes("-y") && !args.includes("--yes")) args = ["-y", ...args];
    out.command = command === "pnpx" ? "npx" : command;
  } else if (["uvx", "pipx", "uv"].includes(command)) {
    let pkgIdx;
    if (command === "uvx") {
      const from = args.indexOf("--from");
      pkgIdx = from >= 0 ? from + 1 : args.findIndex((a, i) => !a.startsWith("-") && !["--python", "--with"].includes(args[i - 1]));
    } else if (command === "pipx") {
      pkgIdx = args.findIndex((a, i) => i > 0 && !a.startsWith("-") && args[0] === "run");
    } else return { error: "uv run needs a local project checkout" };
    if (pkgIdx < 0) return { error: "no package in the arguments" };
    const raw = args[pkgIdx];
    const p = raw.includes("==") ? splitPkg(raw, "==") : splitPkg(raw, "@");
    if (!p) return { error: `cannot read package ${raw}` };
    const info = await pypiInfo(p.pkg, p.version);
    if (!info?.version) return { error: `PyPI package ${p.pkg}${p.version ? `==${p.version}` : ""} not found` };
    pinned = `${p.pkg}==${info.version}`;
    args[pkgIdx] = command === "uvx" && raw.includes("@") ? `${p.pkg}@${info.version}` : pinned;
    license = pypiLicense(info);
    out.command = command;
  } else if (command === "docker") {
    const image = args.find((a, i) => i > 0 && !a.startsWith("-") && !["-e", "--env", "-v", "--name", "--network"].includes(args[i - 1]) && a !== "run");
    if (!image || !/[:@]/.test(image) || /:latest$/.test(image) || !image.includes("/")) {
      return { error: `docker image ${image ?? "(none)"} is not pinned to a registry tag` };
    }
    const known = { "hashicorp/terraform-mcp-server": "MPL-2.0", "ghcr.io/github/github-mcp-server": "MIT", "mcp/": "MIT" };
    license = Object.entries(known).find(([k]) => image.startsWith(k))?.[1] ?? null;
    pinned = image;
    out.command = command;
  } else {
    return { error: `"${command}" must already be installed and cannot be pinned` };
  }
  if (!LICENSES.has(license)) return { error: `package ${pinned} licence ${license ?? "unknown"} is not on the allow-list` };

  // Placeholder arguments become ${VAR}s, read from the environment.
  const argVars = {};
  args = args.map((a, i) => {
    const flag = a.match(/^(--?[\w-]+)=(.+)$/);
    if (flag && PLACEHOLDER.test(flag[2])) {
      const name = `${prefix}_${envName(flag[1])}`;
      argVars[name] = `Value passed as ${flag[1]} to ${serverName} (upstream example: ${flag[2]}).`;
      return `${flag[1]}=\${${name}}`;
    }
    if (!a.startsWith("-") && (PLACEHOLDER.test(a) || /^\/path\//.test(a))) {
      const prev = args[i - 1];
      const name = prev?.startsWith("-") ? `${prefix}_${envName(prev)}` : `${prefix}_${envName(a.replace(/[<>]/g, "")) || "ARG"}`;
      argVars[name] = `Value passed${prev?.startsWith("-") ? ` as ${prev}` : ""} to ${serverName} (upstream example: ${a}).`;
      return `\${${name}}`;
    }
    for (const m of a.matchAll(/\$\{(\w+)\}/g)) argVars[m[1]] ??= `Passed on the ${serverName} command line.`;
    return a;
  });
  out.args = args;
  for (const [k, v] of Object.entries(s.env ?? {})) {
    const val = String(v);
    const m = val.match(/^\$\{(\w+)\}$/);
    const name = m ? m[1] : k;
    env[k] = `\${${name}}`;
    const example = val && !PLACEHOLDER.test(val) && !m && !/key|token|secret|password/i.test(k) ? ` Upstream example: ${val}.` : "";
    descr[name] = `${titleOf(k.toLowerCase())} for ${serverName}.${example}`;
  }
  for (const [k, d] of Object.entries(argVars)) {
    env[k] ??= `\${${k}}`;
    descr[k] ??= d;
  }
  if (Object.keys(env).length) out.env = env;
  return { server: out, env: descr, license, pinned };
}

// The package or image a stdio server runs, without its version: the key for spotting duplicates.
function packageKey(args) {
  for (const raw of (args ?? []).map(String)) {
    const a = raw.replace(/^--package=/, "");
    if (a.startsWith("-")) continue;
    let m = a.match(/^((?:@[\w.-]+\/)?[\w.-]+)(?:@|==)\d/);
    if (m) return m[1];
    m = a.match(/^([\w.-]+(?:\/[\w.-]+)+)(?::[\w.-]+)?$/);
    if (m && /[:/]/.test(a) && !a.startsWith("/")) return m[1];
  }
  return null;
}

async function importMcps() {
  // Packages and endpoints the catalog already has, so upstream duplicates are skipped.
  const existing = new Set();
  for (const folder of fs.readdirSync(path.join(ROOT, "plugins"))) {
    const f = path.join(ROOT, "plugins", folder, ".mcp.json");
    if (!fs.existsSync(f)) continue;
    for (const s of Object.values(JSON.parse(fs.readFileSync(f, "utf8")).mcpServers ?? {})) {
      if (s.url) existing.add(s.url.replace(/\/+$/, ""));
      const key = packageKey(s.args);
      if (key) existing.add(key);
    }
  }
  const base = path.join(COMP, "mcps");
  for (const file of walk(base, (f) => f.endsWith(".json"))) {
    const id = rel(file);
    const folder = path.relative(base, file).split(path.sep)[0];
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      skip("mcp", id, "not valid JSON");
      continue;
    }
    const servers = Object.entries(doc.mcpServers ?? {});
    if (!servers.length) {
      skip("mcp", id, "no MCP server");
      continue;
    }
    const outServers = {};
    const env = {};
    let license = null;
    let remote = true;
    let error = null;
    const notes = [];
    let duplicate = null;
    for (const [serverName, s] of servers) {
      const key = s.url ? String(s.url).replace(/\/+$/, "") : null;
      const pkg = packageKey(s.args);
      if ((key && existing.has(key)) || (pkg && existing.has(pkg) && pkg !== "mcp-remote")) duplicate = key ?? pkg;
      const r = await convertServer(slug(serverName), s, id, notes);
      if (r.error) {
        error = r.error;
        break;
      }
      outServers[slug(serverName) || "server"] = r.server;
      Object.assign(env, r.env);
      if (!r.remote) {
        remote = false;
        license = r.license;
      }
    }
    if (duplicate) {
      skip("mcp", id, `already in the catalog (${duplicate})`);
      continue;
    }
    if (error) {
      skip("mcp", id, error);
      continue;
    }
    const first = servers[0][1];
    const mcpName = slug(path.basename(file, ".json"));
    const name = claim(mcpName, ["mcp", `${folder}-mcp`], id);
    const desc = cleanDescription(first.description ?? first.descrption ?? doc.description) || `${titleOf(mcpName)} MCP server.`;
    const summary = summaryOf(desc, titleOf(mcpName));
    writePlugin(name, {
      "plugin.json": manifest(name, summary),
      ".mcp.json": `${JSON.stringify({ mcpServers: outServers }, null, 2)}\n`,
      LICENSE: UPSTREAM_LICENSE,
      NOTICE: notice(name, "MCP server plugin", id,
        "the server definition was repackaged as a Xailon plugin with every package pinned to an exact version, placeholder values replaced by ${VAR}s the user supplies, and fields only Claude Code reads were dropped. The server itself is a third-party package or endpoint, under its own terms."),
    });
    addEntry("mcp", {
      name, kind: "mcp", title: titleOf(mcpName), summary, category: categoryOf(folder), tags: tagsOf("mcp", folder),
      source: `./plugins/${name}`, license: remote ? "Hosted" : license, upstream: blobUrl(id), env,
      notes: remote ? "Third-party hosted endpoint listed by claude-code-templates; review the provider's terms before connecting." : undefined,
    });
    count("mcp");
  }
}

// ---------------------------------------------------------------- loops

function importLoops() {
  const base = path.join(COMP, "loops");
  for (const file of walk(base, (f) => f.endsWith(".md"))) {
    const id = rel(file);
    const folder = path.relative(base, file).split(path.sep)[0];
    const { data, body } = splitFrontmatter(fs.readFileSync(file, "utf8"));
    const loopName = slug(data.name ?? path.basename(file, ".md"));
    const name = claim(loopName, ["skill"], id);
    const extra = [data.interval ? `Suggested interval: ${data.interval}.` : null, data["stop-condition"] ? `Stop when: ${data["stop-condition"]}` : null].filter(Boolean).join(" ");
    const summary = summaryOf(data.description, titleOf(loopName));
    const skillBody = `${body.trim()}\n\n## Running it in Xailon\n\nWork through the iteration steps above in this session, repeating them until the stop condition holds. To run it on a schedule, use a Xailon automation with the prompt from *Run it*. Components named above (agents, hooks, commands) are separate marketplace plugins.\n`;
    writePlugin(name, {
      "plugin.json": manifest(name, summary),
      [`skills/${loopName}/SKILL.md`]: frontmatter({ name: loopName, description: `${cleanDescription(data.description)} ${extra}`.trim().slice(0, 1024) }, skillBody),
      LICENSE: UPSTREAM_LICENSE,
      NOTICE: notice(name, "skill", id, "the Claude Code loop was turned into a skill; its interval and stop condition moved into the description and a section on running it in Xailon was added."),
    });
    addEntry("skills", {
      name, kind: "skill", title: titleOf(loopName), summary, category: categoryOf(folder), tags: tagsOf("loop", folder, data.tags ?? []),
      source: `./plugins/${name}`, license: "MIT", upstream: blobUrl(id),
    });
    count("loop");
  }
}

// ---------------------------------------------------------------- third-party plugins

function importPlugins() {
  const base = path.join(COMP, "plugins");
  for (const file of walk(base, (f) => path.basename(f) === "source.json")) {
    const id = rel(path.dirname(file));
    const folder = path.relative(base, file).split(path.sep)[0];
    const src = JSON.parse(fs.readFileSync(file, "utf8"));
    const license = normalizeSpdx(src.license);
    if (!LICENSES.has(license)) {
      skip("plugin", id, `licence ${license} is not on the allow-list`);
      continue;
    }
    if (!/^[0-9a-f]{40}$/.test(src.commit ?? "")) {
      skip("plugin", id, "not pinned to a commit");
      continue;
    }
    const pluginName = path.basename(path.dirname(file));
    // The upstream manifest's name must match the catalog name, so the name is not changed.
    if (taken.has(pluginName)) {
      skip("plugin", id, `name ${pluginName} is already used by ${taken.get(pluginName)}`);
      continue;
    }
    const source = { url: `https://github.com/${src.repo}.git`, ...(src.path ? { path: src.path } : {}), sha: src.commit };
    // Xailon refuses Claude Code function-hook modules ("modules" in hooks/hooks.json).
    let hooks = null;
    try {
      hooks = JSON.parse(sourceTree(source).read("hooks/hooks.json") ?? "null");
    } catch {
      hooks = null;
    }
    if (hooks?.modules) {
      skip("plugin", id, "Claude Code function-hook module (TypeScript register(on)); Xailon refuses these and needs a port to the Xailon Mods SDK");
      continue;
    }
    taken.set(pluginName, id);
    const readme = ["README.md", "readme.md"].map((f) => path.join(path.dirname(file), f)).find((f) => fs.existsSync(f));
    const desc = src.description ?? (readme ? fs.readFileSync(readme, "utf8").split("\n").find((l) => l.trim() && !l.startsWith("#") && !l.startsWith("!")) : null) ?? `${titleOf(pluginName)} plugin by ${src.author}.`;
    addEntry("plugins", {
      name: pluginName, kind: "plugin", title: titleOf(pluginName), summary: summaryOf(desc, titleOf(pluginName)),
      category: categoryOf(folder), tags: tagsOf("plugin", folder, src.author ?? []),
      source,
      license, upstream: `https://github.com/${src.repo}/tree/${src.commit}/${src.path ?? ""}`.replace(/\/$/, ""),
    });
    count("plugin");
  }
}

function reportUnported() {
  const mods = walk(path.join(COMP, "mods"), (f) => /\.claude-plugin\/plugin\.json$/.test(f.split(path.sep).join("/")));
  for (const m of mods) skip("mod", rel(path.dirname(path.dirname(m))), "Claude Code function-hook module (TypeScript register(on)); Xailon refuses these and needs a port to the Xailon Mods SDK");
  for (const s of walk(path.join(COMP, "settings"), (f) => f.endsWith(".json"))) skip("setting", rel(s), "Claude Code settings.json fragment; Xailon has its own configuration");
  for (const d of fs.readdirSync(path.join(COMP, "sandbox"), { withFileTypes: true }).filter((d) => d.isDirectory()))
    skip("sandbox", rel(path.join(COMP, "sandbox", d.name)), "launcher that runs Claude Code in a remote sandbox");
}

// ---------------------------------------------------------------- main

loadExisting();
importPlugins();
importSkills();
importLoops();
importAgents();
importCommands();
importHooks();
await importMcps();
reportUnported();
fs.mkdirSync(path.dirname(PIN_CACHE), { recursive: true });
fs.writeFileSync(PIN_CACHE, `${JSON.stringify(pins, null, 2)}\n`);

for (const { kindDir, entry } of entries) {
  const folder = path.join(ROOT, "catalog", kindDir);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${entry.name}.yaml`), YAML.stringify(entry, { lineWidth: 100 }));
}

const lines = [
  "# claude-code-templates import",
  "",
  `Generated by \`scripts/import-cct.mjs\` from [davila7/claude-code-templates](${UPSTREAM_REPO}) at`,
  `[\`${SHA.slice(0, 12)}\`](${UPSTREAM_REPO}/tree/${SHA}) (MIT). Entries carry \`origin: ${ORIGIN}\` and`,
  `\`reviewed.by: ${REVIEWER}\` until a person reviews them.`,
  "",
  "## Converted",
  "",
  "| Upstream kind | Items |",
  "| --- | --- |",
  ...Object.entries(report.converted).map(([k, n]) => `| ${k} | ${n} |`),
  "",
  `## Skipped (${report.skipped.length})`,
  "",
  "| Kind | Upstream | Reason |",
  "| --- | --- | --- |",
  ...report.skipped.map((s) => `| ${s.kind} | \`${s.id}\` | ${s.reason.replace(/\|/g, "\\|")} |`),
  "",
];
fs.mkdirSync(path.join(ROOT, "catalog", "imports"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "catalog", "imports", "claude-code-templates.md"), lines.join("\n"));
console.log(`Converted ${JSON.stringify(report.converted)}; skipped ${report.skipped.length}. See catalog/imports/claude-code-templates.md`);
