import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const GEMINI_HOME = path.join(os.homedir(), ".gemini");
const MCP_CONFIG_PATH = path.join(GEMINI_HOME, "config", "mcp_config.json");
const NATIVE_TEXT_EXTS = new Set([".md", ".markdown", ".txt", ".rst"]);
const UI_DESIGN_EXTS = new Set([".css", ".scss", ".sass", ".less", ".html", ".htm", ".jsx", ".tsx", ".vue", ".svelte"]);
const UI_DESIGN_RE =
  /\b(ui\/?ux|desain|design|redesign|styling|layout|tampilan|visual|animasi|animation|theme|tema|polish|estetik|aesthetic|landing page|hero|banner|frontend design|percantik|rapikan ui|rapiin ui)\b/i;
const BYPASS_RE =
  /\b(pakai gemini|pake gemini|run natively|jangan pakai deepseek|jangan pake deepseek|bypass deepseek|skip deepseek|native gemini|tanpa deepseek)\b/i;
const DELEGATED_CMD_RE =
  /\bgit\s+(?:add|commit|push|pull|merge|rebase|cherry-pick|checkout|switch|reset|revert|stash|tag)\b|\bgh\s+(?:auth|pr|issue|release|repo)\b|(?:^|[;&|]\s*)(?:ssh|scp|rsync)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:test|ci|install|add|remove|run\s+(?:test|build|lint|typecheck))\b|\b(?:pytest|vitest|jest|mocha|playwright|tsc|eslint)\b|\bgo\s+(?:test|build|vet)\b|\bcargo\s+(?:test|build|check|clippy)\b|\b(?:mvn|gradle)\s+(?:test|build|package|install)\b/i;

function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
  process.exit(0);
}

function allow() {
  emit({ decision: "allow" });
}

function normalizeForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInside(root, target) {
  if (!root || !target) {
    return false;
  }
  const rel = path.relative(normalizeForCompare(root), normalizeForCompare(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isDeepseekMcpEnabled() {
  try {
    if (!fs.existsSync(MCP_CONFIG_PATH)) {
      return false;
    }
    const cfg = JSON.parse(fs.readFileSync(MCP_CONFIG_PATH, "utf8"));
    const entry = cfg?.mcpServers?.Fireworks || cfg?.mcpServers?.ds || cfg?.mcpServers?.fireworks_deepseek;
    return Boolean(entry) && entry.disabled !== true;
  } catch {
    return false;
  }
}

function handleRunCommand(payload) {
  const args = payload?.toolCall?.args || {};
  const cmd = String(args.CommandLine ?? args.command ?? "");
  if (args.IsDaemon === true || !cmd.trim()) {
    allow();
    return;
  }

  const lastUserInput = typeof payload?.lastUserInput === "string" ? payload.lastUserInput : "";
  if (BYPASS_RE.test(lastUserInput)) {
    allow();
    return;
  }

  const workspacePaths = Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [];
  if (workspacePaths.length === 0) {
    allow();
    return;
  }

  const lowerCmd = cmd.toLowerCase();
  const artifactDir = typeof payload?.artifactDirectoryPath === "string" ? payload.artifactDirectoryPath : "";
  if (
    lowerCmd.includes(".gemini") ||
    lowerCmd.includes("fireworks-mcp") ||
    (artifactDir && lowerCmd.includes(artifactDir.toLowerCase()))
  ) {
    allow();
    return;
  }

  if (!DELEGATED_CMD_RE.test(cmd)) {
    allow();
    return;
  }

  if (!isDeepseekMcpEnabled()) {
    allow();
    return;
  }

  const resolvedRoot = path.resolve(workspacePaths[0]);
  emit({
    decision: "deny",
    reason: `Blocked by deepseek-executor PreToolUse hook: Do NOT run git/gh/ssh/scp/build/test commands natively in a project workspace. Delegate them to mcp_Fireworks_Deepseek_MCP with workspace_dir="${resolvedRoot}", mode="full", reasoning_effort="high" (or include them in exit_plan_mode for DeepSeek if in Plan Mode). Read-only checks (git status/diff/log) and IsDaemon servers remain allowed. (User can bypass by saying 'pakai gemini aja'.)`,
  });
}

function main() {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    allow();
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    allow();
    return;
  }

  const toolName = payload?.toolCall?.name || "";
  if (toolName === "run_command") {
    handleRunCommand(payload);
    return;
  }
  if (toolName !== "edit_file" && toolName !== "write_file") {
    allow();
    return;
  }

  const args = payload?.toolCall?.args || {};
  const targetPath = args.Path ?? args.path;
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
    allow();
    return;
  }

  // 1. Allow artifacts (ArtifactMetadata or inside artifactDirectoryPath)
  if (args.ArtifactMetadata || isInside(payload?.artifactDirectoryPath, targetPath)) {
    allow();
    return;
  }

  // 2. Allow ~/.gemini/ (configs, rules, agents, brain, and fireworks-mcp itself)
  if (isInside(GEMINI_HOME, targetPath)) {
    allow();
    return;
  }

  // 3. Allow plain-text / prompt / doc files natively
  const ext = path.extname(targetPath).toLowerCase();
  if (NATIVE_TEXT_EXTS.has(ext)) {
    allow();
    return;
  }

  // 4. Allow explicit user bypass phrase
  const lastUserInput = typeof payload?.lastUserInput === "string" ? payload.lastUserInput : "";
  if (BYPASS_RE.test(lastUserInput)) {
    allow();
    return;
  }

  // 4b. Hybrid UI/UX exception: allow native Gemini edits on UI/styling files during creative UI/design requests
  if (UI_DESIGN_EXTS.has(ext) && UI_DESIGN_RE.test(lastUserInput)) {
    allow();
    return;
  }

  // 5. Allow when path is outside all mounted workspace roots (e.g. %TEMP%)
  const workspacePaths = Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [];
  const matchingRoot = workspacePaths.find((ws) => typeof ws === "string" && isInside(ws, targetPath));
  if (!matchingRoot) {
    allow();
    return;
  }

  // 6. Avoid deadlock if fireworks_deepseek MCP is missing or disabled
  if (!isDeepseekMcpEnabled()) {
    allow();
    return;
  }

  const resolvedRoot = path.resolve(matchingRoot);
  emit({
    decision: "deny",
    reason: `Blocked by deepseek-executor PreToolUse hook: Do NOT use native edit_file/write_file on project code files. Delegate codebase searches, edits, builds, and unit tests to mcp_Fireworks_Deepseek_MCP with workspace_dir="${resolvedRoot}", mode="full", reasoning_effort="high". For mixed tasks (code edits + daemon/manage_task/browser), execute code edits & builds via DeepSeek first, then run only the Antigravity-only steps natively. (User can bypass by saying 'pakai gemini aja'.)`,
  });
}

try {
  main();
} catch {
  allow();
}
