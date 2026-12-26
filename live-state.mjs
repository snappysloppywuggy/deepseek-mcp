import { redactCommandSecrets } from "./tools.mjs";

const MAX_RUNS = 40;
const LIVE_REASONING_CAP = 16000;
const LIVE_CONTENT_CAP = 32000;
const STEP_THINKING_CAP = 8000;
export const STEP_THINKING_SUMMARY_CAP = 2200;
const TOOL_OUTPUT_CAP = 600;
const FINAL_TEXT_CAP = 48000;
const STRICT_ENDED_GRACE_MS = 15000;
const MAX_DIFF_BYTES_PER_RUN = 150000;

function sanitizeToolMeta(run, meta) {
  if (!meta || typeof meta !== "object") return null;
  if (!Array.isArray(meta.diffHunks) || meta.diffHunks.length === 0) {
    return meta;
  }
  if ((run.diffBytesUsed || 0) >= MAX_DIFF_BYTES_PER_RUN) {
    const { diffHunks: _drop, ...rest } = meta;
    return rest;
  }
  let size = 0;
  try {
    size = JSON.stringify(meta.diffHunks).length;
  } catch {
    size = 0;
  }
  if ((run.diffBytesUsed || 0) + size > MAX_DIFF_BYTES_PER_RUN) {
    const { diffHunks: _drop, ...rest } = meta;
    return rest;
  }
  run.diffBytesUsed = (run.diffBytesUsed || 0) + size;
  return meta;
}

export function hashTask(taskStr) {
  const s = typeof taskStr === "string" ? taskStr.trim() : "";
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + (i & 0xff)), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

/** @type {Map<string, any>} */
const runs = new Map();
let latestRunId = null;

