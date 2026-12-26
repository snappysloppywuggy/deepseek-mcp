import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactCommandSecrets } from "./tools.mjs";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const LOG_DIR = process.env.FIREWORKS_LOG_DIR || path.join(MODULE_DIR, "logs");

export function getLogDir() {
  return LOG_DIR;
}

const parsedRetention = Number.parseInt(process.env.FIREWORKS_LOG_RETENTION_DAYS || "30", 10);
const RETENTION_DAYS =
  Number.isFinite(parsedRetention) && parsedRetention > 0 ? parsedRetention : 30;

let lastPrunedDateKey = null;

function formatLocalDateKey(dateObj = new Date()) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, "0");
  const d = String(dateObj.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function getLogFilePath(dateKey) {
  return path.join(LOG_DIR, `fireworks-${dateKey}.jsonl`);
}

export function redactText(input, maxLen = 400) {
  if (typeof input !== "string") {
    return input;
  }
  let s = redactCommandSecrets(input)
    .replace(/\bfw_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_KEY]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi, "Bearer [REDACTED]")
    .replace(/data:image\/[a-zA-Z+.-]+;base64,[A-Za-z0-9+/=]+/g, "[REDACTED_IMAGE_DATA_URI]");
  if (maxLen > 0 && s.length > maxLen) {
    s = `${s.slice(0, maxLen)}...`;
  }
  return s;
}

function sanitizeValue(value, depth = 0) {
  if (depth > 4) {
    return "[truncated]";
  }
  if (typeof value === "string") {
    return redactText(value, 400);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeValue(item, depth + 1));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) {
        continue;
      }
      out[k] = sanitizeValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

function pruneOldLogs(todayKey) {
  if (lastPrunedDateKey === todayKey) {
    return;
  }
  lastPrunedDateKey = todayKey;
  try {
    if (!fs.existsSync(LOG_DIR)) {
      return;
    }
    const cutoffMs = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
    const files = fs.readdirSync(LOG_DIR);
    for (const name of files) {
      const m = /^fireworks-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
      if (!m) {
        continue;
      }
      const fullPath = path.join(LOG_DIR, name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoffMs) {
          fs.unlinkSync(fullPath);
        }
      } catch {
        // ignore per-file prune errors
      }
    }
  } catch (err) {
    console.error("[fireworks-mcp] log prune failed:", err?.message || String(err));
  }
}

export function logEvent(type, data = {}) {
  try {
    const todayKey = formatLocalDateKey();
    fs.mkdirSync(LOG_DIR, { recursive: true });
    pruneOldLogs(todayKey);
    const sanitized = sanitizeValue(data);
    const record = {
      ts: new Date().toISOString(),
      type,
      ...sanitized,
    };
    fs.appendFileSync(getLogFilePath(todayKey), JSON.stringify(record) + "\n", "utf8");
  } catch (err) {
    console.error("[fireworks-mcp] logEvent write failed:", err?.message || String(err));
  }
}

function formatDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    return "-";
  }
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatLocalTime(isoTs) {
  try {
    const d = new Date(isoTs);
    if (Number.isNaN(d.getTime())) {
      return String(isoTs || "-").slice(0, 19);
    }
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    return `${formatLocalDateKey(d)} ${hh}:${mm}:${ss}`;
  } catch {
    return "-";
  }
}

