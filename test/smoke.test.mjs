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
  findRecentAuditScreenshots,
  getMaxReviewersBudget,
  hasUiFiles,
  isVerificationCommand,
  partitionToolCallsIntoWaves,
  shouldTriggerContextHandoff,
} from "../agent.mjs";
import {
  cleanThoughtTldr,
  detectRepetitionLoop,
  formatElapsedSeconds,
  sanitizeContent,
} from "../fireworks.mjs";
import {
  appendLiveDelta,
  finishLiveRun,
  getLiveRunSnapshot,
  markLiveStepDone,
  recordLiveHandoff,
  startLiveRun,
  startLiveStep,
  upsertLiveReviewer,
} from "../live-state.mjs";
import { buildEffortDisciplineRules, parseReviewerVerdict, REVIEWER_DIFF_CAP } from "../reviewer.mjs";
import {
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

test("MCP stdio JSON-RPC initialize, tools/list, and resources/read expose v2.10.4 + cached UI", async () => {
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
  assert.equal(msgs[0].result.serverInfo.version, "2.10.4");
  const ds = msgs[1].result.tools.find((t) => t.name === "Deepseek_MCP");
  assert.ok(ds);
  assert.deepEqual(ds.inputSchema.properties.review_tier.enum, ["spot", "curve", "off"]);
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
