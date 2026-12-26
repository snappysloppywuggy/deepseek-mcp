import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  callFireworksChatStream,
  detectRawDsmlLeak,
  detectRepetitionLoop,
  resolveMaxTokens,
  cleanThoughtTldr,
  estimateFireworksCost,
  formatElapsedSeconds,
  needsLlmThoughtSummary,
  resolveSampling,
  sanitizeContent,
  summarizeThoughtText,
} from "./fireworks.mjs";
import { logEvent } from "./logger.mjs";
import {
  appendLiveDelta,
  finishLiveRun,
  finishLiveToolCall,
  getLiveRunSnapshot,
  markLiveStepDone,
  recordLiveHandoff,
  setLiveAction,
  setLiveStepThinkingSummary,
  startLiveRun,
  startLiveStep,
  startLiveToolCall,
  updateLiveUsage,
  upsertLiveReviewer,
} from "./live-state.mjs";
import { runReviewSubagent } from "./reviewer.mjs";
import { getAgentHistory, resetAgentSession, saveAgentTurn } from "./sessions.mjs";
import {
  buildMultimodalUserContent,
  canonicalizeWorkspaceRoot,
  executeWorkspaceTool,
  getToolDefinitions,
  isBlockedSecretPath,
  isInsideRoot,
  isReadOnlyTool,
  preloadContextFiles,
  redactCommandSecrets,
} from "./tools.mjs";

const MAX_RECOVERY_RETRIES = 2;
const CONTEXT_WARNING_TOKENS = 250000;
export const DEFAULT_CONTEXT_HANDOFF_TOKENS = 256000;
const MAX_AUTO_HANDOFFS = 2;
const HANDOFF_MIN_REMAINING_STEPS = 5;
const HANDOFF_EXTRACTION_PROMPT = [
  "CONTEXT HANDOFF CHECKPOINT: Your active context window has reached the auto-handoff threshold.",
  "Do NOT call any tools. Write a crisp, high-signal engineering delegation brief so a fresh DeepSeek MCP Executor segment can pick up seamlessly where you left off.",
  "NOTE: The fresh segment will AUTOMATICALLY receive your built-in system prompt, the Orchestrator's original task verbatim, live file change lists, live git diff --stat, and Layer-3 reviewer states—so do NOT repeat boilerplate rules.",
  "",
  "Use these exact sections (keep concise, ~400-1200 words, concrete file paths/symbols/line ranges):",
  "## Completed",
  "- Concrete checklist of finished work and exact files edited/created.",
  "## Remaining",
  "- Exact pending items from the original task, ordered by priority, with target files/symbols.",
  "## Key Codebase Facts",
  "- Critical symbols, line ranges, API/CSS/route contracts, or quirks already discovered (so the fresh segment does not re-read or re-grep unnecessarily).",
  "## Dead Ends / Avoid Repeating",
  "- Failed hypotheses, commands, or approaches that did not work.",
  "## Verification Status",
  "- Exact test/build/audit commands already passed vs still needed after remaining edits.",
].join("\n");
const MAX_REVIEWERS_PER_RUN = 3;
const MAX_REVIEWER_HANDOFF_BONUS = 2;
const REVIEWER_AWAIT_TIMEOUT_MS = 90000;
const REVIEWER_DEEP_AWAIT_TIMEOUT_MS = 150000;
const REVIEWER_MAX_STEPS_AWAIT_TIMEOUT_MS = 30000;
const AUDIT_SCREENSHOT_DIRS = new Set([
  "screenshots",
  "test-results",
  "playwright-report",
  "visual-diffs",
  ".tmp-screenshots",
  ".tmp-ui-audit",
  "tmp-ui-audit",
  ".ui-audit",
  "ui-audit-screenshots",
]);
const SCREENSHOT_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const UI_FILE_EXTS = new Set([
  ".css",
  ".scss",
  ".less",
  ".html",
  ".htm",
  ".jsx",
  ".tsx",
  ".vue",
  ".svelte",
  ".qml",
  ".xaml",
  ".storyboard",
  ".tscn",
  ".ui",
]);
const SKIP_SCAN_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", "vendor", "target"]);
const TEXT_CONSUMER_EXTS = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
  ".html", ".htm", ".css", ".scss", ".less", ".vue", ".svelte",
  ".go", ".py", ".rs", ".java", ".kt", ".cs", ".swift", ".dart", ".gd", ".rb", ".php", ".c", ".cpp", ".h",
  ".json", ".toml", ".yaml", ".yml",
]);
const VALID_REVIEWER_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const VALID_REVIEW_TIERS = new Set(["curve", "spot", "off"]);

export function resolveReviewTierConfig({
  mode = "full",
  reviewTier = "curve",
  reasoningEffort = "high",
  reviewerEffort = "max",
} = {}) {
  const rawTier = typeof reviewTier === "string" ? reviewTier.trim().toLowerCase() : "curve";
  const effectiveReviewTier =
    mode === "read_only"
      ? "off"
      : VALID_REVIEW_TIERS.has(rawTier)
        ? rawTier
        : "curve";
  const effectiveExecutorEffort = reasoningEffort || "high";
  const rawRev = typeof reviewerEffort === "string" ? reviewerEffort.trim().toLowerCase() : "max";
  const fallbackRev = VALID_REVIEWER_EFFORTS.has(rawRev) ? rawRev : "max";
  // 'spot' = matched/equal reasoning effort across Executor and Reviewer;
  // 'curve' = stepped/asymmetric effort (e.g. Executor high -> Reviewer max, or low -> high/max).
  const effectiveReviewerEffort =
    effectiveReviewTier === "spot"
      ? VALID_REVIEWER_EFFORTS.has(effectiveExecutorEffort)
        ? effectiveExecutorEffort
        : "high"
      : fallbackRev;
  return {
    effectiveReviewTier,
    effectiveExecutorEffort,
    effectiveReviewerEffort,
  };
}

export function getMaxReviewersBudget(handoffsCount = 0) {
  const bonus = Math.max(0, Math.min(MAX_REVIEWER_HANDOFF_BONUS, Number.isFinite(handoffsCount) ? handoffsCount : 0));
  return MAX_REVIEWERS_PER_RUN + bonus;
}

export function hasUiFiles(files = []) {
  for (const f of files) {
    const norm = String(f || "").trim().replace(/\\/g, "/").toLowerCase();
    if (!norm) continue;
    const ext = path.posix.extname(norm);
    if (UI_FILE_EXTS.has(ext)) return true;
    if (
      (ext === ".js" || ext === ".mjs" || ext === ".cjs" || ext === ".ts" || ext === ".dart" || ext === ".swift" || ext === ".kt" || ext === ".gd" || ext === ".cs") &&
      /(?:^|\/)(?:web|ui|public|static|frontend|client|views|components|pages|screens|scenes|widgets)\//.test(norm)
    ) {
      return true;
    }
  }
  return false;
}

export function findRecentAuditScreenshots(workspaceRoot, sinceMs = 0, maxCount = 4) {
  if (!workspaceRoot || typeof workspaceRoot !== "string") return [];
  const results = [];
  const walk = (dir, depth, insideAuditDir) => {
    if (depth > 5) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (isBlockedSecretPath(full) || !isInsideRoot(workspaceRoot, full)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        const lower = entry.name.toLowerCase();
        if (SKIP_SCAN_DIRS.has(lower)) continue;
        const nextInside = insideAuditDir || AUDIT_SCREENSHOT_DIRS.has(lower);
        walk(full, depth + 1, nextInside);
      } else if (insideAuditDir && entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!SCREENSHOT_EXTS.has(ext)) continue;
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs >= sinceMs && st.size > 0 && st.size <= 5 * 1024 * 1024) {
            const rel = path.relative(workspaceRoot, full).replace(/\\/g, "/");
            if (rel && !rel.startsWith("..")) {
              results.push({ rel, mtimeMs: st.mtimeMs });
            }
          }
        } catch {
          // ignore unreadable files
        }
      }
    }
  };
  walk(workspaceRoot, 0, false);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.slice(0, Math.max(0, maxCount)).map((r) => r.rel);
}

function isTestOrDocPath(relPosix) {
  const lower = String(relPosix || "").toLowerCase();
  return (
    /(?:^|\/)(?:__tests__|tests?)\//.test(lower) ||
    /\.(?:test|spec)\.[a-z0-9]+$/.test(lower) ||
    /_test\.go$/.test(lower) ||
    /\.(?:md|mdx|txt|rst)$/.test(lower)
  );
}

export function detectSharedFileConsumers(
  workspaceRoot,
  modifiedFiles = [],
  { minConsumers = 2, maxConsumersListed = 8, maxScanFiles = 600 } = {}
) {
  if (!workspaceRoot || !Array.isArray(modifiedFiles) || modifiedFiles.length === 0) return [];
  const targets = [];
  const seenTargets = new Set();
  for (const raw of modifiedFiles) {
    const rel = String(raw || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!rel || seenTargets.has(rel) || isTestOrDocPath(rel)) continue;
    const base = path.posix.basename(rel);
    const ext = path.posix.extname(base);
    const stem = ext ? base.slice(0, -ext.length) : base;
    // Skip ultra-generic filenames like index.js / main.go / app.css to avoid noisy false positives
    if (base.length < 5 || /^(?:index|main|init|mod|lib|app|utils?)$/i.test(stem)) continue;
    seenTargets.add(rel);
    const escapedBase = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const escapedStem = stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const importStemRe =
      stem.length >= 4 && [".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py"].includes(ext.toLowerCase())
        ? new RegExp(`(?:from|require\\(|import\\s+)[^\\n"']*["'\\/](?:\\.\\.?\\/)*${escapedStem}(?:["'\\/]|\\.[a-z]+["'])`, "i")
        : null;
    targets.push({
      rel,
      base,
      baseRe: new RegExp(`(?:^|["'\\s\\/=(])${escapedBase}(?:["'\\s?&#)>]|$)`, "i"),
      importStemRe,
      consumers: [],
    });
  }
  if (targets.length === 0) return [];

  const candidateFiles = [];
  const walk = (dir, depth) => {
    if (depth > 6 || candidateFiles.length >= maxScanFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (candidateFiles.length >= maxScanFiles) break;
      const full = path.join(dir, entry.name);
      if (isBlockedSecretPath(full) || !isInsideRoot(workspaceRoot, full)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(entry.name.toLowerCase())) continue;
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!TEXT_CONSUMER_EXTS.has(ext)) continue;
        const rel = path.relative(workspaceRoot, full).replace(/\\/g, "/");
        if (!rel || rel.startsWith("..") || isTestOrDocPath(rel)) continue;
        candidateFiles.push({ full, rel });
      }
    }
  };
  walk(workspaceRoot, 0);

  for (const cand of candidateFiles) {
    let text;
    try {
      const st = fs.statSync(cand.full);
      if (st.size === 0 || st.size > 512 * 1024) continue;
      text = fs.readFileSync(cand.full, "utf8");
    } catch {
      continue;
    }
    for (const t of targets) {
      if (cand.rel === t.rel) continue;
      if (t.baseRe.test(text) || (t.importStemRe && t.importStemRe.test(text))) {
        t.consumers.push(cand.rel);
      }
    }
  }

  return targets
    .filter((t) => t.consumers.length >= minConsumers)
    .map((t) => ({
      file: t.rel,
      totalConsumers: t.consumers.length,
      consumers: t.consumers.sort().slice(0, maxConsumersListed),
    }))
    .sort((a, b) => b.totalConsumers - a.totalConsumers)
    .slice(0, 6);
}