export function inspectGeminiUsage({ days = 1, date = null, brainDir = null } = {}) {
  const resolvedBrainDir =
    brainDir ||
    process.env.ANTIGRAVITY_BRAIN_DIR ||
    path.join(os.homedir(), ".gemini", "antigravity", "brain");

  const now = new Date();
  let startMs;
  let endMs;
  let label;

  if (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
    const [y, m, d] = date.trim().split("-").map((n) => Number.parseInt(n, 10));
    startMs = new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
    endMs = new Date(y, m - 1, d + 1, 0, 0, 0, 0).getTime();
    label = date.trim();
  } else {
    const clampedDays = Math.max(1, Math.min(30, Number.isInteger(days) ? days : 1));
    const startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (clampedDays - 1));
    startMs = startDate.getTime();
    endMs = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    label = `last ${clampedDays} day(s)`;
  }

  if (!fs.existsSync(resolvedBrainDir)) {
    return `## Antigravity Gemini Usage & Cache Audit (${label})\n- Brain dir not found: \`${resolvedBrainDir}\`.`;
  }

  const byModel = new Map();
  const byConv = new Map();

  let dirs = [];
  try {
    dirs = fs.readdirSync(resolvedBrainDir, { withFileTypes: true });
  } catch (err) {
    return `## Antigravity Gemini Usage & Cache Audit (${label})\n- Unable to read brain dir: ${err.message}`;
  }

  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const tp = path.join(resolvedBrainDir, d.name, ".system_generated", "logs", "transcript.jsonl");
    if (!fs.existsSync(tp)) continue;
    let stat;
    try {
      stat = fs.statSync(tp);
    } catch {
      continue;
    }
    if (stat.mtimeMs < startMs) continue;

    let raw;
    try {
      raw = fs.readFileSync(tp, "utf8");
    } catch {
      continue;
    }
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.includes("PLANNER_RESPONSE")) continue;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (obj?.type !== "PLANNER_RESPONSE") continue;
      const tsMs = Date.parse(obj.created_at || "");
      if (!Number.isFinite(tsMs) || tsMs < startMs || tsMs >= endMs) continue;

      const model = obj.model || "unknown";
      const inTok = typeof obj.input_tokens === "number" ? obj.input_tokens : 0;
      const cacheTok = typeof obj.cache_read_tokens === "number" ? obj.cache_read_tokens : 0;
      const outTok = typeof obj.output_tokens === "number" ? obj.output_tokens : 0;
      const isColdMiss = cacheTok === 0 && inTok >= 20000;

      let mAgg = byModel.get(model);
      if (!mAgg) {
        mAgg = { turns: 0, inTok: 0, cacheTok: 0, outTok: 0, coldMisses: 0 };
        byModel.set(model, mAgg);
      }
      mAgg.turns += 1;
      mAgg.inTok += inTok;
      mAgg.cacheTok += cacheTok;
      mAgg.outTok += outTok;
      if (isColdMiss) mAgg.coldMisses += 1;

      let cAgg = byConv.get(d.name);
      if (!cAgg) {
        cAgg = { id: d.name, turns: 0, inTok: 0, cacheTok: 0, peakCtx: 0, coldMisses: 0, lastModel: model };
        byConv.set(d.name, cAgg);
      }
      cAgg.turns += 1;
      cAgg.inTok += inTok;
      cAgg.cacheTok += cacheTok;
      cAgg.lastModel = model;
      const ctx = inTok + cacheTok;
      if (ctx > cAgg.peakCtx) cAgg.peakCtx = ctx;
      if (isColdMiss) cAgg.coldMisses += 1;
    }
  }

  if (byModel.size === 0) {
    return `## Antigravity Gemini Usage & Cache Audit (${label})\n- No Gemini turns found in \`${resolvedBrainDir}\`.`;
  }

  const lines = [
    `## Antigravity Gemini Usage & Cache Audit (${label})`,
    "| Model | Turns | Uncached In | Cache Read | Cache% | Output | Cold Misses (>20K) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  const sortedModels = [...byModel.entries()].sort((a, b) => b[1].inTok - a[1].inTok);
  for (const [model, agg] of sortedModels) {
    const denom = agg.inTok + agg.cacheTok;
    const pct = denom > 0 ? `${((agg.cacheTok / denom) * 100).toFixed(1)}%` : "0%";
    lines.push(
      `| \`${model}\` | ${agg.turns} | ${agg.inTok.toLocaleString()} | ${agg.cacheTok.toLocaleString()} | ${pct} | ${agg.outTok.toLocaleString()} | ${agg.coldMisses} |`
    );
  }

  const topConvs = [...byConv.values()].sort((a, b) => b.peakCtx - a.peakCtx).slice(0, 5);
  if (topConvs.length > 0) {
    lines.push(
      "",
      "### Top Conversations by Peak Context",
      "| Conversation | Turns | Peak Ctx | Uncached In | Cold Misses | Last Model | Note |",
      "| --- | ---: | ---: | ---: | ---: | --- | --- |"
    );
    for (const c of topConvs) {
      const note = c.peakCtx >= 200000 ? "⚠️ consider /compact" : "ok";
      lines.push(
        `| \`${c.id.slice(0, 8)}\` | ${c.turns} | ${c.peakCtx.toLocaleString()} | ${c.inTok.toLocaleString()} | ${c.coldMisses} | \`${c.lastModel}\` | ${note} |`
      );
    }
  }

  return lines.join("\n");
}

