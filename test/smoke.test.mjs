import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { partitionToolCallsIntoWaves } from "../agent.mjs";
import {
  cleanThoughtTldr,
  detectRepetitionLoop,
  formatElapsedSeconds,
  sanitizeContent,
} from "../fireworks.mjs";
import {
  appendLiveDelta,
  getLiveRunSnapshot,
  startLiveRun,
  startLiveStep,
  upsertLiveReviewer,
} from "../live-state.mjs";
import { buildEffortDisciplineRules, parseReviewerVerdict } from "../reviewer.mjs";
import { executeWorkspaceTool, isBlockedSecretPath } from "../tools.mjs";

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

test("reviewer.mjs effort-aware rules & verdict parsing", () => {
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
});

test("MCP stdio JSON-RPC initialize & tools/list expose v2.9.4 + review_tier + default reviewer_effort=max", async () => {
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
  proc.stdin.end();
  await new Promise((resolve) => proc.on("close", resolve));

  const msgs = out
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(msgs[0].result.serverInfo.version, "2.9.4");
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
});
