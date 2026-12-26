import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildHandoffContinuationPrompt,
  DEFAULT_CONTEXT_HANDOFF_TOKENS,
  detectSharedFileConsumers,
  findRecentAuditScreenshots,
  formatSharedImpactAlert,
  getMaxReviewersBudget,
  hasUiFiles,
  isVerificationCommand,
  partitionToolCallsIntoWaves,
  resolveReviewTierConfig,
  shouldTriggerContextHandoff,
} from "../agent.mjs";
import {
  callFireworksChatStream,
  cleanThoughtTldr,
  detectRepetitionLoop,
  formatElapsedSeconds,
  sanitizeContent,
} from "../fireworks.mjs";
import {
  appendLiveDelta,
  capHeadClean,
  finishLiveRun,
  getLiveRunSnapshot,
  markLiveStepDone,
  recordLiveHandoff,
  startLiveRun,
  startLiveStep,
  STEP_THINKING_SUMMARY_CAP,
  upsertLiveReviewer,
} from "../live-state.mjs";
import { redactText } from "../logger.mjs";
import {
  buildEffortDisciplineRules,
  captureScopedDiff,
  parseReviewerVerdict,
  resolveSafeReviewerScreenshots,
  REVIEWER_DIFF_CAP,
} from "../reviewer.mjs";
import { getChatHistory, resetChatSession, saveChatTurn } from "../sessions.mjs";
import {
  buildSafeChildEnv,
  detectRedundantShellReadCommand,
  executeWorkspaceTool,
  isBlockedSecretPath,
} from "../tools.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

