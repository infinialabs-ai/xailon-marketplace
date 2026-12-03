#!/usr/bin/env node
// Runs a hook written for Claude Code under Xailon. Copied into every hook plugin
// converted by scripts/import-cct.mjs as scripts/cc-hook-shim.mjs.
//
//   node cc-hook-shim.mjs '<the original Claude Code hook command>'
//
// Xailon sends its own hook input on stdin. This adds the fields Claude Code hooks
// read (hook_event_name, Claude tool names, tool_input.file_path, tool_response) and
// sets the environment they expect (CLAUDE_PROJECT_DIR, CLAUDE_PLUGIN_ROOT,
// CLAUDE_TOOL_NAME, CLAUDE_TOOL_FILE_PATH), then runs the command with `sh -c`.
// Its stdout, stderr and exit status pass through unchanged: Xailon already reads
// Claude Code answers (exit status 2, "decision", hookSpecificOutput).

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const command = process.argv[2];
if (!command) {
  console.error("usage: cc-hook-shim.mjs <command>");
  process.exit(1);
}

const TOOLS = {
  shell: "Bash", read: "Read", write: "Write", edit: "Edit", apply_patch: "Edit", glob: "Glob", grep: "Grep",
  tree: "LS", web_fetch: "WebFetch", web_search: "WebSearch", delegate: "Task", todo_write: "TodoWrite",
};
const EVENTS = { ApprovalRequested: "PermissionRequest" };

function claudeToolName(tool) {
  const cut = tool.lastIndexOf("__");
  const prefix = cut >= 0 ? tool.slice(0, cut) : null;
  const local = cut >= 0 ? tool.slice(cut + 2) : tool;
  const builtin = !prefix || ["developer", "web", "todo"].includes(prefix);
  if (builtin && TOOLS[local]) return TOOLS[local];
  return builtin ? local : `mcp__${prefix}__${local}`;
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
let input = {};
try {
  input = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
} catch {
  input = {};
}

const event = input.event ?? "";
input.hook_event_name = EVENTS[event] ?? event;
input.transcript_path ??= null;
input.permission_mode ??= "default";
const xailonTool = input.tool_name ?? input.payload?.tool_name ?? "";
if (xailonTool) input.tool_name = claudeToolName(xailonTool);
input.tool_input ??= input.payload?.tool_input;
if (input.tool_input && typeof input.tool_input === "object") {
  if (input.tool_input.path !== undefined) input.tool_input.file_path ??= input.tool_input.path;
  if (input.payload?.command !== undefined) input.tool_input.command ??= input.payload.command;
}
const output = input.tool_output ?? input.payload?.tool_output;
if (output !== undefined) input.tool_response = output;
for (const key of ["prompt", "trigger", "stop_reason"]) {
  if (input.payload?.[key] !== undefined) input[key] ??= input.payload[key];
}
if (event === "SessionStart") input.source = "startup";
if (event === "Stop" || event === "SubagentStop") input.stop_hook_active = false;

const cwd = input.cwd ?? input.working_dir ?? process.cwd();
const pluginRoot = process.env.PLUGIN_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const filePath = input.tool_input?.file_path ?? input.payload?.path ?? "";
const env = {
  ...process.env,
  CLAUDE_PROJECT_DIR: cwd,
  CLAUDE_PLUGIN_ROOT: pluginRoot,
  CLAUDE_TOOL_NAME: input.tool_name ?? "",
  CLAUDE_TOOL_FILE_PATH: filePath,
  CLAUDE_FILE_PATHS: filePath,
};

const child = spawn("sh", ["-c", command], { cwd, env, stdio: ["pipe", "inherit", "inherit"] });
child.stdin.on("error", () => {});
child.stdin.end(JSON.stringify(input));
child.on("exit", (code, signal) => process.exit(signal ? 1 : code ?? 1));
child.on("error", (error) => {
  console.error(`cc-hook-shim: ${error.message}`);
  process.exit(1);
});