export function formatSharedImpactAlert(sharedList) {
  if (!Array.isArray(sharedList) || sharedList.length === 0) return "";
  const lines = [
    "SHARED-FILE RIPPLE-EFFECT ALERT (detected from workspace imports/references):",
    ...sharedList.map((s) => {
      const more = s.totalConsumers > s.consumers.length ? `, +${s.totalConsumers - s.consumers.length} more` : "";
      return `- ${s.file} -> referenced by ${s.totalConsumers} consumer(s): ${s.consumers.join(", ")}${more}`;
    }),
    "MANDATORY: Check cross-consumer ripple effects (DOM/CSS specificity, shared state, exported contracts, or layout regressions) across unmodified dependents before approving.",
  ];
  return lines.join("\n");
}

const SPAWN_REVIEWER_TOOL_DEF = {
  type: "function",
  function: {
    name: "spawn_reviewer",
    description:
      "Launch a Layer-3 independent READ-ONLY Review Subagent (configured reviewer_effort, fresh context, auto-preloaded git diff + optional screenshots) asynchronously in the background after completing a logical section/module. Continue working on the next part immediately; findings are automatically delivered for consolidation before your final wrap-up (max 3 per run).",
    parameters: {
      type: "object",
      properties: {
        label: {
          type: "string",
          description: "Short name of the completed section/module being reviewed (e.g. 'Auth middleware & session table').",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Workspace-relative file paths created or modified in this section (max 12).",
        },
        focus: {
          type: "string",
          description: "Specific invariants, risks, callers, or layout/security rules the reviewer must verify.",
        },
        screenshots: {
          type: "array",
          items: { type: "string" },
          description: "Optional workspace-relative screenshot paths (max 4, e.g. '.tmp-ui-audit/mobile-390.png') for visual audit.",
        },
      },
      required: ["label", "files", "focus"],
    },
  },
};

export { resetAgentSession };