test("zero console.log across all 8 MCP runtime modules", () => {
  const runtimeFiles = [
    "server.mjs",
    "agent.mjs",
    "reviewer.mjs",
    "fireworks.mjs",
    "tools.mjs",
    "logger.mjs",
    "sessions.mjs",
    "live-state.mjs",
  ];
  for (const file of runtimeFiles) {
    const content = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
    assert.equal(
      /console\.log\s*\(/.test(content),
      false,
      `Unexpected console.log found in ${file}`
    );
  }
});

test("tools.mjs security: blocks ~/.gemini/config/*, destructive PowerShell root commands, and scrubs FIREWORKS_API_KEY in run_command", async () => {
  assert.equal(isBlockedSecretPath("C:\\Users\\alice\\.gemini\\config\\mcp_config.json"), true);
  assert.equal(isBlockedSecretPath("C:\\Users\\alice\\.gemini\\config\\hooks.json"), true);
  assert.equal(isBlockedSecretPath("/home/alice/.gemini/config"), true);
  assert.equal(isBlockedSecretPath("C:\\Users\\alice\\project\\config.json"), false);

  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "fw-mcp-test-"));
  const ctx = {
    workspaceRoot: fs.realpathSync(tmpWs),
    mode: "full",
    tracker: { created: new Set(), modified: new Set(), deleted: new Set() },
  };
  try {
    // Destructive PowerShell root command must be blocked
    const blocked = await executeWorkspaceTool(
      "run_command",
      { command: "Remove-Item -Recurse -Force C:\\" },
      ctx
    );
    assert.equal(blocked.ok, false);
    assert.match(blocked.output, /safety policy/i);

    // Non-root workspace command must NOT inherit FIREWORKS_API_KEY
    const prevKey = process.env.FIREWORKS_API_KEY;
    process.env.FIREWORKS_API_KEY = "fw_test_secret_should_not_leak_123456";
    try {
      const cmd =
        process.platform === "win32"
          ? 'if ($env:FIREWORKS_API_KEY) { "LEAKED" } else { "CLEAN" }'
          : 'if [ -n "$FIREWORKS_API_KEY" ]; then echo LEAKED; else echo CLEAN; fi';
      const res = await executeWorkspaceTool("run_command", { command: cmd }, ctx);
      assert.equal(res.ok, true);
      assert.match(res.output, /CLEAN/);
      assert.doesNotMatch(res.output, /LEAKED/);
    } finally {
      if (prevKey === undefined) delete process.env.FIREWORKS_API_KEY;
      else process.env.FIREWORKS_API_KEY = prevKey;
    }
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test("agent.mjs wave scheduler preserves dependencies while parallelizing independent calls", () => {
  const mk = (name, args) => ({
    id: `${name}-${Math.random().toString(36).slice(2, 7)}`,
    function: { name, arguments: JSON.stringify(args) },
  });

  // Read-only calls batch into 1 wave
  const wRead = partitionToolCallsIntoWaves(
    [
      mk("read_file", { path: "a.js" }),
      mk("read_file", { path: "b.js" }),
      mk("grep_search", { pattern: "foo" }),
    ],
    REPO_ROOT
  );
  assert.equal(wRead.length, 1);
  assert.equal(wRead[0].length, 3);

  // Disjoint file edits + unrelated read batch into 1 wave
  const wDisjoint = partitionToolCallsIntoWaves(
    [
      mk("edit_file", { path: "a.js" }),
      mk("write_file", { path: "b.js" }),
      mk("read_file", { path: "c.js" }),
    ],
    REPO_ROOT
  );
  assert.equal(wDisjoint.length, 1);
  assert.equal(wDisjoint[0].length, 3);

  // Same-file operations serialize
  const wConflict = partitionToolCallsIntoWaves(
    [mk("read_file", { path: "a.js" }), mk("edit_file", { path: "a.js" })],
    REPO_ROOT
  );
  assert.equal(wConflict.length, 2);

  // Disjoint edits + spawn_reviewer -> Wave 1 edits, Wave 2 reviewer
  const wRev = partitionToolCallsIntoWaves(
    [
      mk("edit_file", { path: "a.js" }),
      mk("edit_file", { path: "b.js" }),
      mk("spawn_reviewer", { label: "mod", files: ["a.js", "b.js"], focus: "bugs" }),
    ],
    REPO_ROOT
  );
  assert.equal(wRev.length, 2);
  assert.equal(wRev[0].length, 2);
  assert.equal(wRev[1].length, 1);

  // run_command is a full barrier
  const wCmd = partitionToolCallsIntoWaves(
    [
      mk("edit_file", { path: "a.js" }),
      mk("run_command", { command: "echo hi" }),
      mk("read_file", { path: "b.js" }),
    ],
    REPO_ROOT
  );
  assert.equal(wCmd.length, 3);
});

test("agent.mjs isVerificationCommand detects test/build/audit runners and ignores read-only shell commands", () => {
  assert.equal(isVerificationCommand("$env:GOFLAGS='-buildvcs=false'; go test -count=1 ./..."), true);
  assert.equal(isVerificationCommand('Write-Output "=== TEST ==="; go test -count=1 ./...'), true);
  assert.equal(isVerificationCommand("node scripts/ui-audit.mjs --only=staff --json"), true);
  assert.equal(isVerificationCommand("bun test"), true);
  assert.equal(isVerificationCommand("flutter test"), true);
  assert.equal(isVerificationCommand("cargo test --workspace"), true);
  assert.equal(isVerificationCommand("node --test pagination.test.cjs"), true);
  assert.equal(isVerificationCommand("& 'C:\\Users\\alice\\.tools\\node\\node.exe' --test dryrun/*.test.mjs"), true);
  assert.equal(isVerificationCommand("npm test"), true);
  assert.equal(isVerificationCommand("npm run build"), true);
  assert.equal(isVerificationCommand("Select-String -Path *.test.cjs -Pattern 'go test'"), false);
  assert.equal(isVerificationCommand("git status --short; git log -1 --oneline"), false);
  assert.equal(isVerificationCommand("Get-ChildItem -Recurse -File"), false);
  assert.equal(isVerificationCommand(""), false);
});

test("reviewer.mjs effort-aware rules & verdict parsing (including incomplete/empty)", () => {
  assert.match(buildEffortDisciplineRules("low"), /tactical audit/i);
  assert.match(buildEffortDisciplineRules("high"), /balanced deep audit/i);
  const maxRules = buildEffortDisciplineRules("max");
  assert.match(maxRules, /STRICT ANTI-LOOP GUARDRAILS/i);
  assert.match(maxRules, /SINGLE-PASS VERIFICATION/i);

  assert.deepEqual(parseReviewerVerdict("VERDICT: CLEAN\nAll good."), {
    verdict: "clean",
    issuesCount: 0,
  });
  assert.deepEqual(
    parseReviewerVerdict("VERDICT: ISSUES_FOUND\n1. HIGH foo\n2. MEDIUM bar"),
    { verdict: "issues_found", issuesCount: 2 }
  );
  assert.deepEqual(parseReviewerVerdict(""), { verdict: "incomplete", issuesCount: 0 });
  assert.deepEqual(parseReviewerVerdict("VERDICT: INCOMPLETE\nToken cap reached."), {
    verdict: "incomplete",
    issuesCount: 0,
  });
});

test("fireworks.mjs formatting, thought cleanup, and output hardening", () => {
  assert.equal(formatElapsedSeconds(45), "45s");
  assert.equal(formatElapsedSeconds(60), "1m");
  assert.equal(formatElapsedSeconds(100), "1m 40s");
  assert.equal(formatElapsedSeconds(3665), "1h 1m 5s");

  assert.equal(
    cleanThoughtTldr("Thought: Step 4: Auth middleware skips token validation."),
    "Auth middleware skips token validation."
  );
  assert.equal(
    cleanThoughtTldr("Para one.\n\nPara two.\n\nPara three.\n\nPara four.", 3),
    "Para one.\n\nPara two.\n\nPara three."
  );
  assert.equal(detectRepetitionLoop("Hmm. ".repeat(12) + "padding text here to exceed length threshold cleanly"), true);
  assert.equal(detectRepetitionLoop("Normal distinct engineering reasoning sentence without repetition."), false);

  const s = sanitizeContent("<think>hidden</think>Visible output", "");
  assert.equal(s.content, "Visible output");
  assert.equal(s.reasoning, "hidden");
  assert.equal(s.strippedThinkLeak, true);
});

test("live-state.mjs redacts secrets during live streaming and preserves reviewerEffort", () => {
  startLiveRun({
    runId: "smoke-live-1",
    task: "smoke test",
    workspaceDir: REPO_ROOT,
    mode: "full",
    sessionId: "smoke-sess",
    model: "deepseek-v4p1-flash-1214-ultrafast",
    reasoningEffort: "high",
    reviewTier: "spot",
    reviewerEffort: "max",
    maxSteps: 10,
  });
  startLiveStep("smoke-live-1", 1);
  appendLiveDelta("smoke-live-1", 1, {
    type: "reasoning",
    delta: "Checking key fw_abcdef1234567890abcd in env",
  });
  upsertLiveReviewer("smoke-live-1", {
    id: "smoke-live-1:rev-1",
    num: 1,
    label: "Security",
    effort: "max",
    status: "completed",
    verdict: "clean",
    issuesCount: 0,
    durationMs: 8000,
  });
  const snap = getLiveRunSnapshot({ runId: "smoke-live-1", strict: true });
  assert.equal(snap.run.reviewerEffort, "max");
  assert.equal(snap.run.reviewers[0].effort, "max");
  assert.doesNotMatch(snap.run.liveReasoning, /fw_abcdef1234567890abcd/);
  assert.match(snap.run.liveReasoning, /REDACTED_FIREWORKS_KEY/);
  assert.doesNotMatch(snap.run.steps[0].thinking, /fw_abcdef1234567890abcd/);

  // Compact completed inline snapshot strips redundant raw thinking/finalText while monitor retains them
  markLiveStepDone("smoke-live-1", 1, {
    content: "Draft text",
    reasoning: "Long raw reasoning ".repeat(200),
    thinkingSummary: "Checked env secret handling.",
    thinkingDurationMs: 1200,
  });
  finishLiveRun("smoke-live-1", {
    status: "completed",
    finalText: "Full final response for monitor",
    files: { created: [], modified: ["a.js"], deleted: [] },
    gitDiffStat: "a.js | 2 +-",
  });
  const inlineSnap = getLiveRunSnapshot({ runId: "smoke-live-1", strict: true, surface: "inline" });
  assert.equal(inlineSnap.run.steps[0].thinkingSummary, "Checked env secret handling.");
  assert.equal(inlineSnap.run.steps[0].thinking, "");
  assert.equal(inlineSnap.run.steps[0].content, "");
  assert.equal(inlineSnap.run.finalText, "");
  assert.equal(inlineSnap.run.gitDiffStat, "");

  const monitorSnap = getLiveRunSnapshot({ runId: "smoke-live-1", strict: true, surface: "monitor" });
  assert.equal(monitorSnap.run.finalText, "Full final response for monitor");
  assert.equal(monitorSnap.run.gitDiffStat, "a.js | 2 +-");
  assert.ok(monitorSnap.run.steps[0].thinking.length > 50);

  // Mid-step error fallback thinking without thinkingSummary must still redact secrets
  startLiveRun({
    runId: "smoke-err-1",
    task: "err test",
    workspaceDir: REPO_ROOT,
    mode: "full",
    model: "deepseek-v4p1-flash-1214-ultrafast",
    maxSteps: 5,
  });
  startLiveStep("smoke-err-1", 1);
  appendLiveDelta("smoke-err-1", 1, {
    type: "reasoning",
    delta: "Crash near fw_secretcrashkey12345678",
  });
  finishLiveRun("smoke-err-1", { status: "error", error: "boom" });
  const errInline = getLiveRunSnapshot({ runId: "smoke-err-1", strict: true, surface: "inline" });
  assert.doesNotMatch(errInline.run.steps[0].thinking, /fw_secretcrashkey12345678/);
  assert.match(errInline.run.steps[0].thinking, /REDACTED_FIREWORKS_KEY/);
});

test("agent.mjs auto context handoff trigger & continuation prompt preserve task, diff, and Layer-3 continuity", () => {
  assert.equal(DEFAULT_CONTEXT_HANDOFF_TOKENS, 256000);

  // Below threshold or disabled
  assert.equal(
    shouldTriggerContextHandoff({ lastPromptTokens: 255999, step: 20, maxSteps: 100 }),
    false
  );
  assert.equal(
    shouldTriggerContextHandoff({ lastPromptTokens: 300000, thresholdTokens: 0, step: 20, maxSteps: 100 }),
    false
  );
  // At/above 256K threshold with budget remaining
  assert.equal(
    shouldTriggerContextHandoff({ lastPromptTokens: 256000, step: 40, maxSteps: 100 }),
    true
  );
  // Guardrails: max 2 handoffs, skip near end of budget (<5 steps left), skip after consolidation
  assert.equal(
    shouldTriggerContextHandoff({ lastPromptTokens: 280000, handoffsCount: 2, step: 40, maxSteps: 100 }),
    false
  );
  assert.equal(
    shouldTriggerContextHandoff({ lastPromptTokens: 280000, step: 96, maxSteps: 100 }),
    false
  );
  assert.equal(
    shouldTriggerContextHandoff({
      lastPromptTokens: 280000,
      step: 40,
      maxSteps: 100,
      reviewConsolidationDone: true,
    }),
    false
  );
  // Cooldown & failure-cap guardrails after transient handoff error
  assert.equal(
    shouldTriggerContextHandoff({
      lastPromptTokens: 280000,
      step: 42,
      nextAllowedStep: 45,
      maxSteps: 100,
    }),
    false
  );
  assert.equal(
    shouldTriggerContextHandoff({
      lastPromptTokens: 280000,
      step: 45,
      nextAllowedStep: 45,
      handoffFailures: 1,
      maxSteps: 100,
    }),
    true
  );
  assert.equal(
    shouldTriggerContextHandoff({
      lastPromptTokens: 280000,
      step: 50,
      handoffFailures: 2,
      maxSteps: 100,
    }),
    false
  );

  // Continuation prompt embeds original task verbatim, live files/diff, reviewer continuity, and brief
  const prompt = buildHandoffContinuationPrompt({
    originalTask: "Implement pagination strictly without inline styles.",
    preloadedLabels: ["web/staff.js:1-90"],
    tracker: {
      created: new Set(["web/pager.js"]),
      modified: new Set(["web/staff.js"]),
      deleted: new Set(),
    },
    gitDiffStat: " web/staff.js | 12 ++++++------",
    unreviewedFiles: new Set(["web/staff.js"]),
    reviewerResults: [
      {
        num: 1,
        label: "Auto-pipeline diff audit",
        effort: "max",
        verdict: "issues_found",
        issuesCount: 1,
        report: "1. HIGH web/pager.js:14 off-by-one page clamp",
      },
    ],
    deliveredReviewerNums: new Set(),
    activeReviewersCount: 1,
    handoffBrief: "## Completed\n- Created web/pager.js\n## Remaining\n- Fix off-by-one and run tests",
    segmentNum: 2,
    fromTokens: 262144,
    step: 44,
    maxSteps: 100,
  });
  assert.match(prompt, /FRESH SEGMENT #2/);
  assert.match(prompt, /Implement pagination strictly without inline styles\./);
  assert.match(prompt, /web\/pager\.js/);
  assert.match(prompt, /web\/staff\.js/);
  assert.match(prompt, /1 background Layer-3 reviewer\(s\) still running/);
  assert.match(prompt, /off-by-one page clamp/);
  assert.match(prompt, /HANDOFF DELEGATION BRIEF FROM SEGMENT #1/);
});

test("live-state.mjs recordLiveHandoff redacts secrets and preserves handoff metadata in inline snapshot", () => {
  startLiveRun({
    runId: "smoke-handoff-1",
    task: "handoff test",
    workspaceDir: REPO_ROOT,
    mode: "full",
    model: "deepseek-v4p1-flash-1214-ultrafast",
    maxSteps: 100,
  });
  startLiveStep("smoke-handoff-1", 44);
  recordLiveHandoff("smoke-handoff-1", {
    num: 1,
    segment: 2,
    atStep: 44,
    fromTokens: 260000,
    brief: "## Completed\nChecked key fw_handoffsecret1234567890",
    durationMs: 2400,
  });
  finishLiveRun("smoke-handoff-1", { status: "completed", finalText: "Done" });
  const snap = getLiveRunSnapshot({ runId: "smoke-handoff-1", strict: true, surface: "inline" });
  assert.equal(snap.run.handoffs.length, 1);
  assert.equal(snap.run.handoffs[0].segment, 2);
  assert.equal(snap.run.steps[0].handoff.fromTokens, 260000);
  assert.doesNotMatch(snap.run.steps[0].handoff.brief, /fw_handoffsecret1234567890/);
  assert.match(snap.run.steps[0].handoff.brief, /REDACTED_FIREWORKS_KEY/);
});

test("agent.mjs v2.10.1 dynamic reviewer budget, UI file detector, and recent audit screenshot discovery", () => {
  assert.equal(getMaxReviewersBudget(0), 3);
  assert.equal(getMaxReviewersBudget(1), 4);
  assert.equal(getMaxReviewersBudget(2), 5);
  assert.equal(getMaxReviewersBudget(9), 5);

  assert.equal(hasUiFiles(["web/calendar.css"]), true);
  assert.equal(hasUiFiles(["website/app/web/staff.js"]), true);
  assert.equal(hasUiFiles(["scenes/player.tscn"]), true);
  assert.equal(hasUiFiles(["cmd/server/main.go", "internal/auth.go"]), false);

  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "fw-mcp-shot-"));
  try {
    const auditDir = path.join(tmpWs, "web", ".tmp-ui-audit");
    fs.mkdirSync(auditDir, { recursive: true });
    const oldShot = path.join(auditDir, "old.png");
    const newShot = path.join(auditDir, "desktop-1440.png");
    const ignoredNonAudit = path.join(tmpWs, "web", "logo.png");
    fs.writeFileSync(oldShot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]));
    fs.writeFileSync(newShot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 2]));
    fs.writeFileSync(ignoredNonAudit, Buffer.from([0x89, 0x50, 0x4e, 0x47, 3]));
    const pastSec = (Date.now() - 60000) / 1000;
    fs.utimesSync(oldShot, pastSec, pastSec);

    const found = findRecentAuditScreenshots(tmpWs, Date.now() - 10000, 4);
    assert.deepEqual(found, ["web/.tmp-ui-audit/desktop-1440.png"]);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test("tools.mjs v2.10.3 blocks pure shell file-read/search commands at 0ms while allowing real mutations/tests", () => {
  assert.ok(
    detectRedundantShellReadCommand("Get-ChildItem -Name; Get-ChildItem -Name web | Select-Object -First 5")
  );
  assert.ok(detectRedundantShellReadCommand("Select-String -Path web/*.js -Pattern 'renderAvatar'"));
  assert.ok(detectRedundantShellReadCommand("cd web; Get-Content staff.js | Select-Object -First 60"));
  assert.ok(detectRedundantShellReadCommand("cat src/index.js | head -n 50"));

  assert.equal(detectRedundantShellReadCommand("Get-ChildItem .tmp-*.mjs | Remove-Item -Force"), null);
  assert.equal(detectRedundantShellReadCommand("Get-Content foo.txt > bar.txt"), null);
  assert.equal(detectRedundantShellReadCommand("git status --short; git diff --stat"), null);
  assert.equal(detectRedundantShellReadCommand("node --test *.test.cjs"), null);
  assert.equal(detectRedundantShellReadCommand("Write-Output '=== TEST ==='; go test ./..."), null);
  assert.equal(REVIEWER_DIFF_CAP, 36000);
});

test("v2.11.0 curve vs spot review tier semantics & word-safe thought summary cap", () => {
  // Default curve = stepped/asymmetric effort (high -> max, or low -> max)
  assert.deepEqual(
    resolveReviewTierConfig({ mode: "full", reviewTier: "curve", reasoningEffort: "high", reviewerEffort: "max" }),
    { effectiveReviewTier: "curve", effectiveExecutorEffort: "high", effectiveReviewerEffort: "max" }
  );
  assert.deepEqual(
    resolveReviewTierConfig({ mode: "full", reviewTier: "curve", reasoningEffort: "low", reviewerEffort: "max" }),
    { effectiveReviewTier: "curve", effectiveExecutorEffort: "low", effectiveReviewerEffort: "max" }
  );
  // Spot = matched/equal reasoning effort across Executor and Reviewer
  assert.deepEqual(
    resolveReviewTierConfig({ mode: "full", reviewTier: "spot", reasoningEffort: "high", reviewerEffort: "max" }),
    { effectiveReviewTier: "spot", effectiveExecutorEffort: "high", effectiveReviewerEffort: "high" }
  );
  assert.deepEqual(
    resolveReviewTierConfig({ mode: "full", reviewTier: "spot", reasoningEffort: "max", reviewerEffort: "low" }),
    { effectiveReviewTier: "spot", effectiveExecutorEffort: "max", effectiveReviewerEffort: "max" }
  );
  assert.equal(resolveReviewTierConfig({ mode: "read_only", reviewTier: "curve" }).effectiveReviewTier, "off");

  assert.equal(STEP_THINKING_SUMMARY_CAP, 2200);
  const sample = "First sentence finishes cleanly here. Second sentence has supercalifragilistic long tail words that exceed the cap.";
  const capped = capHeadClean(sample, 70);
  assert.equal(capped.includes("supercal"), false);
  assert.equal(capped.endsWith("…") || capped.endsWith("."), true);
});

test("v2.11.0 security: reviewer path-jail blocks traversal & sibling-prefix bypass, unified redaction & multi-env scrub", () => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), "fw-mcp-sec-"));
  const wsDir = path.join(baseTmp, "proj");
  const siblingDir = path.join(baseTmp, "proj-secret");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(siblingDir, { recursive: true });
  try {
    const insideFile = path.join(wsDir, "ok.js");
    const siblingSecret = path.join(siblingDir, "leak.txt");
    const siblingShot = path.join(siblingDir, "shot.png");
    const insideShot = path.join(wsDir, "ok.png");
    fs.writeFileSync(insideFile, "export const ok = 1;\n");
    fs.writeFileSync(siblingSecret, "TOP_SECRET_SIBLING_DATA\n");
    fs.writeFileSync(siblingShot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]));
    fs.writeFileSync(insideShot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 2]));

    const realWs = fs.realpathSync(wsDir);
    const diff = captureScopedDiff(realWs, ["ok.js", "sub/../../proj-secret/leak.txt", siblingSecret]);
    assert.match(diff, /export const ok = 1/);
    assert.doesNotMatch(diff, /TOP_SECRET_SIBLING_DATA/);

    const shots = resolveSafeReviewerScreenshots(realWs, ["ok.png", siblingShot, "../proj-secret/shot.png"]);
    assert.equal(shots.length, 1);
    assert.equal(path.basename(shots[0]), "ok.png");

    // Unified secret redaction across logger.mjs & sessions.mjs
    const leaky =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----\n" +
      "sk-1234567890abcdefghij1234 ghp_1234567890abcdefghij1234 AKIAIOSFODNN7EXAMPLE " +
      "fw_abcdefgh12345678 Bearer tok_abcdef1234567890 data:image/png;base64,iVBORw0KGgo=";
    const red = redactText(leaky, 0);
    assert.doesNotMatch(red, /MIIE|sk-1234567890|ghp_1234567890|AKIAIOSFODNN7EXAMPLE|fw_abcdefgh12345678|tok_abcdef|iVBORw0KGgo/);
    assert.match(red, /REDACTED_PRIVATE_KEY/);
    assert.match(red, /REDACTED_API_KEY/);
    assert.match(red, /REDACTED_GH_TOKEN/);
    assert.match(red, /REDACTED_AWS_KEY/);
    assert.match(red, /REDACTED_IMAGE_DATA_URI/);

    const sessFile = path.join(baseTmp, "sessions-test.json");
    const prevSessEnv = process.env.FIREWORKS_SESSIONS_FILE;
    process.env.FIREWORKS_SESSIONS_FILE = sessFile;
    try {
      saveChatTurn("sec-sess-1", leaky, "ok reply");
      const savedRaw = fs.readFileSync(sessFile, "utf8");
      assert.doesNotMatch(savedRaw, /sk-1234567890|ghp_1234567890|AKIAIOSFODNN7EXAMPLE|MIIE/);
      assert.ok(getChatHistory("sec-sess-1").length >= 2);
      resetChatSession("sec-sess-1");
    } finally {
      if (prevSessEnv === undefined) delete process.env.FIREWORKS_SESSIONS_FILE;
      else process.env.FIREWORKS_SESSIONS_FILE = prevSessEnv;
    }

    // Multi-secret env scrubbing in buildSafeChildEnv
    const safeEnv = buildSafeChildEnv({
      PATH: "/usr/bin",
      FIREWORKS_API_KEY: "fw_x",
      OPENAI_API_KEY: "sk-x",
      ANTHROPIC_API_KEY: "sk-ant-x",
      AWS_SECRET_ACCESS_KEY: "aws-x",
      STRIPE_SECRET_KEY: "sk_live_x",
      NPM_TOKEN: "npm_x",
      CUSTOM_SAFE_VAR: "keep-me",
    });
    assert.equal(safeEnv.PATH, "/usr/bin");
    assert.equal(safeEnv.CUSTOM_SAFE_VAR, "keep-me");
    assert.equal(safeEnv.FIREWORKS_API_KEY, undefined);
    assert.equal(safeEnv.OPENAI_API_KEY, undefined);
    assert.equal(safeEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(safeEnv.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(safeEnv.STRIPE_SECRET_KEY, undefined);
    assert.equal(safeEnv.NPM_TOKEN, undefined);
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test("v2.11.0 mocked SSE integration: HTTP 429 triggers fallbackModel and parses reasoning + content + usage", async () => {
  let calls = 0;
  const mockFetch = async (_url, init) => {
    calls += 1;
    const body = JSON.parse(init.body);
    if (body.model === "primary-router") {
      return new Response("rate limited", { status: 429, statusText: "Too Many Requests" });
    }
    const sse = [
      'data: {"model":"fallback-std","choices":[{"delta":{"reasoning_content":"Step check "}}]}\n\n',
      'data: {"model":"fallback-std","choices":[{"delta":{"content":"All fixed."},"finish_reason":"stop"}]}\n\n',
      'data: {"model":"fallback-std","choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":40,"prompt_tokens_details":{"cached_tokens":900}}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    return new Response(sse, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };

  const res = await callFireworksChatStream({
    baseUrl: "https://mock.fireworks.local/v1",
    apiKey: "fw_mockkey1234567890",
    timeoutMs: 10000,
    payload: { model: "primary-router", messages: [{ role: "user", content: "hi" }] },
    fallbackModel: "fallback-std",
    fetchImpl: mockFetch,
  });
  assert.equal(res.fallbackUsed, true);
  assert.equal(res.model, "fallback-std");
  assert.equal(res.message.reasoning_content, "Step check ");
  assert.equal(res.message.content, "All fixed.");
  assert.equal(res.usage.prompt_tokens, 1200);
  assert.ok(calls >= 2);
});

test("v2.11.0 hooks CLI smoke: deepseek-gate-hook bypass allows edit and context-alert-hook fires once at 150K", async () => {
  const runHook = (scriptName, inputObj) =>
    new Promise((resolve, reject) => {
      const proc = spawn(process.execPath, [path.join(REPO_ROOT, scriptName)], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      proc.stdout.on("data", (d) => {
        out += d.toString();
      });
      proc.on("error", reject);
      proc.on("close", () => {
        try {
          resolve(JSON.parse(out.trim() || "{}"));
        } catch (err) {
          reject(new Error(`Invalid JSON from ${scriptName}: ${out}`));
        }
      });
      proc.stdin.write(JSON.stringify(inputObj));
      proc.stdin.end();
    });

  // 1. Bypass phrase allows native edit_file
  const gateRes = await runHook("deepseek-gate-hook.mjs", {
    toolCall: { name: "edit_file", args: { Path: path.join(REPO_ROOT, "agent.mjs") } },
    workspacePaths: [REPO_ROOT],
    lastUserInput: "run natively please",
  });
  assert.equal(gateRes.decision, "allow");

  // 2. Context-alert-hook warns once at 150K and stays silent on repeat invocation
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fw-mcp-hook-"));
  try {
    const convId = "test-conv-alert";
    const transcriptFile = path.join(tmpDir, "transcript.jsonl");
    fs.writeFileSync(
      transcriptFile,
      JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 60000, cache_read_tokens: 100000 }) + "\n"
    );
    const first = await runHook("context-alert-hook.mjs", {
      invocationNum: 0,
      conversationId: convId,
      transcriptPath: transcriptFile,
      artifactDirectoryPath: tmpDir,
    });
    const alertMd = first?.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || "";
    assert.match(alertMd, /160K|compact/i);
    const second = await runHook("context-alert-hook.mjs", {
      invocationNum: 0,
      conversationId: convId,
      transcriptPath: transcriptFile,
      artifactDirectoryPath: tmpDir,
    });
    assert.equal(second?.injectSteps, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v2.11.1 shared-file ripple-effect detector flags shared modules/CSS with >=2 consumers and ignores isolated/test files", () => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "fw-mcp-shared-"));
  try {
    fs.mkdirSync(path.join(tmpWs, "web"), { recursive: true });
    fs.writeFileSync(path.join(tmpWs, "web", "bee-calendar.css"), ".cal { display: grid; }\n");
    fs.writeFileSync(path.join(tmpWs, "web", "isolated-widget.js"), "export const x = 1;\n");
    fs.writeFileSync(path.join(tmpWs, "web", "staff.html"), '<link href="bee-calendar.css">');
    fs.writeFileSync(path.join(tmpWs, "web", "driver.html"), '<link href="bee-calendar.css">');
    fs.writeFileSync(path.join(tmpWs, "web", "area.html"), '<link href="bee-calendar.css">');
    fs.writeFileSync(path.join(tmpWs, "web", "calendar.test.cjs"), '// mentions bee-calendar.css');

    const shared = detectSharedFileConsumers(tmpWs, [
      "web/bee-calendar.css",
      "web/isolated-widget.js",
      "web/calendar.test.cjs",
    ]);
    assert.equal(shared.length, 1);
    assert.equal(shared[0].file, "web/bee-calendar.css");
    assert.equal(shared[0].totalConsumers, 3);
    assert.deepEqual(shared[0].consumers, ["web/area.html", "web/driver.html", "web/staff.html"]);

    const alert = formatSharedImpactAlert(shared);
    assert.match(alert, /SHARED-FILE RIPPLE-EFFECT ALERT/);
    assert.match(alert, /web\/bee-calendar\.css/);
    assert.match(alert, /web\/staff\.html/);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test("MCP stdio JSON-RPC initialize, tools/list, and resources/read expose v2.11.2 + cached UI", async () => {
  const proc = spawn(process.execPath, [path.join(REPO_ROOT, "server.mjs")], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  proc.stdout.on("data", (d) => {
    out += d.toString();
  });
  proc.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    }) + "\n"
  );
  proc.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n"
  );
  proc.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "resources/read",
      params: { uri: "ui://deepseek/live.html" },
    }) + "\n"
  );
  proc.stdin.end();
  await new Promise((resolve) => proc.on("close", resolve));

  const msgs = out
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(msgs[0].result.serverInfo.version, "2.11.2");
  const ds = msgs[1].result.tools.find((t) => t.name === "Deepseek_MCP");
  assert.ok(ds);
  assert.deepEqual(ds.inputSchema.properties.review_tier.enum, ["curve", "spot", "off"]);
  assert.deepEqual(ds.inputSchema.properties.reviewer_effort.enum, [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  assert.match(ds.inputSchema.properties.reviewer_effort.description, /default: 'max'/i);
  assert.ok(ds.inputSchema.properties.reviewer_instructions);
  assert.match(msgs[2].result.contents[0].text, /window\.__DS_SURFACE__="inline"/);
});