export function inspectLogs({
  days = 1,
  date = null,
  limitRuns = 15,
  workspaceFilter = null,
  includeFailures = true,
  includeGemini = true,
} = {}) {
  const targetFiles = [];
  if (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
    const trimmedDate = date.trim();
    const fp = getLogFilePath(trimmedDate);
    if (fs.existsSync(fp)) {
      targetFiles.push({ dateKey: trimmedDate, path: fp });
    }
  } else {
    const clampedDays = Math.max(1, Math.min(30, Number.isInteger(days) ? days : 1));
    const now = new Date();
    for (let i = 0; i < clampedDays; i += 1) {
      const d = new Date(now);
      d.setDate(now.getDate() - i);
      const key = formatLocalDateKey(d);
      const fp = getLogFilePath(key);
      if (fs.existsSync(fp)) {
        targetFiles.push({ dateKey: key, path: fp });
      }
    }
  }

  const label =
    typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())
      ? date.trim()
      : `last ${Math.max(1, Math.min(30, Number.isInteger(days) ? days : 1))} day(s)`;

  if (targetFiles.length === 0) {
    const emptyMsg = `No Fireworks logs found for ${label} in \`${LOG_DIR}\`.`;
    return includeGemini ? `${emptyMsg}\n\n${inspectGeminiUsage({ days, date })}` : emptyMsg;
  }

  const allEvents = [];
  let corruptLines = 0;

  for (const file of targetFiles) {
    let raw = "";
    try {
      raw = fs.readFileSync(file.path, "utf8");
    } catch (err) {
      console.error(`[fireworks-mcp] failed reading ${file.path}:`, err?.message || String(err));
      continue;
    }
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      try {
        allEvents.push(JSON.parse(trimmed));
      } catch {
        corruptLines += 1;
      }
    }
  }

  if (allEvents.length === 0) {
    return `No valid log events found for ${label} in \`${LOG_DIR}\`.`;
  }

  // Filter by workspace if requested (match run_start / run_end workspace_dir and keep matching run_ids)
  let events = allEvents;
  const wsNeedle =
    typeof workspaceFilter === "string" && workspaceFilter.trim().length > 0
      ? workspaceFilter.trim().toLowerCase()
      : null;
  if (wsNeedle) {
    const matchedRunIds = new Set();
    for (const ev of allEvents) {
      if (
        typeof ev.workspace_dir === "string" &&
        ev.workspace_dir.toLowerCase().includes(wsNeedle) &&
        ev.run_id
      ) {
        matchedRunIds.add(ev.run_id);
      }
    }
    events = allEvents.filter((ev) => ev.run_id && matchedRunIds.has(ev.run_id));
    if (events.length === 0) {
      return `No Fireworks log events matched workspace filter '${workspaceFilter}' for ${label}.`;
    }
  }

  const runEnds = [];
  const llmSteps = [];
  const toolExecs = [];
  const recoveries = [];
  const reviewerEnds = [];
  const reviewerRecoveries = [];
  let autoPipelinedReviewers = 0;
  let contextHandoffs = 0;

  for (const ev of events) {
    switch (ev.type) {
      case "run_end":
        runEnds.push(ev);
        break;
      case "llm_step":
        llmSteps.push(ev);
        break;
      case "tool_exec":
        toolExecs.push(ev);
        break;
      case "recovery":
        recoveries.push(ev);
        break;
      case "reviewer_end":
        reviewerEnds.push(ev);
        break;
      case "reviewer_recovery":
        reviewerRecoveries.push(ev);
        break;
      case "reviewer_auto_pipeline":
        autoPipelinedReviewers += 1;
        break;
      case "context_handoff":
        contextHandoffs += 1;
        break;
      default:
        break;
    }
  }

  const totalRuns = runEnds.length;
  const isAgentTool = (t) => t === "Deepseek_MCP" || t === "agent" || t === "run_deepseek_agent";
  const agentRuns = runEnds.filter((r) => isAgentTool(r.tool)).length;
  const chatRuns = runEnds.filter((r) => r.tool === "ask_deepseek").length;
  const completedRuns = runEnds.filter((r) => r.status === "completed").length;
  const maxStepRuns = runEnds.filter((r) => r.status === "max_steps_reached").length;
  const errorRuns = runEnds.filter((r) => r.status === "error").length;

  const avgRunDurationMs =
    totalRuns > 0
      ? runEnds.reduce((acc, r) => acc + (typeof r.duration_ms === "number" ? r.duration_ms : 0), 0) /
        totalRuns
      : 0;

  let totalPrompt = 0;
  let totalCached = 0;
  let totalCompletion = 0;
  let totalReasoning = 0;
  let totalCost = 0;
  let totalLatencyMs = 0;
  let peakPrompt = 0;
  let httpRetries = 0;
  let fallbackSteps = 0;
  let thinkLeaks = 0;
  let dsmlLeaks = 0;
  let loopDetections = 0;

  const completedRunIds = new Set(runEnds.map((r) => r.run_id).filter(Boolean));
  let totalStepCost = 0;
  for (const s of llmSteps) {
    const pt = typeof s.prompt_tokens === "number" ? s.prompt_tokens : 0;
    const ct = typeof s.cached_tokens === "number" ? s.cached_tokens : 0;
    totalPrompt += pt;
    totalCached += ct;
    if (pt > peakPrompt) peakPrompt = pt;
    totalCompletion += typeof s.completion_tokens === "number" ? s.completion_tokens : 0;
    totalReasoning += typeof s.reasoning_tokens === "number" ? s.reasoning_tokens : 0;
    const stepCost = typeof s.cost === "number" ? s.cost : 0;
    totalStepCost += stepCost;
    if (!s.run_id || !completedRunIds.has(s.run_id)) {
      totalCost += stepCost;
    }
    totalLatencyMs += typeof s.latency_ms === "number" ? s.latency_ms : 0;
    httpRetries += typeof s.http_retries === "number" ? s.http_retries : 0;
    if (s.fallback_used) fallbackSteps += 1;
    if (s.think_leak) thinkLeaks += 1;
    if (s.dsml_leak) dsmlLeaks += 1;
    if (s.loop_detected) loopDetections += 1;
  }
  for (const r of runEnds) {
    if (typeof r.cost === "number" && Number.isFinite(r.cost)) {
      totalCost += r.cost;
    }
  }
  if (totalCost === 0 && totalStepCost > 0) {
    totalCost = totalStepCost;
  }

  const avgStepLatencyMs = llmSteps.length > 0 ? totalLatencyMs / llmSteps.length : 0;
  const cacheHitPct = totalPrompt > 0 ? (totalCached / totalPrompt) * 100 : 0;
  const fallbackRuns = runEnds.filter((r) => r.fallback_used).length;

  const lines = [
    `## Fireworks DeepSeek Log Summary (${label})`,
    `- Log dir: \`${LOG_DIR}\` (${targetFiles.length} file${targetFiles.length === 1 ? "" : "s"}, ${events.length} events${corruptLines ? `, ${corruptLines} corrupt skipped` : ""})`,
    `- Runs: **${totalRuns}** total (${agentRuns} \`Deepseek_MCP\`, ${chatRuns} \`ask_deepseek\`) | completed=${completedRuns}, max_steps=${maxStepRuns}, error=${errorRuns} | avg duration=${formatDuration(avgRunDurationMs)}`,
    `- LLM Steps: **${llmSteps.length}** | avg latency=${formatDuration(avgStepLatencyMs)} | peak prompt=${peakPrompt.toLocaleString()} tokens`,
    `- Tokens & Cost: prompt=${totalPrompt.toLocaleString()} | cached=${totalCached.toLocaleString()} (**Cache Hit: ${cacheHitPct.toFixed(1)}%**) | completion=${totalCompletion.toLocaleString()} (${totalReasoning.toLocaleString()} reasoning) | total cost=**$${totalCost.toFixed(6)}**`,
    `- Reliability & Anomalies: fallback_runs=${fallbackRuns} (steps=${fallbackSteps}) | http_retries=${httpRetries} | recoveries=${recoveries.length} | handoffs=${contextHandoffs} | think_leak=${thinkLeaks} | dsml_leak=${dsmlLeaks} | loop_detected=${loopDetections}`,
  ];
  if (reviewerEnds.length > 0) {
    const revClean = reviewerEnds.filter((r) => r.verdict === "clean").length;
    const revIssues = reviewerEnds.filter((r) => r.verdict === "issues_found").length;
    const revIncomplete = reviewerEnds.filter(
      (r) => r.verdict === "incomplete" || r.status === "incomplete"
    ).length;
    const revErr = reviewerEnds.filter((r) => r.status === "error" || r.verdict === "error").length;
    const revTotalFlagged = reviewerEnds.reduce(
      (acc, r) => acc + (typeof r.issues_count === "number" ? r.issues_count : 0),
      0
    );
    const revCost = reviewerEnds.reduce(
      (acc, r) => acc + (typeof r.cost === "number" && Number.isFinite(r.cost) ? r.cost : 0),
      0
    );
    lines.push(
      `- Layer-3 Reviewers: **${reviewerEnds.length}** audits (clean=${revClean}, issues_found=${revIssues}, incomplete=${revIncomplete}, error=${revErr}, auto_pipelined=${autoPipelinedReviewers}, recoveries=${reviewerRecoveries.length}) | issues flagged=${revTotalFlagged} | reviewer cost=$${revCost.toFixed(5)}`
    );
  }

  // Tool execution health table
  if (toolExecs.length > 0) {
    const byTool = new Map();
    for (const t of toolExecs) {
      const name = t.tool_name || "unknown";
      let agg = byTool.get(name);
      if (!agg) {
        agg = { count: 0, ok: 0, fail: 0, durMs: 0 };
        byTool.set(name, agg);
      }
      agg.count += 1;
      if (t.ok) agg.ok += 1;
      else agg.fail += 1;
      agg.durMs += typeof t.duration_ms === "number" ? t.duration_ms : 0;
    }

    lines.push("", "### Tool Execution Health", "| Tool | Calls | OK | Fail | Avg Time |", "| --- | ---: | ---: | ---: | ---: |");
    const sortedTools = [...byTool.entries()].sort((a, b) => b[1].count - a[1].count);
    for (const [name, agg] of sortedTools) {
      lines.push(
        `| \`${name}\` | ${agg.count} | ${agg.ok} | ${agg.fail} | ${formatDuration(agg.durMs / agg.count)} |`
      );
    }
  }

  // Recent failures
  if (includeFailures) {
    const failedTools = toolExecs.filter((t) => !t.ok).slice(-15).reverse();
    const failedRuns = runEnds.filter((r) => r.status !== "completed").slice(-10).reverse();

    if (failedRuns.length > 0) {
      lines.push("", "### Recent Non-Completed / Error Runs");
      for (const r of failedRuns) {
        lines.push(
          `- [${formatLocalTime(r.ts)}] \`${r.tool}\` (${r.status}, ${r.mode || "-"}) ${redactText(r.error_preview || "", 200)}`
        );
      }
    }

    if (failedTools.length > 0) {
      lines.push("", "### Recent Failed Tool Calls");
      for (const t of failedTools) {
        lines.push(
          `- [${formatLocalTime(t.ts)}] step ${t.step} \`${t.tool_name}\` (${redactText(t.args_summary || "", 80)}): ${redactText(t.error_preview || "failed", 180)}`
        );
      }
    }
  }

  // Recent runs table
  const clampedLimit = Math.max(1, Math.min(100, Number.isInteger(limitRuns) ? limitRuns : 15));
  const recentRuns = [...runEnds]
    .sort((a, b) => (Date.parse(a.ts || "") || 0) - (Date.parse(b.ts || "") || 0))
    .slice(-clampedLimit)
    .reverse();
  if (recentRuns.length > 0) {
    lines.push(
      "",
      `### Recent Runs (latest ${recentRuns.length})`,
      "| Time | Tool | Mode/Effort | Status | Steps | Cache% | Time | Cost | Workspace |",
      "| --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- |"
    );
    for (const r of recentRuns) {
      const modeEffort = `${r.mode || "chat"}/${r.reasoning_effort || "-"}`;
      const hitPct =
        typeof r.cache_hit_pct === "number"
          ? `${r.cache_hit_pct.toFixed(0)}%`
          : r.prompt_tokens > 0
            ? `${(((r.cached_tokens || 0) / r.prompt_tokens) * 100).toFixed(0)}%`
            : "0%";
      const ws = r.workspace_dir ? path.basename(r.workspace_dir) : "-";
      const costStr = typeof r.cost === "number" ? `$${r.cost.toFixed(5)}` : "-";
      const stepsStr =
        isAgentTool(r.tool)
          ? `${r.steps_used ?? "-"}/${r.max_steps ?? "-"}`
          : "1";
      lines.push(
        `| ${formatLocalTime(r.ts)} | \`${r.tool}\` | ${modeEffort} | ${r.status}${r.fallback_used ? "*" : ""} | ${stepsStr} | ${hitPct} | ${formatDuration(r.duration_ms)} | ${costStr} | ${ws} |`
      );
    }
  }

  const fwReport = lines.join("\n");
  return includeGemini ? `${fwReport}\n\n${inspectGeminiUsage({ days, date })}` : fwReport;
}