function normalizeWs(p) {
  if (typeof p !== "string") return "";
  const cleaned = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

function capTail(str, maxChars) {
  if (str.length <= maxChars) return str;
  return "…(truncated)…\n" + str.slice(str.length - maxChars);
}

function capHead(str, maxChars) {
  if (str.length <= maxChars) return str;
  return str.slice(0, maxChars) + "\n…(truncated)…";
}

export function capHeadClean(str, maxChars) {
  const s = typeof str === "string" ? str : "";
  if (s.length <= maxChars) return s;
  const slice = s.slice(0, maxChars);
  // Prefer ending on a sentence boundary within the last 25% of the budget
  const minSentenceIdx = Math.floor(maxChars * 0.72);
  let cut = -1;
  for (let i = slice.length - 1; i >= minSentenceIdx; i -= 1) {
    const ch = slice[i];
    if ((ch === "." || ch === "!" || ch === "?") && (i + 1 >= slice.length || /\s/.test(slice[i + 1]))) {
      cut = i + 1;
      break;
    }
  }
  if (cut > 0) {
    return slice.slice(0, cut).trimEnd();
  }
  // Otherwise break cleanly at the last whitespace boundary (never mid-word)
  const lastSpace = slice.search(/\s+\S*$/);
  const wordCut = lastSpace > Math.floor(maxChars * 0.6) ? slice.slice(0, lastSpace).trimEnd() : slice.trimEnd();
  return `${wordCut}…`;
}

function pruneRuns() {
  while (runs.size > MAX_RUNS) {
    const oldestKey = runs.keys().next().value;
    if (oldestKey === undefined) break;
    runs.delete(oldestKey);
  }
}

function getOrCreateStep(run, stepNum) {
  let step = run.steps.find((s) => s.step === stepNum);
  if (!step) {
    step = {
      step: stepNum,
      status: "running",
      thinking: "",
      thinkingSummary: "",
      thinkingChars: 0,
      thinkingDurationMs: 0,
      content: "",
      toolCalls: [],
      handoff: null,
      startedAt: Date.now(),
      endedAt: null,
    };
    run.steps.push(step);
  }
  return step;
}

function computeCacheHitPct(usageTotals) {
  const pt = usageTotals?.promptTokens ?? 0;
  const ct = usageTotals?.cachedTokens ?? 0;
  return pt > 0 ? Number(((ct / pt) * 100).toFixed(1)) : 0;
}

export function startLiveRun({
  runId,
  task,
  workspaceDir,
  mode,
  sessionId,
  model,
  reasoningEffort,
  reviewTier,
  reviewerEffort,
  maxSteps,
}) {
  const taskStr = typeof task === "string" ? task.trim() : "";
  const run = {
    runId,
    seq: 1,
    status: "running",
    phase: "starting",
    currentAction: "Starting",
    diffBytesUsed: 0,
    taskPreview: capHead(redactCommandSecrets(taskStr), 240),
    taskPrefix: taskStr.slice(0, 80),
    taskHash: hashTask(taskStr),
    workspaceDir: typeof workspaceDir === "string" ? workspaceDir : "",
    workspaceNorm: normalizeWs(workspaceDir),
    mode: mode || "full",
    sessionId: sessionId || null,
    model: model || "",
    reasoningEffort: reasoningEffort || "high",
    reviewTier: reviewTier || "off",
    reviewerEffort: reviewerEffort || "max",
    reviewers: [],
    handoffs: [],
    fallbackUsed: false,
    currentStep: 0,
    maxSteps: maxSteps || 100,
    startedAt: Date.now(),
    endedAt: null,
    durationMs: 0,
    liveReasoning: "",
    liveContent: "",
    steps: [],
    finalText: "",
    files: { created: [], modified: [], deleted: [] },
    gitDiffStat: "",
    error: null,
    usage: {
      apiCalls: 0,
      promptTokens: 0,
      cachedTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      cost: 0,
      cacheHitPct: 0,
    },
  };
  runs.set(runId, run);
  latestRunId = runId;
  pruneRuns();
  return run;
}

export function startLiveStep(runId, stepNum) {
  const run = runs.get(runId);
  if (!run) return;
  run.currentStep = stepNum;
  run.phase = "thinking";
  run.liveReasoning = "";
  run.liveContent = "";
  getOrCreateStep(run, stepNum);
  run.seq += 1;
}

export function appendLiveDelta(runId, stepNum, deltaObj) {
  const run = runs.get(runId);
  if (!run || !deltaObj) return;
  const step = getOrCreateStep(run, stepNum);
  if (deltaObj.type === "reasoning" && typeof deltaObj.delta === "string") {
    run.phase = "thinking";
    const clean = deltaObj.delta;
    step.thinkingChars += clean.length;
    step.thinking = capTail(step.thinking + clean, STEP_THINKING_CAP);
    run.liveReasoning = capTail(run.liveReasoning + clean, LIVE_REASONING_CAP);
    run.seq += 1;
  } else if (deltaObj.type === "content" && typeof deltaObj.delta === "string") {
    run.phase = "writing";
    const clean = deltaObj.delta;
    step.content = capTail(step.content + clean, LIVE_CONTENT_CAP);
    run.liveContent = capTail(run.liveContent + clean, LIVE_CONTENT_CAP);
    run.seq += 1;
  } else if (deltaObj.type === "tool_call_delta") {
    run.phase = "tool_calls";
    run.seq += 1;
  }
}

export function setLiveAction(runId, action) {
  const run = runs.get(runId);
  if (!run) return;
  run.currentAction = capHead(redactCommandSecrets(String(action || "")), 160);
  run.seq += 1;
}

export function startLiveToolCall(runId, stepNum, { id, name, summary, actionLabel = "", meta = null }) {
  const run = runs.get(runId);
  if (!run) return;
  run.phase = "executing_tools";
  const cleanLabel = capHead(redactCommandSecrets(String(actionLabel || "")), 160);
  run.currentAction = cleanLabel || name || "tool";
  const step = getOrCreateStep(run, stepNum);
  step.toolCalls.push({
    id,
    name: name || "tool",
    summary: capHead(redactCommandSecrets(String(summary || "")), 200),
    actionLabel: cleanLabel,
    meta: meta || null,
    status: "running",
    durationMs: null,
    outputPreview: "",
  });
  run.seq += 1;
}

export function finishLiveToolCall(runId, stepNum, id, { ok, durationMs, outputPreview, actionLabel, meta }) {
  const run = runs.get(runId);
  if (!run) return;
  const step = getOrCreateStep(run, stepNum);
  const tc = step.toolCalls.find((t) => t.id === id);
  if (tc) {
    tc.status = ok ? "ok" : "error";
    tc.durationMs = typeof durationMs === "number" ? durationMs : null;
    tc.outputPreview = capHead(redactCommandSecrets(String(outputPreview || "")), TOOL_OUTPUT_CAP);
    if (typeof actionLabel === "string" && actionLabel.length > 0) {
      tc.actionLabel = capHead(redactCommandSecrets(actionLabel), 160);
    }
    if (meta) {
      tc.meta = sanitizeToolMeta(run, meta);
    }
    run.currentAction = tc.actionLabel || run.currentAction;
  }
  run.seq += 1;
}

export function updateLiveUsage(runId, { usageTotals, resolvedModel, fallbackUsed, phase }) {
  const run = runs.get(runId);
  if (!run) return;
  if (resolvedModel) run.model = resolvedModel;
  if (fallbackUsed !== undefined) run.fallbackUsed = Boolean(fallbackUsed);
  if (phase) run.phase = phase;
  if (usageTotals) {
    run.usage = {
      apiCalls: usageTotals.apiCalls ?? 0,
      promptTokens: usageTotals.promptTokens ?? 0,
      cachedTokens: usageTotals.cachedTokens ?? 0,
      completionTokens: usageTotals.completionTokens ?? 0,
      reasoningTokens: usageTotals.reasoningTokens ?? 0,
      cost: usageTotals.cost ?? 0,
      cacheHitPct: computeCacheHitPct(usageTotals),
    };
  }
  run.seq += 1;
}

export function upsertLiveReviewer(runId, reviewerObj) {
  const run = runs.get(runId);
  if (!run || !reviewerObj || !reviewerObj.id) return;
  if (!Array.isArray(run.reviewers)) run.reviewers = [];
  const clean = {
    id: reviewerObj.id,
    num: reviewerObj.num ?? run.reviewers.length + 1,
    label: capHead(redactCommandSecrets(String(reviewerObj.label || "Review")), 120),
    effort: reviewerObj.effort || "max",
    status: reviewerObj.status || "running",
    verdict: reviewerObj.verdict || null,
    issuesCount: typeof reviewerObj.issuesCount === "number" ? reviewerObj.issuesCount : 0,
    stepsUsed: typeof reviewerObj.stepsUsed === "number" ? reviewerObj.stepsUsed : 0,
    durationMs: typeof reviewerObj.durationMs === "number" ? reviewerObj.durationMs : null,
    files: Array.isArray(reviewerObj.files) ? reviewerObj.files.slice(0, 12) : [],
    report:
      typeof reviewerObj.report === "string"
        ? capHead(redactCommandSecrets(reviewerObj.report), 6000)
        : "",
    error:
      typeof reviewerObj.error === "string" && reviewerObj.error
        ? capHead(redactCommandSecrets(reviewerObj.error), 400)
        : null,
  };
  const idx = run.reviewers.findIndex((r) => r.id === clean.id);
  if (idx >= 0) {
    run.reviewers[idx] = { ...run.reviewers[idx], ...clean };
  } else {
    run.reviewers.push(clean);
  }
  run.seq += 1;
}

export function recordLiveHandoff(runId, handoffObj) {
  const run = runs.get(runId);
  if (!run || !handoffObj) return;
  if (!Array.isArray(run.handoffs)) run.handoffs = [];
  const clean = {
    num: typeof handoffObj.num === "number" ? handoffObj.num : run.handoffs.length + 1,
    segment: typeof handoffObj.segment === "number" ? handoffObj.segment : run.handoffs.length + 2,
    atStep: typeof handoffObj.atStep === "number" ? handoffObj.atStep : run.currentStep,
    fromTokens: typeof handoffObj.fromTokens === "number" ? handoffObj.fromTokens : 0,
    brief:
      typeof handoffObj.brief === "string"
        ? capHead(redactCommandSecrets(handoffObj.brief.trim()), 4000)
        : "",
    durationMs: typeof handoffObj.durationMs === "number" ? handoffObj.durationMs : null,
  };
  run.handoffs.push(clean);
  const step = getOrCreateStep(run, clean.atStep);
  step.handoff = clean;
  run.seq += 1;
}

export function setLiveStepThinkingSummary(runId, stepNum, summary) {
  const run = runs.get(runId);
  if (!run) return;
  const step = run.steps.find((s) => s.step === stepNum);
  if (!step) return;
  if (typeof summary === "string" && summary.trim().length > 0) {
    step.thinkingSummary = capHeadClean(redactCommandSecrets(summary.trim()), STEP_THINKING_SUMMARY_CAP);
    run.seq += 1;
  }
}

export function markLiveStepDone(runId, stepNum, { content, reasoning, thinkingSummary, thinkingDurationMs } = {}) {
  const run = runs.get(runId);
  if (!run) return;
  const step = getOrCreateStep(run, stepNum);
  step.status = "done";
  step.endedAt = Date.now();
  step.thinkingDurationMs =
    typeof thinkingDurationMs === "number"
      ? thinkingDurationMs
      : Math.max(0, step.endedAt - step.startedAt);
  if (typeof content === "string" && content.length > 0) {
    step.content = capTail(redactCommandSecrets(content), LIVE_CONTENT_CAP);
  }
  if (typeof reasoning === "string" && reasoning.length > 0) {
    step.thinkingChars = Math.max(step.thinkingChars, reasoning.length);
    step.thinking = capTail(redactCommandSecrets(reasoning), STEP_THINKING_CAP);
  }
  if (typeof thinkingSummary === "string" && thinkingSummary.trim().length > 0) {
    step.thinkingSummary = capHeadClean(redactCommandSecrets(thinkingSummary.trim()), STEP_THINKING_SUMMARY_CAP);
  }
  run.seq += 1;
}

export function finishLiveRun(
  runId,
  { status, finalText, files, gitDiffStat, error, usageTotals, resolvedModel, fallbackUsed }
) {
  const run = runs.get(runId);
  if (!run) return;
  run.status = status || "completed";
  run.phase = status === "error" ? "error" : "done";
  run.endedAt = Date.now();
  run.durationMs = run.endedAt - run.startedAt;
  if (resolvedModel) run.model = resolvedModel;
  if (fallbackUsed !== undefined) run.fallbackUsed = Boolean(fallbackUsed);
  if (typeof finalText === "string") {
    run.finalText = capHead(redactCommandSecrets(finalText), FINAL_TEXT_CAP);
    run.liveContent = run.finalText;
  }
  if (files && typeof files === "object") {
    run.files = {
      created: Array.isArray(files.created) ? [...files.created] : [],
      modified: Array.isArray(files.modified) ? [...files.modified] : [],
      deleted: Array.isArray(files.deleted) ? [...files.deleted] : [],
    };
  }
  if (typeof gitDiffStat === "string") {
    run.gitDiffStat = capHead(redactCommandSecrets(gitDiffStat), 4000);
  }
  if (error) {
    run.error = redactCommandSecrets(String(error));
  }
  if (usageTotals) {
    run.usage = {
      apiCalls: usageTotals.apiCalls ?? 0,
      promptTokens: usageTotals.promptTokens ?? 0,
      cachedTokens: usageTotals.cachedTokens ?? 0,
      completionTokens: usageTotals.completionTokens ?? 0,
      reasoningTokens: usageTotals.reasoningTokens ?? 0,
      cost: usageTotals.cost ?? 0,
      cacheHitPct: computeCacheHitPct(usageTotals),
    };
  }
  run.seq += 1;
}

function buildRecentRunsList() {
  const list = [...runs.values()].reverse().slice(0, 10);
  return list.map((r) => ({
    runId: r.runId,
    status: r.status,
    taskPreview: r.taskPreview.slice(0, 80),
    startedAt: r.startedAt,
    currentStep: r.currentStep,
    maxSteps: r.maxSteps,
  }));
}

function findMatchingRun({ runId, sessionId, workspaceDir, taskPrefix, taskHash, strict = false }) {
  if (runId) {
    if (runs.has(runId)) {
      return runs.get(runId);
    }
    if (strict) {
      return null;
    }
  }
  const allDesc = [...runs.values()].reverse();
  if (strict) {
    if (!workspaceDir && !taskHash && !taskPrefix) {
      return null;
    }
    const norm = workspaceDir ? normalizeWs(workspaceDir) : "";
    const pref = typeof taskPrefix === "string" ? taskPrefix.trim().slice(0, 80) : "";
    const matches = allDesc.filter((r) => {
      if (norm && r.workspaceNorm !== norm) return false;
      if (taskHash) return r.taskHash === taskHash;
      if (pref) return r.taskPrefix.startsWith(pref);
      return false;
    });
    const sessionMatches = sessionId ? matches.filter((r) => r.sessionId === sessionId) : [];
    const pool = sessionMatches.length > 0 ? sessionMatches : matches;
    const runningMatch = pool.find((r) => r.status === "running");
    if (runningMatch) return runningMatch;
    const now = Date.now();
    const recentEnded = pool.find(
      (r) => typeof r.endedAt === "number" && now - r.endedAt <= STRICT_ENDED_GRACE_MS
    );
    return recentEnded || null;
  }
  if (sessionId) {
    const bySession = allDesc.find((r) => r.sessionId === sessionId);
    if (bySession) return bySession;
  }
  if (workspaceDir && taskPrefix) {
    const norm = normalizeWs(workspaceDir);
    const pref = taskPrefix.trim().slice(0, 80);
    const byWsTask = allDesc.find(
      (r) => r.workspaceNorm === norm && r.taskPrefix.startsWith(pref)
    );
    if (byWsTask) return byWsTask;
  }
  const running = allDesc.find((r) => r.status === "running");
  if (running) return running;
  if (latestRunId && runs.has(latestRunId)) {
    return runs.get(latestRunId);
  }
  return null;
}

export function getLiveRunSnapshot({
  runId = null,
  sessionId = null,
  workspaceDir = null,
  taskPrefix = null,
  taskHash = null,
  afterSeq = null,
  strict = false,
  surface = null,
} = {}) {
  const recentRuns = strict ? [] : buildRecentRunsList();
  const run = findMatchingRun({ runId, sessionId, workspaceDir, taskPrefix, taskHash, strict });
  if (!run) {
    return surface ? { run: null, recentRuns, surface } : { run: null, recentRuns };
  }
  if (typeof afterSeq === "number" && afterSeq === run.seq && run.status !== "running") {
    const out = {
      unchanged: true,
      runId: run.runId,
      seq: run.seq,
      status: run.status,
      recentRuns,
    };
    if (surface) out.surface = surface;
    return out;
  }
  const compactCompletedInline = surface === "inline" && run.status !== "running";
  const out = {
    unchanged: false,
    run: {
      runId: run.runId,
      seq: run.seq,
      status: run.status,
      phase: run.phase,
      currentAction: run.currentAction,
      taskPreview: run.taskPreview,
      workspaceDir: run.workspaceDir,
      mode: run.mode,
      sessionId: run.sessionId,
      model: run.model,
      reasoningEffort: run.reasoningEffort,
      reviewTier: run.reviewTier || "off",
      reviewerEffort: run.reviewerEffort || "max",
      reviewers: Array.isArray(run.reviewers) ? run.reviewers.map((r) => ({ ...r })) : [],
      handoffs: Array.isArray(run.handoffs)
        ? run.handoffs.map((h) => ({
            ...h,
            brief: compactCompletedInline ? capHead(h.brief || "", 2000) : h.brief || "",
          }))
        : [],
      fallbackUsed: run.fallbackUsed,
      currentStep: run.currentStep,
      maxSteps: run.maxSteps,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      durationMs: run.status === "running" ? Date.now() - run.startedAt : run.durationMs,
      liveReasoning:
        compactCompletedInline || !run.liveReasoning
          ? ""
          : redactCommandSecrets(run.liveReasoning),
      liveContent:
        compactCompletedInline || !run.liveContent
          ? ""
          : redactCommandSecrets(run.liveContent),
      steps: run.steps.map((s) => ({
        step: s.step,
        status: s.status,
        thinking: compactCompletedInline
          ? s.thinkingSummary
            ? ""
            : capHead(redactCommandSecrets(s.thinking || ""), 1200)
          : s.status === "running" && s.thinking
            ? redactCommandSecrets(s.thinking)
            : s.thinking,
        thinkingSummary: s.thinkingSummary || "",
        thinkingChars: s.thinkingChars,
        thinkingDurationMs: s.thinkingDurationMs || 0,
        content: compactCompletedInline
          ? ""
          : s.status === "running" && s.content
            ? redactCommandSecrets(s.content)
            : s.content,
        toolCalls: s.toolCalls.map((t) => ({ ...t })),
        handoff: s.handoff
          ? {
              ...s.handoff,
              brief: compactCompletedInline
                ? capHead(s.handoff.brief || "", 2000)
                : s.handoff.brief || "",
            }
          : null,
        startedAt: s.startedAt,
        endedAt: s.endedAt,
      })),
      finalText: compactCompletedInline ? "" : run.finalText,
      files: {
        created: [...run.files.created],
        modified: [...run.files.modified],
        deleted: [...run.files.deleted],
      },
      gitDiffStat: compactCompletedInline ? "" : run.gitDiffStat,
      error: run.error,
      usage: { ...run.usage },
    },
    recentRuns,
  };
  if (surface) out.surface = surface;
  return out;
}