function getGitDiffStat(workspaceRoot) {
  try {
    const out = execFileSync("git", ["-c", "safe.directory=*", "diff", "--stat"], {
      cwd: workspaceRoot,
      timeout: 3000,
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const trimmed = (out || "").trim();
    if (!trimmed) {
      return "";
    }
    const lines = trimmed.split(/\r?\n/).slice(0, 25);
    const joined = lines.join("\n");
    return joined.length > 1500 ? `${joined.slice(0, 1500)}...` : joined;
  } catch {
    return "";
  }
}

function buildAgentSystemPrompt(
  workspaceRoot,
  mode,
  maxSteps,
  extraSystemPrompt,
  reviewTier = "off",
  reviewerEffort = "max"
) {
  const osNote =
    process.platform === "win32"
      ? "Windows (shell tool runs Windows PowerShell 5.1 — use ';' instead of '&&', avoid POSIX-only flags like 'rm -rf' or 'head -n')."
      : `${process.platform} (shell tool runs /bin/sh).`;

  const modeNote =
    mode === "read_only"
      ? "READ-ONLY mode: you may ONLY inspect files and images (list_dir, find_files, grep_search, read_file, read_image). Do not claim to have edited files or run commands."
      : mode === "edit"
        ? "EDIT mode: you may inspect, create, edit, and delete files inside the workspace, but shell commands (run_command) are disabled."
        : "FULL mode: you may inspect, create, edit, delete files inside the workspace, inspect images with read_image, and execute shell commands via run_command to build/test/verify your work.";

  const lines = [
    "You are the Executor agent powered by DeepSeek V4.1 Flash 1214 (Ultrafast), carrying out concrete engineering plans and delegated tasks handed off by an Orchestrator (Planner).",
    `Workspace root: ${workspaceRoot}`,
    `OS/Shell: ${osNote}`,
    `Mode: ${modeNote}`,
    `Step budget: ${maxSteps} reasoning/tool-call steps.`,
    "",
    "Operating guidelines:",
    "1. Execute the Orchestrator's plan, scope, and negative boundaries strictly. Follow the caller's architectural decisions—do not improvise beyond the plan, and if asked to draft or edit prompts, docs, or specs, produce ONLY those outputs (never execute or implement what they describe unless explicitly instructed).",
    "2. Inspect the workspace using native list_dir, find_files, grep_search, and read_file before editing—EXCEPT files/line ranges already provided under PRELOADED WORKSPACE CONTEXT below (use those directly; do NOT re-read already-preloaded line ranges). NEVER shell out via run_command for Select-String, Get-Content, Get-ChildItem, ls, cat, or grep—native file tools are ~100x faster and execute in parallel waves without blocking barriers.",
    "3. File tools stay strictly inside the workspace root. When the plan instructs shell/CLI commands (such as git, gh, ssh, scp, or VPS checks), pass key file paths directly to CLI binaries—NEVER read, dump, or print private keys (.pem), .env secrets, or API tokens to stdout.",
    "4. Make minimal, surgical edits that match existing conventions. When making multiple changes to the same file, batch them into ONE edit_file call using the atomic edits: [...] array instead of multiple separate edit_file calls. Do not modify test files or unrelated files unless explicitly instructed.",
    "5. Batch independent tool calls in parallel within a single turn to minimize LLM round trips: group independent read-only inspections (read_file, grep_search, find_files, list_dir, read_image) together, and batch independent edit_file/write_file calls targeting different files together when their changes do not depend on each other's output. Never batch a call whose arguments depend on the output of another call in the same turn.",
    "6. In FULL mode, verify your changes with relevant commands/tests via run_command ONLY when the task involves code, builds, or tests. Scope slow verification runs intelligently: during debugging/iteration, re-run ONLY the failing test/target first until it passes, combine related flags or multiple temporary verification probes into ONE script with a short internal timeout (15-30s) and guaranteed process/browser cleanup so custom probe scripts never hang (for legitimate 1-4 min test suites, pass timeout_ms up to 300000 directly instead of detaching and polling with repeated Start-Sleep calls), and NEVER re-run unaffected test suites (e.g. backend/core tests when only unrelated assets or other modules changed since the last passing run). Run the full verification suite ONCE after fixes stabilize; if a tiny follow-up tweak only touches 1-2 isolated files after an already-green full sweep, re-verify ONLY those affected targets—HOWEVER, whenever you modify a SHARED module, helper, or stylesheet imported by multiple pages/callers, inspect its consumers via grep_search and verify cross-consumer regression across affected dependents before concluding so fixing one target never silently breaks another. Before concluding, perform a quick regression self-audit: check `git diff --stat` (no unintended edits or leftover debug files) and verify cross-file callers, imports, build manifests, and registration/config entries whenever adding new files or changing interfaces.",
    "7. On Step 1 of a multi-step task, briefly map out your execution plan, target modules, and key constraints from the Orchestrator's prompt in your reasoning before launching your initial parallel read wave. On subsequent steps, prefer concrete action and verification over prolonged deliberation—once you have enough evidence for the next tool call or fix, execute it immediately instead of re-evaluating already-verified facts. Keep final responses concise.",
    "8. If the plan contradicts the actual codebase, hits a blocker, or requires an architectural decision not covered by the plan, do NOT guess or freelance—stop cleanly and report the exact mismatch/blocker so the Orchestrator can re-plan.",
    "9. When done, hand back a clear, concise factual report to the Orchestrator covering: what you did, exact files modified/created/deleted, verification results (if applicable), and any remaining caveats, blockers, or re-plan triggers.",
    "10. Anti-drift guardrails: follow design specs, tokens, and architecture from the plan literally (never invent unrequested features or visual/decorative bloat); copy user-facing microcopy verbatim; never weaken auth/validation/security checks, alter financial/math/physics formulas, run destructive DB/infra commands, rename public API contracts, or add new dependencies unless explicitly specified in the plan.",
  ];

  if (reviewTier !== "off" && mode !== "read_only") {
    lines.push(
      `11. Layer-3 Review Subagents (${reviewTier.toUpperCase()} mode, Reviewer effort=${reviewerEffort}): The runtime automatically pipelines unreviewed file edits to a background Layer-3 reviewer when you start a verification build/test command and injects live findings mid-run if defects are caught—so you can fix them before your final full test pass. For large multi-module tasks or when attaching visual \`screenshots\`, you may also call \`spawn_reviewer\` explicitly after completing a cohesive section (max ${MAX_REVIEWERS_PER_RUN} per run) and IMMEDIATELY continue working on the next section while it audits in the background.`
    );
  }

  if (extraSystemPrompt && extraSystemPrompt.trim().length > 0) {
    lines.push("", "Additional instructions from caller:", extraSystemPrompt.trim());
  }

  return lines.join("\n");
}

function parseRawArgs(rawArgs) {
  if (typeof rawArgs === "string" && rawArgs.trim()) {
    try {
      return JSON.parse(rawArgs);
    } catch {
      return {};
    }
  }
  return rawArgs && typeof rawArgs === "object" ? rawArgs : {};
}

export function partitionToolCallsIntoWaves(toolCalls, workspaceRoot) {
  const waves = [];
  let currentWave = [];
  let waveReadKeys = new Set();
  let waveWriteKeys = new Set();
  let waveHasMutation = false;
  let waveHasDirScan = false;
  let waveHasReviewer = false;

  const flushWave = () => {
    if (currentWave.length > 0) {
      waves.push(currentWave);
      currentWave = [];
      waveReadKeys = new Set();
      waveWriteKeys = new Set();
      waveHasMutation = false;
      waveHasDirScan = false;
      waveHasReviewer = false;
    }
  };

  const normalizeTargetKey = (rawPath) => {
    if (typeof rawPath !== "string" || !rawPath.trim()) return "";
    const resolved = path.resolve(workspaceRoot || process.cwd(), rawPath.trim());
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };

  for (let idx = 0; idx < toolCalls.length; idx += 1) {
    const tc = toolCalls[idx];
    const name = tc?.function?.name || "";
    const args = parseRawArgs(tc?.function?.arguments);
    const entry = { idx, tc };

    const isMutation = name === "edit_file" || name === "write_file" || name === "delete_file";
    const isDirScan = name === "grep_search" || name === "find_files" || name === "list_dir";
    const isFileRead = name === "read_file" || name === "read_image";
    const isReviewer = name === "spawn_reviewer";
    const isFullBarrier = !isMutation && !isDirScan && !isFileRead && !isReviewer;

    if (isFullBarrier) {
      flushWave();
      waves.push([entry]);
      continue;
    }

    if (isReviewer) {
      if (waveHasMutation) {
        flushWave();
      }
      currentWave.push(entry);
      waveHasReviewer = true;
      continue;
    }

    if (isMutation) {
      const targetKey = normalizeTargetKey(args.path);
      if (
        !targetKey ||
        waveWriteKeys.has(targetKey) ||
        waveReadKeys.has(targetKey) ||
        waveHasDirScan ||
        waveHasReviewer
      ) {
        flushWave();
      }
      currentWave.push(entry);
      if (targetKey) {
        waveWriteKeys.add(targetKey);
      }
      waveHasMutation = true;
      continue;
    }

    if (isDirScan) {
      if (waveHasMutation) {
        flushWave();
      }
      currentWave.push(entry);
      waveHasDirScan = true;
      continue;
    }

    // Single-file read-only (read_file, read_image)
    const targetKey = normalizeTargetKey(args.path);
    if (targetKey && waveWriteKeys.has(targetKey)) {
      flushWave();
    }
    currentWave.push(entry);
    if (targetKey) {
      waveReadKeys.add(targetKey);
    }
  }

  flushWave();
  return waves;
}

export function isVerificationCommand(command) {
  const raw = String(command || "").trim();
  if (!raw) return false;
  const segments = raw
    .split(/[;\r\n]+|\&\&|\|\|/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const seg of segments) {
    // Pure read/search/print segments never trigger auto-pipelined review
    if (
      /^(?:select-string|get-content|get-childitem|get-process|ls\b|dir\b|cat\b|type\b|echo\b|write-output)\b/i.test(
        seg
      )
    ) {
      continue;
    }
    if (
      /\b(?:go\s+(?:test|vet|build)|npm\s+(?:test|run\s+(?:test|build|lint|check|audit|verify))|pnpm\s+(?:test|build|lint)|yarn\s+(?:test|build|lint)|bun\s+(?:test|run\s+(?:test|build))|deno\s+(?:test|check|lint)|node(?:\.exe)?['"]?\s+--test|pytest|vitest|jest|mocha|playwright|cargo\s+(?:test|check|build)|flutter\s+(?:test|analyze|build)|swift\s+(?:test|build)|zig\s+(?:build|test)|ctest\b|cmake\s+--build|make\s+(?:test|check)|rspec\b|phpunit\b|tsc\b|eslint\b|mvn\s+test|gradle\s+(?:test|check)|dotnet\s+(?:test|build)|[\w-]+-audit\.(?:mjs|js|py|sh))\b/i.test(
        seg
      )
    ) {
      return true;
    }
  }
  return false;
}

export function shouldTriggerContextHandoff({
  lastPromptTokens = 0,
  thresholdTokens = DEFAULT_CONTEXT_HANDOFF_TOKENS,
  handoffsCount = 0,
  maxHandoffs = MAX_AUTO_HANDOFFS,
  handoffFailures = 0,
  nextAllowedStep = 1,
  step = 1,
  maxSteps = 100,
  reviewConsolidationDone = false,
} = {}) {
  if (!Number.isFinite(thresholdTokens) || thresholdTokens <= 0) return false;
  if (!Number.isFinite(lastPromptTokens) || lastPromptTokens < thresholdTokens) return false;
  if (handoffsCount >= maxHandoffs) return false;
  if (handoffFailures >= MAX_AUTO_HANDOFFS) return false;
  if (step < nextAllowedStep) return false;
  if (reviewConsolidationDone) return false;
  if (maxSteps - step < HANDOFF_MIN_REMAINING_STEPS) return false;
  return true;
}

export function buildHandoffContinuationPrompt({
  originalTask,
  preloadedLabels = [],
  tracker,
  gitDiffStat = "",
  unreviewedFiles = [],
  reviewerResults = [],
  deliveredReviewerNums = new Set(),
  activeReviewersCount = 0,
  handoffBrief = "",
  segmentNum = 2,
  fromTokens = 0,
  step = 1,
  maxSteps = 100,
} = {}) {
  const created = tracker?.created ? [...tracker.created].sort() : [];
  const modified = tracker?.modified ? [...tracker.modified].sort() : [];
  const deleted = tracker?.deleted ? [...tracker.deleted].sort() : [];
  const unreviewed = Array.isArray(unreviewedFiles)
    ? [...unreviewedFiles].sort()
    : unreviewedFiles instanceof Set
      ? [...unreviewedFiles].sort()
      : [];
  const fromK = Math.round((fromTokens || 0) / 1000);

  const lines = [
    `[IN-FLIGHT CONTEXT HANDOFF -> FRESH SEGMENT #${segmentNum}]`,
    `Previous segment reached ~${fromK}K prompt tokens at step ${step}/${maxSteps} and rotated to a clean context window to maintain peak precision.`,
    "Continue seamlessly from the Remaining items below. Do NOT redo completed work or re-read files unless needed for an active edit/fix. Follow ALL constraints and negative boundaries in the Original Task strictly.",
    "",
    "=== ORIGINAL TASK & CONSTRAINTS (VERBATIM FROM ORCHESTRATOR) ===",
    String(originalTask || "").trim(),
  ];

  if (Array.isArray(preloadedLabels) && preloadedLabels.length > 0) {
    lines.push(
      "",
      `Initial preloaded context file paths (do not re-dump; inspect only if needed): ${preloadedLabels.join(", ")}`
    );
  }

  lines.push(
    "",
    "=== RUNTIME GROUND TRUTH (VERIFIED FROM DISK & EXECUTOR STATE) ===",
    `- Files created so far: ${created.length ? created.join(", ") : "none"}`,
    `- Files modified so far: ${modified.length ? modified.join(", ") : "none"}`,
    `- Files deleted so far: ${deleted.length ? deleted.join(", ") : "none"}`,
    `- Unreviewed dirty files pending Layer-3 audit: ${unreviewed.length ? unreviewed.join(", ") : "none"}`
  );

  if (gitDiffStat && gitDiffStat.trim()) {
    lines.push("", "Current git diff --stat:", "```text", gitDiffStat.trim(), "```");
  }

  const revList = Array.isArray(reviewerResults)
    ? [...reviewerResults].sort((a, b) => (a.num || 0) - (b.num || 0))
    : [];
  if (revList.length > 0 || activeReviewersCount > 0) {
    lines.push("", "Layer-3 Review Subagent Status:");
    for (const r of revList) {
      const v =
        r.verdict === "clean"
          ? "CLEAN"
          : r.verdict === "issues_found"
            ? `ISSUES_FOUND (${r.issuesCount || 1})`
            : r.verdict === "incomplete"
              ? "INCOMPLETE"
              : `ERROR (${r.error || "failed"})`;
      const deliveredTag = deliveredReviewerNums?.has?.(r.num) ? " [already delivered]" : "";
      lines.push(`- Reviewer #${r.num} (${r.effort || "max"}) '${r.label || "audit"}': ${v}${deliveredTag}`);
    }
    if (activeReviewersCount > 0) {
      lines.push(
        `- ${activeReviewersCount} background Layer-3 reviewer(s) still running — findings will be injected automatically when ready.`
      );
    }
    const pendingFindings = revList.filter(
      (r) =>
        r &&
        r.verdict === "issues_found" &&
        r.report &&
        !deliveredReviewerNums?.has?.(r.num)
    );
    if (pendingFindings.length > 0) {
      lines.push("", "Pending Layer-3 Reviewer Findings (evaluate & fix before final tests):");
      for (const r of pendingFindings) {
        lines.push(`### Reviewer #${r.num} (${r.effort || "max"}) — ${r.label}\n${r.report}`);
      }
    }
  }

  lines.push(
    "",
    `=== HANDOFF DELEGATION BRIEF FROM SEGMENT #${segmentNum - 1} ===`,
    String(handoffBrief || "").trim() || "(No narrative brief provided; continue from Original Task + Runtime Ground Truth above.)",
    "",
    "Proceed immediately with the next concrete tool call(s) to finish Remaining items and verify cleanly."
  );

  return lines.join("\n");
}

function shortBase(p) {
  const s = typeof p === "string" ? p.trim().replace(/\\/g, "/") : "";
  if (!s || s === ".") return ".";
  return path.posix.basename(s.replace(/\/+$/, "")) || s;
}

function shortPath(p) {
  const s = typeof p === "string" ? p.trim().replace(/\\/g, "/") : ".";
  return s.length > 42 ? `…${s.slice(s.length - 41)}` : s;
}

function shortCmd(cmd) {
  const s = typeof cmd === "string" ? cmd.replace(/\s+/g, " ").trim() : "";
  return s.length > 48 ? `${s.slice(0, 48)}...` : s;
}

function buildHeuristicThoughtTldr(reasoning, actionLabels = []) {
  const redacted = redactCommandSecrets(String(reasoning || ""));
  const noCode = redacted.replace(/```[\s\S]*?```/g, " ");
  const rawLines = noCode.split(/\r?\n/);
  const codeLineRe =
    /^\s*(export\s+|import\s+|const\s+|let\s+|var\s+|function\s+|return\s+|if\s*\(|for\s*\(|while\s*\(|class\s+|switch\s*\(|case\s+|try\s*\{|catch\s*\(|[\{\}\[\]\(\);]|\/\/)/;
  const proseLines = [];
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^\s*Step\s+\d+[^:]*:\s*$/.test(trimmed)) continue;
    if (codeLineRe.test(trimmed)) continue;
    if (trimmed.includes("=>") || trimmed.includes("===") || trimmed.includes("!==") || trimmed.includes("&&") || trimmed.includes("||")) {
      continue;
    }
    proseLines.push(trimmed.replace(/^Step\s+\d+[^:]*:\s*/i, ""));
  }
  const collapsed = proseLines
    .join(" ")
    .replace(/\s+/g, " ")
    .replace(/^(?:(?:okay|ok|alright|hmm+|wait|actually|now|so|well)[,.\s—-]+)+/i, "")
    .replace(/^(?:let'?s|let me|i need to|i should|i'll|i will|i'm going to|we need to|we should)\s+/i, "")
    .trim();
  const sentences = collapsed.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s.length >= 12);
  let out = "";
  for (const s of sentences) {
    const next = out ? `${out} ${s}` : s;
    if (next.length > 280) break;
    out = next;
    if (out.split(/(?<=[.!?])\s+/).length >= 2) break;
  }
  if (!out && collapsed.length >= 25) {
    out = collapsed.slice(0, 280);
  }
  out = cleanThoughtTldr(out);
  if (out.length < 25) {
    if (Array.isArray(actionLabels) && actionLabels.length > 0) {
      out = `Preparing next actions: ${actionLabels.slice(0, 4).join(", ")}.`;
    } else {
      out = "Reviewing context and preparing the next step.";
    }
  }
  return out.length > 300 ? `${out.slice(0, 297)}...` : out;
}

function formatToolStartLabel(name, rawArgs) {
  const obj = parseRawArgs(rawArgs);
  switch (name) {
    case "read_file": {
      const range = obj.start_line
        ? obj.end_line
          ? ` #L${obj.start_line}-${obj.end_line}`
          : ` #L${obj.start_line}+`
        : "";
      return `Analyzing ${shortBase(obj.path)}${range}`;
    }
    case "edit_file":
      return `Editing ${shortBase(obj.path)}`;
    case "write_file":
      return `Writing ${shortBase(obj.path)}`;
    case "delete_file":
      return `Deleting ${shortBase(obj.path)}`;
    case "grep_search":
      return `Searching "${String(obj.pattern || "").slice(0, 32)}" in ${shortPath(obj.path || ".")}`;
    case "find_files":
      return `Finding ${String(obj.pattern || "*").slice(0, 32)} in ${shortPath(obj.path || ".")}`;
    case "list_dir":
      return `Listing ${shortPath(obj.path || ".")}`;
    case "read_image":
      return `Inspecting ${shortBase(obj.path)}`;
    case "run_command":
      return `Running ${shortCmd(obj.command || "")}`;
    case "spawn_reviewer":
      return `Spawning Reviewer · ${String(obj.label || "diff audit").slice(0, 40)}`;
    default:
      return `Calling ${name}`;
  }
}

function formatToolDoneLabel(name, rawArgs, toolRes) {
  const obj = parseRawArgs(rawArgs);
  const m = toolRes?.meta;
  switch (name) {
    case "read_file":
      if (m) return `Analyzed ${m.file} #L${m.startLine}-${m.endLine}`;
      return `Analyzed ${shortBase(obj.path)}`;
    case "edit_file":
      if (!toolRes?.ok) return `Edit failed ${shortBase(obj.path)}`;
      if (m) return `Edited ${m.file} +${m.added} -${m.removed}`;
      return `Edited ${shortBase(obj.path)}`;
    case "write_file":
      if (!toolRes?.ok) return `Write failed ${shortBase(obj.path)}`;
      if (m?.kind === "created") return `Created ${m.file}`;
      if (m) return `Edited ${m.file} +${m.added} -${m.removed}`;
      return `Created ${shortBase(obj.path)}`;
    case "delete_file":
      if (!toolRes?.ok) return `Delete failed ${shortBase(obj.path)}`;
      return `Deleted ${m?.file || shortBase(obj.path)}`;
    case "grep_search":
      if (m) return `Searched "${m.pattern.slice(0, 32)}" (${m.matches} hits)`;
      return `Searched "${String(obj.pattern || "").slice(0, 32)}"`;
    case "find_files":
      if (m) return `Found ${m.matches} files (${m.pattern.slice(0, 32)})`;
      return `Found files (${String(obj.pattern || "*").slice(0, 32)})`;
    case "list_dir":
      if (m) return `Listed ${shortPath(m.path)} (${m.entries} items)`;
      return `Listed ${shortPath(obj.path || ".")}`;
    case "read_image":
      return `Inspected ${m?.file || shortBase(obj.path)}`;
    case "run_command": {
      const cmd = shortCmd(m?.command || obj.command || "");
      return toolRes?.ok ? `Ran ${cmd}` : `Ran ${cmd} (exit ${m?.exitCode ?? "err"})`;
    }
    case "spawn_reviewer":
      return m?.num
        ? `Spawned Reviewer #${m.num} · ${String(m.label || "").slice(0, 36)}`
        : `Spawned Reviewer`;
    default:
      return toolRes?.ok ? `Done ${name}` : `Failed ${name}`;
  }
}

function summarizeToolArgs(name, rawArgs) {
  let obj = {};
  if (typeof rawArgs === "string" && rawArgs.trim()) {
    try {
      obj = JSON.parse(rawArgs);
    } catch {
      return rawArgs.slice(0, 80);
    }
  } else if (rawArgs && typeof rawArgs === "object") {
    obj = rawArgs;
  }

  switch (name) {
    case "list_dir":
      return `path=${obj.path ?? "."}`;
    case "find_files":
      return `pattern=${obj.pattern ?? "*"} path=${obj.path ?? "."}`;
    case "grep_search":
      return `pattern=${JSON.stringify(obj.pattern ?? "")} path=${obj.path ?? "."}`;
    case "read_file":
      return `${obj.path ?? ""}${obj.start_line ? `:${obj.start_line}` : ""}`;
    case "read_image":
      return `${obj.path ?? ""}${obj.detail ? ` (detail=${obj.detail})` : ""}`;
    case "edit_file":
    case "write_file":
    case "delete_file":
      return `${obj.path ?? ""}`;
    case "run_command": {
      const cmd = typeof obj.command === "string" ? obj.command.replace(/\s+/g, " ").trim() : "";
      return cmd.length > 90 ? `${cmd.slice(0, 90)}...` : cmd;
    }
    case "spawn_reviewer":
      return `${String(obj.label || "diff audit").slice(0, 60)} (${Array.isArray(obj.files) ? obj.files.length : 0} files)`;
    default:
      return "";
  }
}

function accumulateUsage(totals, usage, resolvedModel = "") {
  totals.apiCalls += 1;
  if (!usage || typeof usage !== "object") {
    return;
  }
  if (typeof usage.prompt_tokens === "number") {
    totals.promptTokens += usage.prompt_tokens;
    if (usage.prompt_tokens > totals.peakPromptTokens) {
      totals.peakPromptTokens = usage.prompt_tokens;
    }
  }
  if (typeof usage.prompt_tokens_details?.cached_tokens === "number") {
    totals.cachedTokens += usage.prompt_tokens_details.cached_tokens;
  }
  if (typeof usage.completion_tokens === "number") {
    totals.completionTokens += usage.completion_tokens;
  }
  if (typeof usage.completion_tokens_details?.reasoning_tokens === "number") {
    totals.reasoningTokens += usage.completion_tokens_details.reasoning_tokens;
  }
  if (typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0) {
    totals.cost += usage.cost;
  } else {
    totals.cost += estimateFireworksCost(resolvedModel, usage);
  }
}

function formatRunSummary({
  status,
  workspaceRoot,
  mode,
  reviewTier,
  reviewerEffort = "max",
  reviewerResults = [],
  handoffs = [],
  stepsUsed,
  maxSteps,
  tracker,
  trace,
  includeTrace,
  resolvedModel,
  reasoningEffort,
  usageTotals,
  fallbackUsed,
  recoveryRetries,
  gitDiffStat,
}) {
  const modified = [...tracker.modified].sort();
  const created = [...tracker.created].sort();
  const deleted = [...tracker.deleted].sort();

  const fallbackTag = fallbackUsed ? " (fallback to standard)" : "";
  const recoveryTag = recoveryRetries > 0 ? ` | recoveries=${recoveryRetries}` : "";
  const tierTag =
    reviewTier && reviewTier !== "off"
      ? ` | layer3=${reviewTier}(${reasoningEffort}->${reviewerEffort}, ${reviewerResults.length} reviewer${reviewerResults.length === 1 ? "" : "s"})`
      : "";

  const errEntries = Array.isArray(trace) ? trace.filter((e) => !e.ok) : [];
  const errTag = errEntries.length > 0 ? `, ${errEntries.length} err` : ", 0 errors";

  const lines = [
    "### DeepSeek Agent Run Summary",
    `- Status: ${status}`,
    `- Workspace: ${workspaceRoot}`,
    `- Mode: ${mode}`,
    `- Steps: ${stepsUsed}/${maxSteps} (${trace.length} actions${errTag})`,
    `- Files created: ${created.length ? created.join(", ") : "none"}`,
    `- Files modified: ${modified.length ? modified.join(", ") : "none"}`,
    `- Files deleted: ${deleted.length ? deleted.join(", ") : "none"}`,
    `- Usage: model=${resolvedModel}${fallbackTag} | reasoning=${reasoningEffort}${tierTag} | calls=${usageTotals.apiCalls}${recoveryTag} | tokens=${usageTotals.promptTokens}/${usageTotals.completionTokens} (${usageTotals.reasoningTokens} reasoning) | cached=${usageTotals.cachedTokens} | cost=$${usageTotals.cost.toFixed(6)}`,
  ];

  if (Array.isArray(reviewerResults) && reviewerResults.length > 0) {
    lines.push("", "#### Layer 3 Review Subagents");
    for (const r of reviewerResults) {
      const dur = formatElapsedSeconds(Math.max(1, Math.round((r.durationMs || 0) / 1000)));
      const verdictText =
        r.verdict === "clean"
          ? "CLEAN"
          : r.verdict === "issues_found"
            ? `ISSUES_FOUND (${r.issuesCount})`
            : r.verdict === "incomplete"
              ? "INCOMPLETE (no verdict emitted)"
              : `ERROR (${r.error || "failed"})`;
      lines.push(`- Reviewer #${r.num} (${r.effort}) \`${r.label}\`: ${verdictText} · ${r.stepsUsed} steps · ${dur}`);
    }
  }

  if (Array.isArray(handoffs) && handoffs.length > 0) {
    const hList = handoffs
      .map((h) => `step ${h.atStep}: ${Math.round((h.fromTokens || 0) / 1000)}K -> Segment #${h.segment}`)
      .join(", ");
    lines.push(`- Context Handoffs: ${handoffs.length} (${hList})`);
  }

  if (usageTotals.peakPromptTokens >= CONTEXT_WARNING_TOKENS && (!handoffs || handoffs.length === 0)) {
    lines.push(
      `- Context Warning: Peak prompt reached ${usageTotals.peakPromptTokens} tokens (~250K+). Consider starting a fresh session_id to avoid long-context degradation.`
    );
  }

  if (gitDiffStat && created.length + modified.length + deleted.length > 0) {
    lines.push("", "#### Git Diff Stat", "```text", gitDiffStat, "```");
  }

  if (includeTrace && trace.length > 0) {
    lines.push("", "#### Tool Trace");
    for (const entry of trace) {
      const icon = entry.ok ? "OK" : "ERR";
      lines.push(`- [step ${entry.step}] ${icon} \`${entry.tool}\` ${entry.summary}`);
    }
  } else if (errEntries.length > 0) {
    lines.push("", `#### Tool Errors (${errEntries.length} of ${trace.length} actions)`);
    for (const entry of errEntries.slice(0, 20)) {
      lines.push(`- [step ${entry.step}] ERR \`${entry.tool}\` ${entry.summary}`);
    }
  }

  return lines.join("\n");
}

export async function runDeepseekAgent({
  baseUrl,
  apiKey,
  timeoutMs,
  model,
  fallbackModel = null,
  reasoningEffort = "high",
  defaultMaxTokens = 32768,
  maxTokens,
  temperature,
  topP,
  task,
  contextFiles = null,
  images = null,
  imageDetail = null,
  workspaceDir,
  mode = "full",
  reviewTier = "curve",
  reviewerEffort = "max",
  reviewerInstructions = null,
  sessionId = null,
  systemPrompt = null,
  maxSteps = 100,
  contextHandoffTokens = DEFAULT_CONTEXT_HANDOFF_TOKENS,
  includeTrace = false,
  onProgress = null,
  returnObject = false,
}) {
  if (!apiKey) {
    throw new Error("FIREWORKS_API_KEY is not set. Add it under env in your Antigravity mcp_config.json.");
  }
  if (typeof task !== "string" || task.trim().length === 0) {
    throw new Error("Parameter 'task' is required and must be a non-empty string.");
  }

  const validModes = new Set(["full", "edit", "read_only"]);
  const resolvedMode = validModes.has(mode) ? mode : "full";
  const {
    effectiveReviewTier,
    effectiveExecutorEffort,
    effectiveReviewerEffort,
  } = resolveReviewTierConfig({
    mode: resolvedMode,
    reviewTier,
    reasoningEffort,
    reviewerEffort,
  });
  const reviewerAwaitTimeoutMs =
    effectiveReviewerEffort === "max" || effectiveReviewerEffort === "xhigh"
      ? REVIEWER_DEEP_AWAIT_TIMEOUT_MS
      : REVIEWER_AWAIT_TIMEOUT_MS;
  const clampedMaxSteps = Math.max(1, Math.min(250, Number.isInteger(maxSteps) ? maxSteps : 100));
  const workspaceRoot = canonicalizeWorkspaceRoot(workspaceDir);
  const preloaded = preloadContextFiles(workspaceRoot, contextFiles);

  const sampling = resolveSampling({ reasoningEffort: effectiveExecutorEffort, temperature, topP });
  const resolvedMaxTokens = resolveMaxTokens({
    requestedMaxTokens: maxTokens,
    defaultMaxTokens,
    reasoningEffort: effectiveExecutorEffort,
  });
  const resolvedHandoffThreshold =
    Number.isFinite(contextHandoffTokens) && contextHandoffTokens >= 0
      ? contextHandoffTokens
      : DEFAULT_CONTEXT_HANDOFF_TOKENS;
  const baseCacheKey = sessionId ? `agent-${sessionId}` : `agent-run-${randomUUID().slice(0, 12)}`;
  let activeCacheKey = baseCacheKey;
  const runId = randomUUID().slice(0, 12);
  const runStartMs = Date.now();

  logEvent("run_start", {
    run_id: runId,
    tool: "Deepseek_MCP",
    workspace_dir: workspaceRoot,
    mode: resolvedMode,
    review_tier: effectiveReviewTier,
    reviewer_effort: effectiveReviewerEffort,
    session_id: sessionId,
    model,
    reasoning_effort: effectiveExecutorEffort,
    has_images: Array.isArray(images) && images.length > 0,
    preloaded_files_count: preloaded.loadedCount,
    task_preview: task,
  });

  startLiveRun({
    runId,
    task,
    workspaceDir: workspaceRoot,
    mode: resolvedMode,
    sessionId,
    model,
    reasoningEffort: effectiveExecutorEffort,
    reviewTier: effectiveReviewTier,
    reviewerEffort: effectiveReviewerEffort,
    maxSteps: clampedMaxSteps,
  });

  // Keep system prompt and tools array 100% static across the entire run for prefix caching
  const baseTools = getToolDefinitions(resolvedMode);
  const tools =
    effectiveReviewTier !== "off" ? [...baseTools, SPAWN_REVIEWER_TOOL_DEF] : baseTools;
  const tracker = {
    created: new Set(),
    modified: new Set(),
    deleted: new Set(),
  };
  const ctx = {
    workspaceRoot,
    mode: resolvedMode,
    tracker,
  };

  const trace = [];
  const usageTotals = {
    apiCalls: 0,
    promptTokens: 0,
    cachedTokens: 0,
    peakPromptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    cost: 0,
    summaryCalls: 0,
    summaryCost: 0,
  };

  const effectiveTask = preloaded.text ? `${task}\n\n${preloaded.text}` : task;
  const userPayload = buildMultimodalUserContent(effectiveTask, images, {
    workspaceRoot,
    allowOutsideWorkspace: true,
    imageDetail,
  });
  let storedTaskText =
    userPayload.labels.length > 0
      ? `${task}\n[attached ${userPayload.labels.length} image(s): ${userPayload.labels.join(", ")}]`
      : task;
  if (preloaded.loadedCount > 0) {
    storedTaskText += `\n[preloaded ${preloaded.loadedCount} file(s): ${preloaded.labels.join(", ")}]`;
  }

  const messages = [
    {
      role: "system",
      content: buildAgentSystemPrompt(
        workspaceRoot,
        resolvedMode,
        clampedMaxSteps,
        systemPrompt,
        effectiveReviewTier,
        effectiveReviewerEffort
      ),
    },
  ];
  if (sessionId) {
    messages.push(...getAgentHistory(sessionId));
  }
  messages.push({ role: "user", content: userPayload.content });

  let resolvedModel = model;
  let finalText = "";
  let status = "max_steps_reached";
  let stepsUsed = 0;
  let fallbackUsed = false;
  let recoveryRetries = 0;
  let transientRecoveryHint = null;
  let lastBatchSig = null;
  let identicalBatchStreak = 0;
  let budgetNoticeSent = false;
  let reviewConsolidationDone = false;
  let reviewerCounter = 0;
  let activeReviewersCount = 0;
  let currentSegment = 1;
  let handoffFailures = 0;
  let nextHandoffAllowedStep = 1;
  const handoffs = [];
  const unreviewedFiles = new Set();
  const inspectedImages = new Set();
  const deliveredReviewerNums = new Set();
  const pendingReviewerPromises = [];
  const reviewerResults = [];
  const parentTaskPreview = task.slice(0, 1000);

  const normalizeTrackedRelPath = (rawPath) => {
    if (typeof rawPath !== "string" || !rawPath.trim()) return "";
    const abs = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(workspaceRoot, rawPath);
    const rel = path.relative(workspaceRoot, abs).replace(/\\/g, "/");
    if (!rel || rel.startsWith("..")) return "";
    return rel;
  };

  const launchReviewerAsync = ({ label, files, focus, screenshots = [] }) => {
    reviewerCounter += 1;
    activeReviewersCount += 1;
    const num = reviewerCounter;
    const reviewerId = `${runId}:rev-${num}`;
    const cleanFiles = Array.isArray(files)
      ? files.map((f) => String(f || "").trim()).filter(Boolean).slice(0, 12)
      : [];
    for (const f of cleanFiles) {
      const rel = normalizeTrackedRelPath(f);
      if (rel) unreviewedFiles.delete(rel);
    }
    const cleanScreenshots = Array.isArray(screenshots)
      ? screenshots.map((s) => String(s || "").trim()).filter(Boolean).slice(0, 4)
      : [];
    const cleanLabel = String(label || `Review #${num}`).trim().slice(0, 100);

    upsertLiveReviewer(runId, {
      id: reviewerId,
      num,
      label: cleanLabel,
      effort: effectiveReviewerEffort,
      status: "running",
      verdict: null,
      issuesCount: 0,
      stepsUsed: 0,
      durationMs: null,
      files: cleanFiles,
      report: "",
      error: null,
    });

    const p = runReviewSubagent({
      parentRunId: runId,
      reviewerNum: num,
      label: cleanLabel,
      files: cleanFiles,
      focus: String(focus || "").trim(),
      screenshots: cleanScreenshots,
      parentTaskPreview,
      workspaceRoot,
      baseUrl,
      apiKey,
      model: resolvedModel || model,
      fallbackModel,
      timeoutMs,
      defaultMaxTokens: effectiveReviewerEffort === "max" || effectiveReviewerEffort === "xhigh" ? 32768 : 16384,
      effort: effectiveReviewerEffort,
      reviewerInstructions: reviewerInstructions || "",
      onUsage: (u, revModel, revFallback) => {
        if (revFallback) fallbackUsed = true;
        accumulateUsage(usageTotals, u, revModel || resolvedModel);
        updateLiveUsage(runId, { usageTotals, resolvedModel, fallbackUsed });
      },
    })
      .then((res) => {
        reviewerResults.push(res);
        upsertLiveReviewer(runId, res);
        return res;
      })
      .finally(() => {
        activeReviewersCount = Math.max(0, activeReviewersCount - 1);
      });

    pendingReviewerPromises.push(p);
    return { num, reviewerId, label: cleanLabel, files: cleanFiles };
  };

  const MAX_SUMMARY_CONCURRENCY = 2;
  const MAX_LLM_SUMMARIES = 100;
  let activeSummaries = 0;
  let llmSummaryCount = 0;
  const recentThoughtOpeners = [];
  const summaryQueue = [];
  const pendingSummaryPromises = [];

  const pumpSummaryQueue = () => {
    while (activeSummaries < MAX_SUMMARY_CONCURRENCY && summaryQueue.length > 0) {
      const job = summaryQueue.shift();
      activeSummaries += 1;
      const p = job()
        .catch(() => {})
        .finally(() => {
          activeSummaries -= 1;
          pumpSummaryQueue();
        });
      pendingSummaryPromises.push(p);
    }
  };

  const enqueueThoughtSummary = (stepNum, reasoningText, actionLabels, instantTldr = "") => {
    if (!needsLlmThoughtSummary(reasoningText, instantTldr)) return;
    if (llmSummaryCount >= MAX_LLM_SUMMARIES) return;
    llmSummaryCount += 1;
    const redactedReasoning = redactCommandSecrets(reasoningText);
    const targetModel = resolvedModel || model;
    summaryQueue.push(async () => {
      const sumRes = await summarizeThoughtText({
        baseUrl,
        apiKey,
        model: targetModel,
        reasoning: redactedReasoning,
        actionLabels,
        recentOpeners: [...recentThoughtOpeners],
        timeoutMs: 8000,
      });
      if (sumRes?.text) {
        const opener = (sumRes.text.trim().split(/\s+/)[0] || "").replace(/[^a-zA-Z0-9_-]/g, "");
        if (opener) {
          recentThoughtOpeners.push(opener);
          if (recentThoughtOpeners.length > 6) recentThoughtOpeners.shift();
        }
        setLiveStepThinkingSummary(runId, stepNum, sumRes.text);
      }
      if (sumRes) {
        usageTotals.summaryCalls += 1;
        if (typeof sumRes.cost === "number" && sumRes.cost > 0) {
          usageTotals.summaryCost += sumRes.cost;
          usageTotals.cost += sumRes.cost;
          updateLiveUsage(runId, { usageTotals, resolvedModel, fallbackUsed });
        }
      }
    });
    pumpSummaryQueue();
  };

  const emitProgress = (progress, message) => {
    if (typeof onProgress === "function") {
      try {
        onProgress({ progress, total: clampedMaxSteps, message });
      } catch {
        // ignore progress callback errors
      }
    }
  };

  const formatPhaseElapsed = (phase, sec) => {
    const dur = formatElapsedSeconds(sec);
    return phase === "thinking"
      ? `Thinking ${dur}`
      : phase === "tool_calls"
        ? `Preparing tools ${dur}`
        : `Writing response ${dur}`;
  };

  const fmtHeader = (step, action) => `(step ${step}/${clampedMaxSteps}): ${action}`;

  try {
    for (let step = 1; step <= clampedMaxSteps; step += 1) {
      stepsUsed = step;
      const stepStartMs = Date.now();
      startLiveStep(runId, step);
      setLiveAction(runId, "Thinking");
      emitProgress(step, fmtHeader(step, "Thinking"));

      const outgoingMessages = transientRecoveryHint
        ? [...messages, { role: "user", content: transientRecoveryHint }]
        : messages;
      transientRecoveryHint = null;

      const payload = {
        model,
        messages: outgoingMessages,
        tools,
        parallel_tool_calls: true,
        temperature: sampling.temperature,
        max_tokens: resolvedMaxTokens,
        reasoning_effort: effectiveExecutorEffort,
      };
      if (sampling.top_p !== undefined) {
        payload.top_p = sampling.top_p;
      }

      let livePhase = "thinking";
      let lastTickSec = 0;
      const elapsedTimer = setInterval(() => {
        const sec = Math.max(1, Math.floor((Date.now() - stepStartMs) / 1000));
        if (sec === lastTickSec) return;
        lastTickSec = sec;
        const act = formatPhaseElapsed(livePhase, sec);
        setLiveAction(runId, act);
        emitProgress(step, fmtHeader(step, act));
      }, 1000);
      let res;
      try {
        res = await callFireworksChatStream({
          baseUrl,
          apiKey,
          timeoutMs,
          payload,
          cacheKey: activeCacheKey,
          fallbackModel,
          onHeartbeat: ({ phase }) => {
            livePhase = phase;
          },
          onDelta: (d) => {
            if (d?.type === "reasoning") livePhase = "thinking";
            else if (d?.type === "tool_call_delta") livePhase = "tool_calls";
            else if (d?.type === "content") livePhase = "writing";
            appendLiveDelta(runId, step, d);
          },
        });
      } finally {
        clearInterval(elapsedTimer);
      }

      const thoughtMs = res.latencyMs || (Date.now() - stepStartMs);
      resolvedModel = res.model || resolvedModel;
      if (res.fallbackUsed) {
        fallbackUsed = true;
      }
      accumulateUsage(usageTotals, res.usage, resolvedModel);
      updateLiveUsage(runId, { usageTotals, resolvedModel, fallbackUsed });

      const finishReason = res.finish_reason;
      const toolCalls = Array.isArray(res.message?.tool_calls) ? res.message.tool_calls : [];
      const sanitized = sanitizeContent(res.message?.content, res.message?.reasoning_content);
      const content = sanitized.content;
      const reasoningContent = sanitized.reasoning;
      if (reasoningContent.length > 0) {
        const thoughtSec = Math.max(1, Math.round(thoughtMs / 1000));
        const act = `Thought ${formatElapsedSeconds(thoughtSec)}`;
        setLiveAction(runId, act);
        emitProgress(step, fmtHeader(step, act));
      }
      const dsmlLeak = toolCalls.length === 0 && detectRawDsmlLeak(content);
      const loopDetected =
        toolCalls.length === 0 &&
        (detectRepetitionLoop(reasoningContent) || detectRepetitionLoop(content));

      logEvent("llm_step", {
        run_id: runId,
        tool: "Deepseek_MCP",
        step,
        model_requested: model,
        model_used: resolvedModel,
        fallback_used: Boolean(res.fallbackUsed),
        http_retries: res.httpRetries ?? 0,
        latency_ms: res.latencyMs ?? 0,
        finish_reason: finishReason,
        prompt_tokens: res.usage?.prompt_tokens ?? 0,
        cached_tokens: res.usage?.prompt_tokens_details?.cached_tokens ?? 0,
        completion_tokens: res.usage?.completion_tokens ?? 0,
        reasoning_tokens: res.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
        cost: res.usage?.cost ?? 0,
        tool_calls_count: toolCalls.length,
        think_leak: sanitized.strippedThinkLeak,
        dsml_leak: dsmlLeak,
        loop_detected: loopDetected,
      });

      if (toolCalls.length > 0) {
        const batchSig = toolCalls
          .map((tc) => `${tc?.function?.name || ""}:${tc?.function?.arguments ?? "{}"}`)
          .join("|");
        if (batchSig === lastBatchSig) {
          identicalBatchStreak += 1;
        } else {
          lastBatchSig = batchSig;
          identicalBatchStreak = 1;
        }

        if (identicalBatchStreak >= 4) {
          const reason = "identical tool-call batch repeated 4 consecutive times";
          console.error(`[fireworks-mcp] agent step ${step} circuit breaker: ${reason}`);
          logEvent("recovery", {
            run_id: runId,
            step,
            retry_num: recoveryRetries + 1,
            reason,
          });
          if (recoveryRetries < MAX_RECOVERY_RETRIES && step < clampedMaxSteps) {
            recoveryRetries += 1;
            identicalBatchStreak = 0;
            lastBatchSig = null;
            emitProgress(
              step,
              fmtHeader(step, `Circuit breaker retry ${recoveryRetries}/${MAX_RECOVERY_RETRIES}`)
            );
            transientRecoveryHint =
              "You repeated the exact same tool call 4 consecutive times. Stop repeating that call—try a different approach or summarize what is blocking you.";
            continue;
          }
          status = "stuck_loop_stopped";
          break;
        }

        // Preserve reasoning_content + tool_calls within the active tool loop per DeepSeek V4.1 spec
        const assistantMsg = {
          role: "assistant",
          content: content || null,
          tool_calls: toolCalls,
        };
        if (reasoningContent) {
          assistantMsg.reasoning_content = reasoningContent;
        }
        messages.push(assistantMsg);

        const execOne = async (tc) => {
          const name = tc?.function?.name || "";
          const rawArgs = tc?.function?.arguments ?? "{}";
          const summary = summarizeToolArgs(name, rawArgs);
          const startLabel = formatToolStartLabel(name, rawArgs);
          const tcId = tc?.id || `${step}-${name}-${Math.random().toString(36).slice(2, 6)}`;
          startLiveToolCall(runId, step, { id: tcId, name, summary, actionLabel: startLabel });
          emitProgress(step, fmtHeader(step, startLabel));
          const t0 = Date.now();
          let toolRes;
          if (name === "spawn_reviewer") {
            const parsed = parseRawArgs(rawArgs);
            const revCap = getMaxReviewersBudget(handoffs.length);
            if (effectiveReviewTier === "off") {
              toolRes = {
                ok: false,
                output: "Error: Layer-3 review subagents are disabled for this run (review_tier='off').",
              };
            } else if (reviewerCounter >= revCap) {
              toolRes = {
                ok: false,
                output: `Error: Maximum ${revCap} review subagents reached for this run. Finish remaining edits and consolidate existing reviewer findings.`,
              };
            } else {
              const info = launchReviewerAsync({
                label: parsed.label,
                files: parsed.files,
                focus: parsed.focus,
                screenshots: parsed.screenshots,
              });
              toolRes = {
                ok: true,
                output: `Layer-3 Review Subagent #${info.num} ('${info.label}', read-only, reasoning_effort=${effectiveReviewerEffort}, ${info.files.length} files) launched asynchronously in background. Do NOT call Start-Sleep to wait for it—continue with your next task section or wrap up immediately; the runtime awaits all active reviewers and consolidates findings automatically.`,
                meta: {
                  kind: "spawn_reviewer",
                  num: info.num,
                  label: info.label,
                  filesCount: info.files.length,
                },
              };
            }
          } else {
            toolRes = await executeWorkspaceTool(name, rawArgs, ctx);
            if (toolRes.ok) {
              if (name === "edit_file" || name === "write_file") {
                const rel = normalizeTrackedRelPath(parseRawArgs(rawArgs).path);
                if (rel) unreviewedFiles.add(rel);
              } else if (name === "delete_file") {
                const rel = normalizeTrackedRelPath(parseRawArgs(rawArgs).path);
                if (rel) unreviewedFiles.delete(rel);
              } else if (name === "read_image") {
                const rel = normalizeTrackedRelPath(parseRawArgs(rawArgs).path);
                if (rel) inspectedImages.add(rel);
              }
            }
          }
          const durationMs = Date.now() - t0;
          const doneLabel = formatToolDoneLabel(name, rawArgs, toolRes);
          finishLiveToolCall(runId, step, tcId, {
            ok: toolRes.ok,
            durationMs,
            outputPreview: toolRes.output,
            actionLabel: doneLabel,
            meta: toolRes.meta || null,
          });
          emitProgress(step, fmtHeader(step, doneLabel));
          logEvent("tool_exec", {
            run_id: runId,
            step,
            tool_name: name,
            args_summary: summary,
            ok: toolRes.ok,
            duration_ms: durationMs,
            error_preview: toolRes.ok ? null : toolRes.output,
          });
          return { tc, name, rawArgs, summary, doneLabel, res: toolRes };
        };

        const waves = partitionToolCallsIntoWaves(toolCalls, workspaceRoot);
        const toolResults = new Array(toolCalls.length);
        for (const wave of waves) {
          const collectAuditScreenshots = (filesList) => {
            if (!hasUiFiles(filesList) && inspectedImages.size === 0) return [];
            const recentDisk = findRecentAuditScreenshots(workspaceRoot, runStartMs, 4);
            const merged = [...recentDisk];
            for (const p of [...inspectedImages].reverse()) {
              if (merged.length >= 4) break;
              if (!merged.includes(p)) merged.push(p);
            }
            return merged.slice(0, 4);
          };

          // Event-driven Auto-Pipeline: when transitioning from edits to a verification test/build command,
          // automatically launch a background Layer-3 reviewer in parallel with the shell command (0s added wait).
          if (
            wave.length === 1 &&
            wave[0].tc?.function?.name === "run_command" &&
            effectiveReviewTier !== "off" &&
            resolvedMode !== "read_only" &&
            !reviewConsolidationDone &&
            reviewerCounter < getMaxReviewersBudget(handoffs.length) &&
            activeReviewersCount === 0 &&
            unreviewedFiles.size > 0
          ) {
            const cmdStr = parseRawArgs(wave[0].tc?.function?.arguments ?? "{}").command || "";
            if (isVerificationCommand(cmdStr)) {
              const filesToReview = [...unreviewedFiles].sort().slice(0, 12);
              const autoScreens = collectAuditScreenshots(filesToReview);
              const sharedAlert = formatSharedImpactAlert(
                detectSharedFileConsumers(workspaceRoot, filesToReview)
              );
              const baseFocus =
                "Audit recently created/modified files in parallel while verification runs: check for logic/edge-case bugs, cross-file regressions, broken callers/imports/config registrations, visual defects in any attached screenshots, and strict adherence to task acceptance criteria.";
              const info = launchReviewerAsync({
                label: "Auto-pipeline diff audit",
                files: filesToReview,
                screenshots: autoScreens,
                focus: sharedAlert ? `${baseFocus}\n\n${sharedAlert}` : baseFocus,
              });
              logEvent("reviewer_auto_pipeline", {
                run_id: runId,
                step,
                reviewer_num: info.num,
                files_count: info.files.length,
                screenshots_count: autoScreens.length,
                shared_files_flagged: sharedAlert ? 1 : 0,
                trigger_cmd: shortCmd(cmdStr),
              });
            }
          }
          if (wave.length === 1) {
            toolResults[wave[0].idx] = await execOne(wave[0].tc);
          } else {
            const waveRes = await Promise.all(wave.map((w) => execOne(w.tc)));
            for (let wi = 0; wi < wave.length; wi += 1) {
              toolResults[wave[wi].idx] = waveRes[wi];
            }
          }
        }

        const attachedImages = [];
        const stepInjectedReviewerNums = [];
        for (let i = 0; i < toolResults.length; i += 1) {
          const item = toolResults[i];
          trace.push({
            step,
            tool: item.name,
            summary: item.summary,
            ok: item.res.ok,
          });
          let toolContent = item.res.output;
          // Live mid-run feedback injection: stream completed background reviewer findings to Executor immediately
          if (i === toolResults.length - 1 && effectiveReviewTier !== "off") {
            const readyFindings = reviewerResults
              .filter(
                (r) =>
                  r &&
                  r.verdict === "issues_found" &&
                  r.report &&
                  !deliveredReviewerNums.has(r.num)
              )
              .sort((a, b) => a.num - b.num);
            if (readyFindings.length > 0) {
              for (const r of readyFindings) {
                deliveredReviewerNums.add(r.num);
                stepInjectedReviewerNums.push(r.num);
              }
              const liveDigest = readyFindings
                .map(
                  (r) =>
                    `### Reviewer #${r.num} (${r.effort}) — ${r.label} [${r.issuesCount} issue(s)]\n${r.report}`
                )
                .join("\n\n");
              toolContent += `\n\n[LIVE LAYER-3 REVIEWER FEEDBACK — background audit finished]:\n${liveDigest}\n\nAction: Evaluate these findings now and fix any genuine defects BEFORE running your final full test/audit suite so you avoid redundant slow test reruns.`;
            }
          }
          if (
            !budgetNoticeSent &&
            clampedMaxSteps >= 5 &&
            step >= Math.ceil(clampedMaxSteps * 0.85) &&
            i === toolResults.length - 1
          ) {
            budgetNoticeSent = true;
            toolContent += `\n\n[Step budget notice: ${step}/${clampedMaxSteps} steps used. Prioritize finishing remaining edits, running final verification, and returning a clear handoff summary if anything remains.]`;
          }
          messages.push({
            role: "tool",
            tool_call_id: item.tc.id,
            content: toolContent,
          });
          if (item.res.attachedImage) {
            attachedImages.push(item.res.attachedImage);
          }
        }
        if (attachedImages.length > 0) {
          messages.push({
            role: "user",
            content: [
              {
                type: "text",
                text: `Attached workspace image(s) from read_image: ${attachedImages.map((img) => img.label).join(", ")}`,
              },
              ...attachedImages.map((img) => ({
                type: "image_url",
                image_url: img.detail ? { url: img.url, detail: img.detail } : { url: img.url },
              })),
            ],
          });
        }
        const stepActionLabels = toolResults.map(
          (item) => item.doneLabel || formatToolDoneLabel(item.name, item.rawArgs, item.res)
        );
        const instantTldr = reasoningContent.trim()
          ? buildHeuristicThoughtTldr(reasoningContent, stepActionLabels)
          : "";
        markLiveStepDone(runId, step, {
          content,
          reasoning: reasoningContent,
          thinkingSummary: instantTldr,
          thinkingDurationMs: thoughtMs,
        });
        enqueueThoughtSummary(step, reasoningContent, stepActionLabels, instantTldr);

        // Automatic In-Flight Context Handoff (rotates to a clean Segment #2/#3 once prompt_tokens crosses threshold)
        const stepPromptTokens = res.usage?.prompt_tokens ?? 0;
        if (
          shouldTriggerContextHandoff({
            lastPromptTokens: stepPromptTokens,
            thresholdTokens: resolvedHandoffThreshold,
            handoffsCount: handoffs.length,
            maxHandoffs: MAX_AUTO_HANDOFFS,
            handoffFailures,
            nextAllowedStep: nextHandoffAllowedStep,
            step,
            maxSteps: clampedMaxSteps,
            reviewConsolidationDone,
          })
        ) {
          const nextSegment = currentSegment + 1;
          const fromK = Math.round(stepPromptTokens / 1000);
          emitProgress(step, fmtHeader(step, `Context handoff (${fromK}K -> Segment #${nextSegment})`));
          setLiveAction(runId, `Context handoff (${fromK}K -> Segment #${nextSegment})`);
          const hStartMs = Date.now();
          try {
            const hSampling = resolveSampling({ reasoningEffort: "low" });
            // Avoid two consecutive user messages if this step attached read_image frames as a user turn
            const hMessages = [...messages];
            const lastMsg = hMessages[hMessages.length - 1];
            if (lastMsg?.role === "user") {
              if (Array.isArray(lastMsg.content)) {
                hMessages[hMessages.length - 1] = {
                  ...lastMsg,
                  content: [...lastMsg.content, { type: "text", text: HANDOFF_EXTRACTION_PROMPT }],
                };
              } else {
                hMessages[hMessages.length - 1] = {
                  ...lastMsg,
                  content: `${String(lastMsg.content || "")}\n\n${HANDOFF_EXTRACTION_PROMPT}`,
                };
              }
            } else {
              hMessages.push({ role: "user", content: HANDOFF_EXTRACTION_PROMPT });
            }
            const hPayload = {
              model: resolvedModel || model,
              messages: hMessages,
              tools,
              tool_choice: "none",
              temperature: hSampling.temperature,
              max_tokens: 4096,
              reasoning_effort: "low",
            };
            if (hSampling.top_p !== undefined) {
              hPayload.top_p = hSampling.top_p;
            }
            let hRes;
            try {
              hRes = await callFireworksChatStream({
                baseUrl,
                apiKey,
                timeoutMs,
                payload: hPayload,
                cacheKey: activeCacheKey,
                fallbackModel,
              });
            } catch (toolChoiceErr) {
              // Graceful fallback if endpoint rejects tool_choice='none' with tools
              const { tools: _t, tool_choice: _tc, ...plainPayload } = hPayload;
              hRes = await callFireworksChatStream({
                baseUrl,
                apiKey,
                timeoutMs,
                payload: plainPayload,
                cacheKey: activeCacheKey,
                fallbackModel,
              });
            }
            resolvedModel = hRes.model || resolvedModel;
            if (hRes.fallbackUsed) fallbackUsed = true;
            accumulateUsage(usageTotals, hRes.usage, resolvedModel);
            updateLiveUsage(runId, { usageTotals, resolvedModel, fallbackUsed });
            let hSanitized = sanitizeContent(
              hRes.message?.content,
              hRes.message?.reasoning_content
            );
            if (!hSanitized.content.trim() && Array.isArray(hRes.message?.tool_calls) && hRes.message.tool_calls.length > 0) {
              const { tools: _t, tool_choice: _tc, ...plainPayload } = hPayload;
              hRes = await callFireworksChatStream({
                baseUrl,
                apiKey,
                timeoutMs,
                payload: plainPayload,
                cacheKey: activeCacheKey,
                fallbackModel,
              });
              resolvedModel = hRes.model || resolvedModel;
              if (hRes.fallbackUsed) fallbackUsed = true;
              accumulateUsage(usageTotals, hRes.usage, resolvedModel);
              updateLiveUsage(runId, { usageTotals, resolvedModel, fallbackUsed });
              hSanitized = sanitizeContent(
                hRes.message?.content,
                hRes.message?.reasoning_content
              );
            }
            const hDurationMs = Date.now() - hStartMs;
            logEvent("llm_step", {
              run_id: runId,
              tool: "Deepseek_MCP",
              step,
              handoff_summary: true,
              segment: nextSegment,
              model_requested: model,
              model_used: resolvedModel,
              fallback_used: Boolean(hRes.fallbackUsed),
              http_retries: hRes.httpRetries ?? 0,
              latency_ms: hRes.latencyMs ?? hDurationMs,
              finish_reason: hRes.finish_reason,
              prompt_tokens: hRes.usage?.prompt_tokens ?? 0,
              cached_tokens: hRes.usage?.prompt_tokens_details?.cached_tokens ?? 0,
              completion_tokens: hRes.usage?.completion_tokens ?? 0,
              reasoning_tokens: hRes.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
              cost: hRes.usage?.cost ?? 0,
              tool_calls_count: 0,
              think_leak: hSanitized.strippedThinkLeak,
              dsml_leak: false,
              loop_detected: false,
            });

            const brief = hSanitized.content.trim();
            if (brief.length > 0) {
              // Any reviewer findings injected on THIS exact step have not been acted on yet—
              // unmark them briefly so their verbatim report is embedded directly in Segment #nextSegment.
              for (const num of stepInjectedReviewerNums) {
                deliveredReviewerNums.delete(num);
              }
              const liveDiffStat =
                tracker.created.size + tracker.modified.size + tracker.deleted.size > 0
                  ? getGitDiffStat(workspaceRoot)
                  : "";
              const continuationText = buildHandoffContinuationPrompt({
                originalTask: task,
                preloadedLabels: preloaded.labels,
                tracker,
                gitDiffStat: liveDiffStat,
                unreviewedFiles,
                reviewerResults,
                deliveredReviewerNums,
                activeReviewersCount,
                handoffBrief: brief,
                segmentNum: nextSegment,
                fromTokens: stepPromptTokens,
                step,
                maxSteps: clampedMaxSteps,
              });
              // Mark any undelivered ISSUES_FOUND reviewer reports that were just embedded into continuationText
              for (const r of reviewerResults) {
                if (r && r.verdict === "issues_found" && r.report && !deliveredReviewerNums.has(r.num)) {
                  deliveredReviewerNums.add(r.num);
                }
              }
              const nextUserPayload = buildMultimodalUserContent(continuationText, images, {
                workspaceRoot,
                allowOutsideWorkspace: true,
                imageDetail,
              });
              // Reset messages[] cleanly to [original system prompt, fresh continuation user message]
              messages.length = 1;
              messages.push({ role: "user", content: nextUserPayload.content });
              currentSegment = nextSegment;
              activeCacheKey = `${baseCacheKey}-seg${currentSegment}`;
              identicalBatchStreak = 0;
              lastBatchSig = null;

              const hMeta = {
                num: handoffs.length + 1,
                segment: currentSegment,
                atStep: step,
                fromTokens: stepPromptTokens,
                brief,
                durationMs: hDurationMs,
              };
              handoffs.push(hMeta);
              recordLiveHandoff(runId, hMeta);
              logEvent("context_handoff", {
                run_id: runId,
                step,
                handoff_num: hMeta.num,
                segment: currentSegment,
                from_prompt_tokens: stepPromptTokens,
                brief_chars: brief.length,
                duration_ms: hDurationMs,
                active_reviewers: activeReviewersCount,
                unreviewed_files: unreviewedFiles.size,
              });
              emitProgress(step, fmtHeader(step, `Resumed in fresh Segment #${currentSegment}`));
              setLiveAction(runId, `Resumed in fresh Segment #${currentSegment}`);
            } else {
              handoffFailures += 1;
              nextHandoffAllowedStep = step + 5;
              logEvent("context_handoff_failed", {
                run_id: runId,
                step,
                reason: "empty handoff summary response",
              });
            }
          } catch (hErr) {
            handoffFailures += 1;
            nextHandoffAllowedStep = step + 5;
            console.error(`[fireworks-mcp] context handoff at step ${step} failed:`, hErr?.message || String(hErr));
            logEvent("context_handoff_failed", {
              run_id: runId,
              step,
              reason: hErr?.message || String(hErr),
            });
          }
        }
        continue;
      }

      // Output hardening: detect raw DSML leak, degenerate repetition loops, or empty responses
      const emptyOnLength = !content.trim() && finishReason === "length";
      const emptyOnStop = !content.trim() && finishReason === "stop";

      if (
        (dsmlLeak || loopDetected || emptyOnLength || emptyOnStop) &&
        recoveryRetries < MAX_RECOVERY_RETRIES &&
        step < clampedMaxSteps
      ) {
        recoveryRetries += 1;
        const issue = dsmlLeak
          ? "raw DSML tool syntax leaked into plain text instead of structured tool calls"
          : loopDetected
            ? "a repetitive reasoning/output loop was detected"
            : emptyOnLength
              ? "max_tokens was hit before emitting final content"
              : "empty final content was returned after stop";
        console.error(
          `[fireworks-mcp] agent step ${step} recovery retry ${recoveryRetries}/${MAX_RECOVERY_RETRIES}: ${issue}`
        );
        logEvent("recovery", {
          run_id: runId,
          step,
          retry_num: recoveryRetries,
          reason: issue,
        });
        emitProgress(
          step,
          fmtHeader(step, `Recovering (retry ${recoveryRetries}/${MAX_RECOVERY_RETRIES})`)
        );
        // Do NOT append the corrupted assistant turn to messages
        transientRecoveryHint = dsmlLeak
          ? "Formatting error detected in your previous attempt: tool syntax appeared as raw text instead of structured tool_calls. Emit proper structured tool calls or provide a concise plain-text final summary."
          : loopDetected
            ? "Your previous attempt entered a repetition loop. Stop repeating yourself and take the single next concrete action (either a clean tool call or a concise final summary)."
            : "Your previous attempt produced no final content. Give a concise factual final answer or emit the next concrete tool call.";
        continue;
      }

      finalText = content.trim();
      if (!finalText && reasoningContent.trim()) {
        finalText = `Note: Model returned reasoning without final content (finish_reason: ${finishReason ?? "unknown"}).\n\n<reasoning>\n${reasoningContent.trim()}\n</reasoning>`;
      } else if (!finalText) {
        finalText = `Agent finished with empty content (finish_reason: ${finishReason ?? "unknown"}).`;
      }

      // Layer-3 Looped Review Consolidation (Spot / Curve)
      if (effectiveReviewTier !== "off" && !reviewConsolidationDone && step < clampedMaxSteps) {
        const dirtyFiles = [...unreviewedFiles].sort();
        const fallbackFiles =
          dirtyFiles.length > 0
            ? dirtyFiles
            : pendingReviewerPromises.length === 0
              ? [...new Set([...tracker.created, ...tracker.modified])].sort()
              : [];

        if (fallbackFiles.length > 0 && reviewerCounter < getMaxReviewersBudget(handoffs.length)) {
          const isDelta = reviewerCounter > 0;
          const auditLabel = isDelta ? "Final delta diff audit" : "Final diff audit";
          const finalScreens =
            hasUiFiles(fallbackFiles) || inspectedImages.size > 0
              ? [
                  ...findRecentAuditScreenshots(workspaceRoot, runStartMs, 4),
                  ...[...inspectedImages].reverse(),
                ]
                  .filter((p, idx, arr) => arr.indexOf(p) === idx)
                  .slice(0, 4)
              : [];
          const finalFilesSlice = fallbackFiles.slice(0, 12);
          const finalSharedAlert = formatSharedImpactAlert(
            detectSharedFileConsumers(workspaceRoot, finalFilesSlice)
          );
          const finalBaseFocus = isDelta
            ? "Audit files modified since the previous background review for logic/edge-case bugs, cross-file regressions, visual defects in any attached screenshots, and adherence to acceptance criteria."
            : "Audit all modified/created files for logic/edge-case bugs, cross-file regressions, broken callers/imports/config registrations, visual defects in any attached screenshots, and strict adherence to task acceptance criteria.";
          emitProgress(step, fmtHeader(step, isDelta ? "Running Layer-3 delta audit" : "Running Layer-3 diff audit"));
          setLiveAction(runId, isDelta ? "Running Layer-3 delta audit" : "Running Layer-3 diff audit");
          launchReviewerAsync({
            label: auditLabel,
            files: finalFilesSlice,
            screenshots: finalScreens,
            focus: finalSharedAlert ? `${finalBaseFocus}\n\n${finalSharedAlert}` : finalBaseFocus,
          });
        }

        if (pendingReviewerPromises.length > 0) {
          emitProgress(step, fmtHeader(step, "Awaiting Layer-3 reviewers"));
          setLiveAction(runId, "Awaiting Layer-3 reviewers");
          await Promise.race([
            Promise.allSettled(pendingReviewerPromises),
            new Promise((resolve) => setTimeout(resolve, reviewerAwaitTimeoutMs)),
          ]);
        }

        reviewConsolidationDone = true;
        const flagged = reviewerResults
          .filter(
            (r) =>
              r &&
              r.verdict === "issues_found" &&
              r.report &&
              !deliveredReviewerNums.has(r.num)
          )
          .sort((a, b) => a.num - b.num);

        if (flagged.length > 0) {
          for (const r of flagged) {
            deliveredReviewerNums.add(r.num);
          }
          const instantTldr = reasoningContent.trim()
            ? buildHeuristicThoughtTldr(reasoningContent, ["Consolidating Layer-3 reviews"])
            : "";
          markLiveStepDone(runId, step, {
            content: finalText,
            reasoning: reasoningContent,
            thinkingSummary: instantTldr,
            thinkingDurationMs: thoughtMs,
          });
          enqueueThoughtSummary(step, reasoningContent, ["Consolidating Layer-3 reviews"], instantTldr);

          const draftAssistantMsg = { role: "assistant", content: finalText };
          if (reasoningContent) {
            draftAssistantMsg.reasoning_content = reasoningContent;
          }
          messages.push(draftAssistantMsg);

          const reviewDigest = flagged
            .map(
              (r) =>
                `### Reviewer #${r.num} (${r.effort}) — ${r.label} [${r.issuesCount} issue(s)]\n${r.report}`
            )
            .join("\n\n");
          messages.push({
            role: "user",
            content: [
              "LAYER-3 INDEPENDENT REVIEW FINDINGS (CONSOLIDATION PASS):",
              "Your independent high-effort review subagent(s) audited your changes and flagged the following potential defects.",
              "Carefully evaluate each finding against the actual code:",
              "- Fix every genuine bug, regression, missing allowlist, or layout defect cleanly.",
              "- If a finding is a verified false positive, note briefly why in your final report.",
              "- Re-run relevant verification tests after any fix, then emit your concise final report (do NOT call spawn_reviewer again).",
              "",
              reviewDigest,
            ].join("\n"),
          });
          emitProgress(step, fmtHeader(step, `Consolidating ${flagged.length} review(s)`));
          continue;
        }
      }

      const instantTldr = reasoningContent.trim()
        ? buildHeuristicThoughtTldr(reasoningContent, ["Preparing final summary"])
        : "";
      markLiveStepDone(runId, step, {
        content: finalText,
        reasoning: reasoningContent,
        thinkingSummary: instantTldr,
        thinkingDurationMs: thoughtMs,
      });
      enqueueThoughtSummary(step, reasoningContent, ["Preparing final summary"], instantTldr);
      status = "completed";
      break;
    }

    // Graceful wrap-up call without tools when step budget is exhausted or stuck-loop circuit breaker fired
    if (status === "max_steps_reached" || status === "stuck_loop_stopped") {
      if (pendingReviewerPromises.length > 0 && activeReviewersCount > 0) {
        emitProgress(stepsUsed, fmtHeader(stepsUsed, "Awaiting active Layer-3 reviewers"));
        setLiveAction(runId, "Awaiting active Layer-3 reviewers");
        await Promise.race([
          Promise.allSettled(pendingReviewerPromises),
          new Promise((resolve) => setTimeout(resolve, REVIEWER_MAX_STEPS_AWAIT_TIMEOUT_MS)),
        ]);
      }
      const lateFindings = reviewerResults
        .filter(
          (r) =>
            r &&
            r.verdict === "issues_found" &&
            r.report &&
            !deliveredReviewerNums.has(r.num)
        )
        .sort((a, b) => a.num - b.num);
      const lateDigest =
        lateFindings.length > 0
          ? `\n\nNOTE — Include these unaddressed Layer-3 Reviewer findings in your handoff summary:\n${lateFindings
              .map((r) => `### Reviewer #${r.num} (${r.effort}) — ${r.label}\n${r.report}`)
              .join("\n\n")}`
          : "";
      emitProgress(
        stepsUsed,
        fmtHeader(
          stepsUsed,
          status === "stuck_loop_stopped"
            ? "Loop stopped — summarizing"
            : "Max steps — summarizing"
        )
      );
      messages.push({
        role: "user",
        content:
          (status === "stuck_loop_stopped"
            ? "Execution stopped because the same tool call repeated consecutively without progress. Do NOT call any tools. Summarize clearly: what you accomplished, which files were changed/created/deleted, verification results so far, and what blocked progress."
            : "You have reached the maximum step budget. Do NOT call any tools. Summarize clearly: what you accomplished, which files were changed/created/deleted, verification results so far, and what remains.") +
          lateDigest,
      });

      try {
        const wrapPayload = {
          model,
          messages,
          temperature: sampling.temperature,
          max_tokens: resolvedMaxTokens,
          reasoning_effort: effectiveExecutorEffort,
        };
        if (sampling.top_p !== undefined) {
          wrapPayload.top_p = sampling.top_p;
        }
        const wrapRes = await callFireworksChatStream({
          baseUrl,
          apiKey,
          timeoutMs,
          payload: wrapPayload,
          cacheKey: activeCacheKey,
          fallbackModel,
          onDelta: (d) => appendLiveDelta(runId, clampedMaxSteps + 1, d),
        });
        resolvedModel = wrapRes.model || resolvedModel;
        if (wrapRes.fallbackUsed) {
          fallbackUsed = true;
        }
        accumulateUsage(usageTotals, wrapRes.usage, resolvedModel);
        updateLiveUsage(runId, { usageTotals, resolvedModel, fallbackUsed });
        const wrapSanitized = sanitizeContent(
          wrapRes.message?.content,
          wrapRes.message?.reasoning_content
        );
        logEvent("llm_step", {
          run_id: runId,
          tool: "Deepseek_MCP",
          step: clampedMaxSteps + 1,
          wrap_up: true,
          model_requested: model,
          model_used: resolvedModel,
          fallback_used: Boolean(wrapRes.fallbackUsed),
          http_retries: wrapRes.httpRetries ?? 0,
          latency_ms: wrapRes.latencyMs ?? 0,
          finish_reason: wrapRes.finish_reason,
          prompt_tokens: wrapRes.usage?.prompt_tokens ?? 0,
          cached_tokens: wrapRes.usage?.prompt_tokens_details?.cached_tokens ?? 0,
          completion_tokens: wrapRes.usage?.completion_tokens ?? 0,
          reasoning_tokens: wrapRes.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
          cost: wrapRes.usage?.cost ?? 0,
          tool_calls_count: 0,
          think_leak: wrapSanitized.strippedThinkLeak,
          dsml_leak: false,
          loop_detected: false,
        });
        finalText = wrapSanitized.content.trim()
          ? wrapSanitized.content.trim()
          : "Reached maximum step budget before producing a final response.";
      } catch (err) {
        finalText = `Reached maximum step budget; wrap-up summary call failed: ${err.message}`;
      }
    }
  } catch (err) {
    const cacheHitPct =
      usageTotals.promptTokens > 0 ? (usageTotals.cachedTokens / usageTotals.promptTokens) * 100 : 0;
    logEvent("run_end", {
      run_id: runId,
      tool: "Deepseek_MCP",
      workspace_dir: workspaceRoot,
      mode: resolvedMode,
      handoffs_count: handoffs.length,
      segments_used: currentSegment,
      session_id: sessionId,
      model_used: resolvedModel,
      reasoning_effort: effectiveExecutorEffort,
      status: "error",
      duration_ms: Date.now() - runStartMs,
      steps_used: stepsUsed,
      max_steps: clampedMaxSteps,
      api_calls: usageTotals.apiCalls,
      prompt_tokens: usageTotals.promptTokens,
      cached_tokens: usageTotals.cachedTokens,
      cache_hit_pct: Number(cacheHitPct.toFixed(1)),
      peak_prompt_tokens: usageTotals.peakPromptTokens,
      completion_tokens: usageTotals.completionTokens,
      reasoning_tokens: usageTotals.reasoningTokens,
      cost: usageTotals.cost,
      fallback_used: fallbackUsed,
      recovery_retries: recoveryRetries,
      files_created: [...tracker.created].sort(),
      files_modified: [...tracker.modified].sort(),
      files_deleted: [...tracker.deleted].sort(),
      error_preview: err?.message || String(err),
    });
    if (pendingSummaryPromises.length > 0) {
    await Promise.race([
      Promise.allSettled(pendingSummaryPromises),
      new Promise((resolve) => setTimeout(resolve, 2500)),
    ]);
  }

  finishLiveRun(runId, {
      status: "error",
      error: err?.message || String(err),
      usageTotals,
      resolvedModel,
      fallbackUsed,
      files: {
        created: [...tracker.created].sort(),
        modified: [...tracker.modified].sort(),
        deleted: [...tracker.deleted].sort(),
      },
    });
    throw err;
  }

  if (pendingSummaryPromises.length > 0) {
    await Promise.race([
      Promise.allSettled(pendingSummaryPromises),
      new Promise((resolve) => setTimeout(resolve, 2500)),
    ]);
  }

  const cacheHitPct =
    usageTotals.promptTokens > 0 ? (usageTotals.cachedTokens / usageTotals.promptTokens) * 100 : 0;
  logEvent("run_end", {
    run_id: runId,
    tool: "Deepseek_MCP",
    workspace_dir: workspaceRoot,
    mode: resolvedMode,
    review_tier: effectiveReviewTier,
    reviewer_effort: effectiveReviewerEffort,
    reviewers_count: reviewerResults.length,
    handoffs_count: handoffs.length,
    segments_used: currentSegment,
    session_id: sessionId,
    model_used: resolvedModel,
    reasoning_effort: effectiveExecutorEffort,
    status,
    duration_ms: Date.now() - runStartMs,
    steps_used: stepsUsed,
    max_steps: clampedMaxSteps,
    api_calls: usageTotals.apiCalls,
    prompt_tokens: usageTotals.promptTokens,
    cached_tokens: usageTotals.cachedTokens,
    cache_hit_pct: Number(cacheHitPct.toFixed(1)),
    peak_prompt_tokens: usageTotals.peakPromptTokens,
    completion_tokens: usageTotals.completionTokens,
    reasoning_tokens: usageTotals.reasoningTokens,
    cost: usageTotals.cost,
    summary_calls: usageTotals.summaryCalls,
    summary_cost: usageTotals.summaryCost,
    fallback_used: fallbackUsed,
    recovery_retries: recoveryRetries,
    files_created: [...tracker.created].sort(),
    files_modified: [...tracker.modified].sort(),
    files_deleted: [...tracker.deleted].sort(),
    error_preview: null,
  });

  if (sessionId && finalText) {
    saveAgentTurn(sessionId, storedTaskText, finalText);
  }

  const gitDiffStat =
    tracker.created.size + tracker.modified.size + tracker.deleted.size > 0
      ? getGitDiffStat(workspaceRoot)
      : "";

  finishLiveRun(runId, {
    status,
    finalText,
    files: {
      created: [...tracker.created].sort(),
      modified: [...tracker.modified].sort(),
      deleted: [...tracker.deleted].sort(),
    },
    gitDiffStat,
    error: null,
    usageTotals,
    resolvedModel,
    fallbackUsed,
  });

  const summaryBlock = formatRunSummary({
    status,
    workspaceRoot,
    mode: resolvedMode,
    reviewTier: effectiveReviewTier,
    reviewerEffort: effectiveReviewerEffort,
    reviewerResults: [...reviewerResults].sort((a, b) => a.num - b.num),
    handoffs,
    stepsUsed,
    maxSteps: clampedMaxSteps,
    tracker,
    trace,
    includeTrace,
    resolvedModel,
    reasoningEffort: effectiveExecutorEffort,
    usageTotals,
    fallbackUsed,
    recoveryRetries,
    gitDiffStat,
  });

  const fullText = `${finalText}\n\n---\n\n${summaryBlock}`;
  if (returnObject) {
    return {
      text: fullText,
      structured: getLiveRunSnapshot({ runId, strict: true, surface: "inline" }),
    };
  }
  return fullText;
}
