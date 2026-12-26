import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CONTEXT_HANDOFF_TOKENS,
  resetAgentSession,
  runDeepseekAgent,
} from "./agent.mjs";
import {
  callFireworksChatStream,
  formatElapsedSeconds,
  resolveMaxTokens,
  resolveSampling,
  sanitizeContent,
} from "./fireworks.mjs";
import { getLiveRunSnapshot } from "./live-state.mjs";
import { inspectLogs, logEvent } from "./logger.mjs";
import { getChatHistory, resetChatSession, saveChatTurn } from "./sessions.mjs";
import { buildMultimodalUserContent, redactCommandSecrets } from "./tools.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LIVE_UI_URI = "ui://deepseek/live.html";
const MONITOR_UI_URI = "ui://deepseek/monitor.html";
const LIVE_UI_MIME = "text/html;profile=mcp-app";
const LIVE_UI_PATH = path.join(__dirname, "ui", "live.html");
const DIFF_DIR = path.join(__dirname, "logs", "diffs");
const MAX_DIFF_FILES = 50;
const LIVE_UI_META = {
  ui: { prefersBorder: false },
  "com.google.antigravity/ui": { scrollable: false },
};

let cachedUiMtimeMs = -1;
let cachedUiHtml = { inline: "", monitor: "" };

function getCachedUiHtml(surface) {
  const key = surface === "monitor" ? "monitor" : "inline";
  try {
    const stat = fs.statSync(LIVE_UI_PATH);
    if (stat.mtimeMs !== cachedUiMtimeMs || !cachedUiHtml[key]) {
      const baseHtml = fs.readFileSync(LIVE_UI_PATH, "utf8");
      cachedUiHtml = {
        inline: baseHtml.replace(
          "</head>",
          `<script>window.__DS_SURFACE__="inline";</script></head>`
        ),
        monitor: baseHtml.replace(
          "</head>",
          `<script>window.__DS_SURFACE__="monitor";</script></head>`
        ),
      };
      cachedUiMtimeMs = stat.mtimeMs;
    }
    return cachedUiHtml[key];
  } catch {
    const baseHtml = fs.readFileSync(LIVE_UI_PATH, "utf8");
    return baseHtml.replace(
      "</head>",
      `<script>window.__DS_SURFACE__=${JSON.stringify(key)};</script></head>`
    );
  }
}

const BASE_URL = (
  process.env.FIREWORKS_BASE_URL || "https://api.fireworks.ai/inference/v1"
).replace(/\/+$/, "");

const DEFAULT_MODEL =
  process.env.FIREWORKS_MODEL || "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";

const FALLBACK_MODEL =
  process.env.FIREWORKS_FALLBACK_MODEL !== undefined
    ? process.env.FIREWORKS_FALLBACK_MODEL.trim()
    : "accounts/fireworks/models/deepseek-v4p1-flash-1214";

const VALID_REASONING_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);
const VALID_REVIEW_TIERS = new Set(["curve", "spot", "off"]);
const VALID_REVIEWER_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

const rawReasoningEffort = (process.env.FIREWORKS_REASONING_EFFORT || "high").trim().toLowerCase();
const DEFAULT_REASONING_EFFORT = VALID_REASONING_EFFORTS.has(rawReasoningEffort)
  ? rawReasoningEffort
  : "high";

const rawReviewTier = (process.env.FIREWORKS_REVIEW_TIER || "curve").trim().toLowerCase();
const DEFAULT_REVIEW_TIER = VALID_REVIEW_TIERS.has(rawReviewTier) ? rawReviewTier : "curve";

const rawReviewerEffort = (process.env.FIREWORKS_REVIEWER_EFFORT || "max").trim().toLowerCase();
const DEFAULT_REVIEWER_EFFORT = VALID_REVIEWER_EFFORTS.has(rawReviewerEffort)
  ? rawReviewerEffort
  : "max";

const parsedMaxTokens = Number.parseInt(process.env.FIREWORKS_MAX_TOKENS || "32768", 10);
const DEFAULT_MAX_TOKENS =
  Number.isFinite(parsedMaxTokens) && parsedMaxTokens > 0 ? parsedMaxTokens : 32768;

const parsedMaxSteps = Number.parseInt(process.env.FIREWORKS_MAX_STEPS || "100", 10);
const DEFAULT_MAX_STEPS =
  Number.isFinite(parsedMaxSteps) && parsedMaxSteps > 0
    ? Math.min(250, parsedMaxSteps)
    : 100;

const rawHandoffEnv = process.env.FIREWORKS_HANDOFF_TOKENS;
const parsedHandoffTokens =
  rawHandoffEnv !== undefined ? Number.parseInt(rawHandoffEnv, 10) : DEFAULT_CONTEXT_HANDOFF_TOKENS;
const CONFIGURED_HANDOFF_TOKENS =
  parsedHandoffTokens === 0
    ? 0
    : Number.isFinite(parsedHandoffTokens) && parsedHandoffTokens >= 16000
      ? parsedHandoffTokens
      : DEFAULT_CONTEXT_HANDOFF_TOKENS;

const API_KEY = process.env.FIREWORKS_API_KEY || "";

const parsedTimeout = Number.parseInt(process.env.FIREWORKS_TIMEOUT_MS || "180000", 10);
const TIMEOUT_MS = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 180000;

function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) {
    err.data = data;
  }
  writeMessage({ jsonrpc: "2.0", id, error: err });
}

function toolText(text, isError = false) {
  const res = {
    content: [{ type: "text", text }],
  };
  if (isError) {
    res.isError = true;
  }
  return res;
}

function formatUsage(model, usage, reasoningEffort, fallbackUsed = false) {
  if (!usage || typeof usage !== "object") {
    return "";
  }
  const promptTokens = usage.prompt_tokens ?? "?";
  const cachedTokens = usage.prompt_tokens_details?.cached_tokens ?? 0;
  const completionTokens = usage.completion_tokens ?? "?";
  const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens;
  const tokenPart =
    typeof reasoningTokens === "number"
      ? `${promptTokens}/${completionTokens} (${reasoningTokens} reasoning)`
      : `${promptTokens}/${completionTokens}`;
  const reasoningPart = reasoningEffort ? ` | reasoning: ${reasoningEffort}` : "";
  const fallbackPart = fallbackUsed ? " (fallback)" : "";
  const costPart =
    typeof usage.cost === "number" ? ` | cost: $${usage.cost.toFixed(6)}` : "";
  return `\n\n[model: ${model}${fallbackPart}${reasoningPart} | tokens: ${tokenPart} | cached=${cachedTokens}${costPart}]`;
}

const TOOLS = [
  {
    name: "Deepseek_MCP",
    title: "DeepSeek MCP Agent",
    description:
      "Run an autonomous workspace-bounded coding agent powered by DeepSeek v4.1 Flash 1214 (Ultrafast) over SSE streaming with native Fireworks tool calling (list_dir, find_files, grep_search, read_file, read_image, edit_file, write_file, delete_file, run_command), cache affinity, output hardening, and automatic fallback to Standard on 429/503.",
    _meta: {
      ui: { resourceUri: LIVE_UI_URI },
    },
    inputSchema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "Clear engineering task description and acceptance criteria for the autonomous agent.",
        },
        context_files: {
          type: "array",
          description:
            "Optional list of workspace file slices (max 30) to preload directly from disk into DeepSeek's initial prompt so it inherits the Planner's file reads without redundant read_file calls or copying code into task.",
          items: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "File path relative to workspace_dir (or absolute path inside workspace_dir).",
              },
              start_line: {
                type: "integer",
                description: "Optional 1-indexed start line.",
              },
              end_line: {
                type: "integer",
                description: "Optional 1-indexed end line.",
              },
            },
            required: ["path"],
          },
        },
        workspace_dir: {
          type: "string",
          description: "Absolute path to the target workspace directory. All file and command access is confined here.",
        },
        mode: {
          type: "string",
          enum: ["full", "edit", "read_only"],
          description:
            "Permission mode: 'full' (read+edit+shell, default), 'edit' (read+edit without shell), or 'read_only' (inspect/search only).",
        },
        review_tier: {
          type: "string",
          enum: ["curve", "spot", "off"],
          description: `3-Layer Looped Review mode (default: '${DEFAULT_REVIEW_TIER}' in full/edit mode; auto-off in read_only). 'curve' = stepped/asymmetric effort between Executor and Layer-3 Reviewers (e.g. high->max, or low->max); 'spot' = matched/equal reasoning effort across Executor and Layer-3 Reviewers (e.g. high->high, max->max); 'off' = disable Layer-3 reviewers.`,
        },
        reviewer_effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max"],
          description: `Reasoning effort for Layer-3 Review Subagents (default: '${DEFAULT_REVIEWER_EFFORT}'). Automatically applies effort-specific review rules—use 'max' for critical security/auth/financial or complex cross-file audits (strict anti-loop & single-pass guardrails enforced).`,
        },
        reviewer_instructions: {
          type: "string",
          description:
            "Optional concise task-specific review rules/invariants layered on top of the Layer-3 Review Subagent's default audit checklist (e.g. route/CSP allowlist rules, layout budgets, domain invariants).",
        },
        session_id: {
          type: "string",
          description: "Optional session ID to retain summary context and prompt-cache affinity across follow-up Deepseek_MCP calls.",
        },
        system_prompt: {
          type: "string",
          description: "Optional extra instructions appended to the agent's system prompt.",
        },
        max_steps: {
          type: "integer",
          description: `Maximum reasoning/tool-call iterations (default: ${DEFAULT_MAX_STEPS}, max: 250).`,
        },
        model: {
          type: "string",
          description: `Optional Fireworks model ID override (default: ${DEFAULT_MODEL}).`,
        },
        reasoning_effort: {
          type: "string",
          enum: ["none", "low", "medium", "high", "xhigh", "max"],
          description: `Reasoning effort level (default: ${DEFAULT_REASONING_EFFORT}; use 'high' for scoped coding/bugfix, 'max' for hard open-ended debugging/systems/math, 'low' for quick lookups, 'none' for deterministic formatting).`,
        },
        max_tokens: {
          type: "integer",
          description: `Maximum completion tokens per step including reasoning (default: ${DEFAULT_MAX_TOKENS}; auto-floors to 65536 when reasoning_effort is 'max' and omitted).`,
        },
        temperature: {
          type: "number",
          description: "Sampling temperature (defaults to 1.0 in thinking mode, 0.0 when reasoning_effort='none').",
        },
        top_p: {
          type: "number",
          description: "Nucleus sampling top_p (defaults to 0.95 in thinking mode).",
        },
        include_trace: {
          type: "boolean",
          description:
            "Include full step-by-step tool trace in the text summary (default: false — full interactive trace is always shown in the Live UI; when false, only failed steps are listed in text to keep parent context lean).",
        },
        images: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of images to attach for vision inspection (local file paths .png/.jpg/.jpeg/.webp/.gif, https:// URLs, or data:image/... URIs; max 8 images, 10 MB each).",
        },
        image_detail: {
          type: "string",
          enum: ["auto", "low", "high"],
          description: "Optional visual detail level for attached images ('low' saves tokens at ~512x512).",
        },
      },
      required: ["task", "workspace_dir"],
    },
  },
  {
    name: "ask_deepseek",
    description:
      "Send a prompt to DeepSeek v4.1 Flash 1214 (Ultrafast) (or another Fireworks AI model) over SSE streaming and return its response. Supports optional system prompt, multi-turn session memory via session_id, cache affinity, vision images, reasoning output, and fallback to Standard on 429/503.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "The user prompt or task instructions to send to the model.",
        },
        system_prompt: {
          type: "string",
          description: "Optional system prompt to steer the model's behavior.",
        },
        session_id: {
          type: "string",
          description:
            "Optional session identifier for preserving multi-turn conversation history and prompt-cache affinity.",
        },
        model: {
          type: "string",
          description: `Optional Fireworks model ID override (default: ${DEFAULT_MODEL}).`,
        },
        temperature: {
          type: "number",
          description: "Sampling temperature (defaults to 1.0 in thinking mode, 0.0 when reasoning_effort='none').",
        },
        top_p: {
          type: "number",
          description: "Nucleus sampling top_p (defaults to 0.95 in thinking mode).",
        },
        max_tokens: {
          type: "integer",
          description: `Maximum completion tokens including reasoning (default: ${DEFAULT_MAX_TOKENS}; auto-floors to 65536 when reasoning_effort is 'max' and omitted).`,
        },
        reasoning_effort: {
          type: "string",
          enum: ["none", "low", "medium", "high", "xhigh", "max"],
          description: `Reasoning effort level sent to Fireworks AI (default: ${DEFAULT_REASONING_EFFORT}).`,
        },
        include_reasoning: {
          type: "boolean",
          description:
            "If true, prepend the model's reasoning_content inside <reasoning> tags when available (default: false).",
        },
        images: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of images to attach for vision inspection (local file paths .png/.jpg/.jpeg/.webp/.gif, https:// URLs, or data:image/... URIs; max 8 images, 10 MB each).",
        },
        image_detail: {
          type: "string",
          enum: ["auto", "low", "high"],
          description: "Optional visual detail level for attached images ('low' saves tokens at ~512x512).",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "reset_session",
    description: "Clear stored in-memory multi-turn conversation history for a given session_id.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "The session ID to clear.",
        },
      },
      required: ["session_id"],
    },
  },
  {
    name: "list_fireworks_models",
    description: "List available models from the configured Fireworks AI endpoint.",
    inputSchema: {
      type: "object",
      properties: {
        filter: {
          type: "string",
          description: "Optional case-insensitive substring filter (e.g. 'deepseek').",
        },
      },
    },
  },
  {
    name: "inspect_fireworks_logs",
    description:
      "Read and summarize local Fireworks DeepSeek JSONL logs (runs, cache hit rate, latency, tool failures, </think>/DSML leaks, loop recoveries, and 429/503 fallbacks). Loaded lazily on demand.",
    inputSchema: {
      type: "object",
      properties: {
        days: {
          type: "integer",
          description: "Number of recent local days to inspect (1-30, default: 1).",
        },
        date: {
          type: "string",
          description: "Optional exact local date in YYYY-MM-DD format (overrides days).",
        },
        limit_runs: {
          type: "integer",
          description: "Maximum recent runs to include in the table (1-100, default: 15).",
        },
        workspace_filter: {
          type: "string",
          description: "Optional case-insensitive substring filter on workspace_dir.",
        },
        include_failures: {
          type: "boolean",
          description: "Include recent failed tool calls and non-completed runs (default: true).",
        },
        include_gemini: {
          type: "boolean",
          description: "Include Antigravity Gemini usage & cache audit from local transcripts (default: true).",
        },
      },
    },
  },
  {
    name: "deepseek_live_monitor",
    description:
      "Open the DeepSeek Live streaming monitor panel in the Antigravity side pane to watch live reasoning, tool calls, outputs, diffs, and token metrics.",
    _meta: {
      ui: { resourceUri: MONITOR_UI_URI },
      "com.google.antigravity/ui": {
        entrypoints: [{ type: "aux_pane", title: "DeepSeek Live" }],
      },
    },
    inputSchema: {
      type: "object",
      properties: {
        run_id: {
          type: "string",
          description: "Optional specific run ID to display; defaults to latest/active run.",
        },
      },
    },
  },
  {
    name: "get_live_run_state",
    description: "App-only polling endpoint returning live streaming state for DeepSeek Live UI.",
    _meta: {
      ui: { visibility: ["app"] },
    },
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string" },
        session_id: { type: "string" },
        workspace_dir: { type: "string" },
        task_prefix: { type: "string" },
        task_hash: { type: "string" },
        strict: { type: "boolean" },
        after_seq: { type: "integer" },
      },
    },
  },
  {
    name: "prepare_diff_file",
    description:
      "App-only helper that writes a redacted unified .diff file so the UI can open it directly in Antigravity's side pane.",
    _meta: {
      ui: { visibility: ["app"] },
    },
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string" },
        step: { type: "integer" },
        file: { type: "string" },
        rel: { type: "string" },
        added: { type: "integer" },
        removed: { type: "integer" },
        diff_hunks: { type: "array" },
      },
    },
  },
];

function toFileUriLocal(absPath) {
  const norm = String(absPath || "").replace(/\\/g, "/");
  const segments = norm.split("/").map((seg, idx) => {
    if (idx === 0 && /^[A-Za-z]:$/.test(seg)) return seg;
    return encodeURIComponent(seg);
  });
  const encoded = segments.join("/");
  if (/^[A-Za-z]:\//.test(encoded)) {
    return `file:///${encoded}`;
  }
  return encoded.startsWith("/") ? `file://${encoded}` : `file:///${encoded}`;
}

function pruneDiffDir() {
  try {
    const entries = fs
      .readdirSync(DIFF_DIR)
      .filter((name) => name.endsWith(".diff"))
      .map((name) => {
        const full = path.join(DIFF_DIR, name);
        return { full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    while (entries.length > MAX_DIFF_FILES) {
      const oldest = entries.shift();
      if (oldest) fs.unlinkSync(oldest.full);
    }
  } catch {
    // ignore cleanup errors
  }
}

function handlePrepareDiffFile(args) {
  fs.mkdirSync(DIFF_DIR, { recursive: true });
  const rawRel = (
    typeof args?.rel === "string" && args.rel.trim() ? args.rel.trim() : String(args?.file || "edit")
  ).replace(/[\r\n]+/g, " ");
  const rawBase = path.basename(String(args?.file || rawRel || "edit"));
  const safeBase = rawBase.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 50) || "edit";
  const stepNum = Number.isInteger(args?.step) ? args.step : 0;
  const safeRun = String(args?.run_id || "run").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12) || "run";
  const filePath = path.join(DIFF_DIR, `${safeBase}.step${stepNum}.${safeRun}.diff`);

  const lines = [`--- a/${rawRel}`, `+++ b/${rawRel}`];
  const hunks = Array.isArray(args?.diff_hunks) ? args.diff_hunks : [];
  if (hunks.length === 0) {
    const add = Number.isInteger(args?.added) ? args.added : 0;
    const rem = Number.isInteger(args?.removed) ? args.removed : 0;
    lines.push(`# Diff hunks unavailable (+${add} -${rem})`);
  } else {
    for (const hunk of hunks) {
      const hLines = Array.isArray(hunk?.lines) ? hunk.lines : [];
      const oldCount = hLines.filter((l) => l.type === "ctx" || l.type === "del").length;
      const newCount = hLines.filter((l) => l.type === "ctx" || l.type === "add").length;
      const oldStart = Number.isInteger(hunk?.oldStart) ? hunk.oldStart : 1;
      const newStart = Number.isInteger(hunk?.newStart) ? hunk.newStart : 1;
      lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
      for (const l of hLines) {
        const text = redactCommandSecrets(String(l?.text ?? ""));
        if (l?.type === "add") lines.push(`+${text}`);
        else if (l?.type === "del") lines.push(`-${text}`);
        else if (l?.type === "note") lines.push(`# ${text}`);
        else lines.push(` ${text}`);
      }
    }
  }

  fs.writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
  pruneDiffDir();
  return {
    content: [{ type: "text", text: "ok" }],
    structuredContent: {
      uri: toFileUriLocal(filePath),
      path: filePath,
    },
  };
}

async function handleAskDeepseek(args, progressToken) {
  if (!API_KEY) {
    return toolText(
      "FIREWORKS_API_KEY is not set. Add it under env in your Antigravity mcp_config.json.",
      true
    );
  }
  const prompt = args?.prompt;
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    return toolText("Parameter 'prompt' is required and must be a non-empty string.", true);
  }

  const systemPrompt =
    typeof args?.system_prompt === "string" && args.system_prompt.trim().length > 0
      ? args.system_prompt
      : null;
  const sessionId =
    typeof args?.session_id === "string" && args.session_id.trim().length > 0
      ? args.session_id.trim()
      : null;
  const model =
    typeof args?.model === "string" && args.model.trim().length > 0
      ? args.model.trim()
      : DEFAULT_MODEL;
  const rawArgEffort =
    typeof args?.reasoning_effort === "string" ? args.reasoning_effort.trim().toLowerCase() : "";
  const reasoningEffort = VALID_REASONING_EFFORTS.has(rawArgEffort)
    ? rawArgEffort
    : DEFAULT_REASONING_EFFORT;

  const sampling = resolveSampling({
    reasoningEffort,
    temperature: args?.temperature,
    topP: args?.top_p,
  });
  const maxTokens = resolveMaxTokens({
    requestedMaxTokens: args?.max_tokens,
    defaultMaxTokens: DEFAULT_MAX_TOKENS,
    reasoningEffort,
  });
  const includeReasoning = args?.include_reasoning === true;
  const cacheKey = sessionId ? `chat-${sessionId}` : null;

  let userPayload;
  try {
    userPayload = buildMultimodalUserContent(prompt, args?.images, {
      allowOutsideWorkspace: true,
      imageDetail: args?.image_detail,
    });
  } catch (err) {
    return toolText(`Invalid image input: ${err?.message || String(err)}`, true);
  }
  const storedPromptText =
    userPayload.labels.length > 0
      ? `${prompt}\n[attached ${userPayload.labels.length} image(s): ${userPayload.labels.join(", ")}]`
      : prompt;

  const messages = [];
  if (systemPrompt) {
    messages.push({ role: "system", content: systemPrompt });
  }
  if (sessionId) {
    messages.push(...getChatHistory(sessionId));
  }
  messages.push({ role: "user", content: userPayload.content });

  const payload = {
    model,
    messages,
    temperature: sampling.temperature,
    max_tokens: maxTokens,
    reasoning_effort: reasoningEffort,
  };
  if (sampling.top_p !== undefined) {
    payload.top_p = sampling.top_p;
  }

  const runId = randomUUID().slice(0, 12);
  const runStartMs = Date.now();
  logEvent("run_start", {
    run_id: runId,
    tool: "ask_deepseek",
    workspace_dir: null,
    mode: "chat",
    session_id: sessionId,
    model,
    reasoning_effort: reasoningEffort,
    has_images: userPayload.labels.length > 0,
    task_preview: prompt,
  });

  const askStartMs = Date.now();
  let res;
  try {
    res = await callFireworksChatStream({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      timeoutMs: TIMEOUT_MS,
      payload,
      cacheKey,
      fallbackModel: FALLBACK_MODEL,
      onHeartbeat:
        progressToken !== undefined && progressToken !== null
          ? ({ phase }) => {
              const sec = Math.max(1, Math.floor((Date.now() - askStartMs) / 1000));
              writeMessage({
                jsonrpc: "2.0",
                method: "notifications/progress",
                params: {
                  progressToken,
                  progress: 1,
                  total: 1,
                  message:
                    phase === "thinking"
                      ? `Thinking ${formatElapsedSeconds(sec)}`
                      : `Writing ${formatElapsedSeconds(sec)}`,
                },
              });
            }
          : null,
    });
  } catch (err) {
    console.error(`[fireworks-mcp] ask_deepseek failed:`, err);
    logEvent("run_end", {
      run_id: runId,
      tool: "ask_deepseek",
      workspace_dir: null,
      mode: "chat",
      session_id: sessionId,
      model_used: model,
      reasoning_effort: reasoningEffort,
      status: "error",
      duration_ms: Date.now() - runStartMs,
      steps_used: 1,
      max_steps: 1,
      api_calls: 0,
      prompt_tokens: 0,
      cached_tokens: 0,
      cache_hit_pct: 0,
      completion_tokens: 0,
      reasoning_tokens: 0,
      cost: 0,
      fallback_used: false,
      error_preview: err?.message || String(err),
    });
    return toolText(`Fireworks API request failed: ${err?.message || String(err)}`, true);
  }

  const finishReason = res.finish_reason;
  const sanitized = sanitizeContent(res.message?.content, res.message?.reasoning_content);
  const content = sanitized.content;
  const reasoning = sanitized.reasoning;
  const resolvedModel = res.model || model;
  const pt = res.usage?.prompt_tokens ?? 0;
  const ct = res.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  const cacheHitPct = pt > 0 ? (ct / pt) * 100 : 0;

  logEvent("llm_step", {
    run_id: runId,
    tool: "ask_deepseek",
    step: 1,
    model_requested: model,
    model_used: resolvedModel,
    fallback_used: Boolean(res.fallbackUsed),
    http_retries: res.httpRetries ?? 0,
    latency_ms: res.latencyMs ?? 0,
    finish_reason: finishReason,
    prompt_tokens: pt,
    cached_tokens: ct,
    completion_tokens: res.usage?.completion_tokens ?? 0,
    reasoning_tokens: res.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
    cost: res.usage?.cost ?? 0,
    tool_calls_count: 0,
    think_leak: sanitized.strippedThinkLeak,
    dsml_leak: false,
    loop_detected: false,
  });

  logEvent("run_end", {
    run_id: runId,
    tool: "ask_deepseek",
    workspace_dir: null,
    mode: "chat",
    session_id: sessionId,
    model_used: resolvedModel,
    reasoning_effort: reasoningEffort,
    status: !content.trim() && !reasoning.trim() ? "error" : "completed",
    duration_ms: Date.now() - runStartMs,
    steps_used: 1,
    max_steps: 1,
    api_calls: 1,
    prompt_tokens: pt,
    cached_tokens: ct,
    cache_hit_pct: Number(cacheHitPct.toFixed(1)),
    completion_tokens: res.usage?.completion_tokens ?? 0,
    reasoning_tokens: res.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
    cost: res.usage?.cost ?? 0,
    fallback_used: Boolean(res.fallbackUsed),
    error_preview:
      !content.trim() && !reasoning.trim()
        ? `Empty content (finish_reason: ${finishReason ?? "unknown"})`
        : null,
  });
  const usageLine = formatUsage(resolvedModel, res.usage, reasoningEffort, res.fallbackUsed);

  if (!content.trim() && reasoning.trim()) {
    const reasonNote =
      finishReason === "length"
        ? "Note: Response hit max_tokens before emitting final content. Consider retrying with a higher max_tokens value."
        : "Note: Model returned reasoning_content without final content.";
    return toolText(`${reasonNote}\n\n<reasoning>\n${reasoning.trim()}\n</reasoning>${usageLine}`);
  }

  if (!content.trim()) {
    return toolText(
      `Fireworks API returned empty content (finish_reason: ${finishReason ?? "unknown"}).${usageLine}`,
      true
    );
  }

  if (sessionId) {
    saveChatTurn(sessionId, storedPromptText, content);
  }

  let output = content;
  if (includeReasoning && reasoning.trim()) {
    output = `<reasoning>\n${reasoning.trim()}\n</reasoning>\n\n${content}`;
  }

  return toolText(`${output}${usageLine}`);
}

async function handleRunDeepseekAgent(args, progressToken) {
  const model =
    typeof args?.model === "string" && args.model.trim().length > 0
      ? args.model.trim()
      : DEFAULT_MODEL;
  const rawArgEffort =
    typeof args?.reasoning_effort === "string" ? args.reasoning_effort.trim().toLowerCase() : "";
  const reasoningEffort = VALID_REASONING_EFFORTS.has(rawArgEffort)
    ? rawArgEffort
    : DEFAULT_REASONING_EFFORT;
  const sessionId =
    typeof args?.session_id === "string" && args.session_id.trim().length > 0
      ? args.session_id.trim()
      : null;
  const systemPrompt =
    typeof args?.system_prompt === "string" && args.system_prompt.trim().length > 0
      ? args.system_prompt
      : null;
  const maxSteps =
    typeof args?.max_steps === "number" && Number.isInteger(args.max_steps) && args.max_steps > 0
      ? args.max_steps
      : DEFAULT_MAX_STEPS;
  const mode = typeof args?.mode === "string" ? args.mode.trim().toLowerCase() : "full";
  const rawArgTier =
    typeof args?.review_tier === "string" ? args.review_tier.trim().toLowerCase() : "";
  const reviewTier = VALID_REVIEW_TIERS.has(rawArgTier) ? rawArgTier : DEFAULT_REVIEW_TIER;
  const rawArgRevEffort =
    typeof args?.reviewer_effort === "string" ? args.reviewer_effort.trim().toLowerCase() : "";
  const reviewerEffort = VALID_REVIEWER_EFFORTS.has(rawArgRevEffort)
    ? rawArgRevEffort
    : DEFAULT_REVIEWER_EFFORT;
  const reviewerInstructions =
    typeof args?.reviewer_instructions === "string" && args.reviewer_instructions.trim().length > 0
      ? args.reviewer_instructions
      : null;
  const includeTrace = args?.include_trace === true;

  const onProgress =
    progressToken !== undefined && progressToken !== null
      ? ({ progress, total, message }) => {
          writeMessage({
            jsonrpc: "2.0",
            method: "notifications/progress",
            params: {
              progressToken,
              progress,
              total,
              message,
            },
          });
        }
      : null;

  try {
    const result = await runDeepseekAgent({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      timeoutMs: TIMEOUT_MS,
      model,
      fallbackModel: FALLBACK_MODEL,
      reasoningEffort,
      defaultMaxTokens: DEFAULT_MAX_TOKENS,
      maxTokens: args?.max_tokens,
      temperature: args?.temperature,
      topP: args?.top_p,
      task: args?.task,
      contextFiles: args?.context_files,
      images: args?.images,
      imageDetail: args?.image_detail,
      workspaceDir: args?.workspace_dir,
      mode,
      reviewTier,
      reviewerEffort,
      reviewerInstructions,
      sessionId,
      systemPrompt,
      maxSteps,
      contextHandoffTokens: CONFIGURED_HANDOFF_TOKENS,
      includeTrace,
      onProgress,
      returnObject: true,
    });
    return {
      content: [{ type: "text", text: result.text }],
      structuredContent: result.structured,
    };
  } catch (err) {
    return toolText(`Deepseek_MCP failed: ${err?.message || String(err)}`, true);
  }
}

function handleResetSession(args) {
  const sessionId = args?.session_id;
  if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
    return toolText("Parameter 'session_id' is required and must be a non-empty string.", true);
  }
  const key = sessionId.trim();
  const chatExisted = resetChatSession(key);
  const agentExisted = resetAgentSession(key);
  const existed = chatExisted || agentExisted;
  return toolText(
    existed
      ? `Session '${key}' cleared.`
      : `Session '${key}' was not found (no stored history).`
  );
}

async function handleListModels(args) {
  if (!API_KEY) {
    return toolText(
      "FIREWORKS_API_KEY is not set. Add it under env in your Antigravity mcp_config.json.",
      true
    );
  }
  const filter =
    typeof args?.filter === "string" ? args.filter.trim().toLowerCase() : "";

  const url = `${BASE_URL}/models`;
  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${API_KEY}`,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    console.error(`[fireworks-mcp] fetch error for ${url}:`, err);
    return toolText(`Fireworks API request failed: ${err?.message || String(err)}`, true);
  }

  const rawBody = await response.text();
  if (!response.ok) {
    return toolText(
      `Fireworks API error (${response.status} ${response.statusText}): ${rawBody.slice(0, 2000)}`,
      true
    );
  }

  let data;
  try {
    data = JSON.parse(rawBody);
  } catch {
    return toolText(`Failed to parse Fireworks API JSON response: ${rawBody.slice(0, 1000)}`, true);
  }

  const items = Array.isArray(data?.data) ? data.data : [];
  const ids = items
    .map((m) => m?.id)
    .filter((id) => typeof id === "string")
    .filter((id) => (!filter ? true : id.toLowerCase().includes(filter)));

  if (ids.length === 0) {
    return toolText(
      filter ? `No models matched filter '${filter}'.` : "No models returned by endpoint."
    );
  }

  return toolText(ids.join("\n"));
}

async function handleRequest(msg) {
  const { id, method, params } = msg;

  // Notifications have no id and must not receive a response
  if (id === undefined) {
    return;
  }

  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion:
            typeof params?.protocolVersion === "string"
              ? params.protocolVersion
              : "2024-11-05",
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: {
            name: "fireworks-deepseek",
            version: "2.11.0",
          },
          instructions:
            `Local MCP server wrapping Fireworks AI (${DEFAULT_MODEL}, fallback: ${FALLBACK_MODEL || "none"}, default reasoning_effort: ${DEFAULT_REASONING_EFFORT}, default max_tokens: ${DEFAULT_MAX_TOKENS}) over SSE streaming with cache affinity, output hardening, secret redaction, persistent sessions, atomic multi-edit, auto git diff --stat, live MCP App streaming UI (ui://deepseek/live.html), and combined Gemini+DeepSeek JSONL log auditing via inspect_fireworks_logs (lazy).`,
        });
        return;
      }
      case "ping": {
        sendResult(id, {});
        return;
      }
      case "resources/list": {
        sendResult(id, {
          resources: [
            {
              uri: LIVE_UI_URI,
              name: "DeepSeek Live (Inline)",
              description: "Collapsed, sandboxed inline live card for individual Deepseek_MCP calls.",
              mimeType: LIVE_UI_MIME,
              _meta: LIVE_UI_META,
            },
            {
              uri: MONITOR_UI_URI,
              name: "DeepSeek Live (Monitor)",
              description: "Side-pane live monitor for DeepSeek Executor runs (reasoning, tool calls, diffs, outputs).",
              mimeType: LIVE_UI_MIME,
              _meta: LIVE_UI_META,
            },
          ],
        });
        return;
      }
      case "resources/read": {
        const uri = params?.uri;
        if (uri !== LIVE_UI_URI && uri !== MONITOR_UI_URI) {
          sendError(id, -32002, `Resource not found: ${uri}`);
          return;
        }
        const surface = uri === MONITOR_UI_URI ? "monitor" : "inline";
        const html = getCachedUiHtml(surface);
        sendResult(id, {
          contents: [
            {
              uri,
              mimeType: LIVE_UI_MIME,
              text: html,
              _meta: LIVE_UI_META,
            },
          ],
        });
        return;
      }
      case "tools/list": {
        sendResult(id, { tools: TOOLS });
        return;
      }
      case "tools/call": {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        const progressToken = params?._meta?.progressToken;
        if (toolName === "Deepseek_MCP" || toolName === "agent" || toolName === "run_deepseek_agent") {
          sendResult(id, await handleRunDeepseekAgent(toolArgs, progressToken));
        } else if (toolName === "ask_deepseek") {
          sendResult(id, await handleAskDeepseek(toolArgs, progressToken));
        } else if (toolName === "deepseek_live_monitor") {
          const snapshot = getLiveRunSnapshot({
            runId: toolArgs?.run_id,
            strict: false,
            surface: "monitor",
          });
          sendResult(id, {
            content: [{ type: "text", text: "DeepSeek Live monitor opened." }],
            structuredContent: snapshot,
          });
        } else if (toolName === "get_live_run_state") {
          const snapshot = getLiveRunSnapshot({
            runId: toolArgs?.run_id,
            sessionId: toolArgs?.session_id,
            workspaceDir: toolArgs?.workspace_dir,
            taskPrefix: toolArgs?.task_prefix,
            taskHash: toolArgs?.task_hash,
            strict: toolArgs?.strict === true,
            afterSeq: toolArgs?.after_seq,
          });
          sendResult(id, {
            content: [{ type: "text", text: "ok" }],
            structuredContent: snapshot,
          });
        } else if (toolName === "prepare_diff_file") {
          sendResult(id, handlePrepareDiffFile(toolArgs));
        } else if (toolName === "reset_session") {
          sendResult(id, handleResetSession(toolArgs));
        } else if (toolName === "list_fireworks_models") {
          sendResult(id, await handleListModels(toolArgs));
        } else if (toolName === "inspect_fireworks_logs") {
          const summary = inspectLogs({
            days: toolArgs?.days,
            date: toolArgs?.date,
            limitRuns: toolArgs?.limit_runs,
            workspaceFilter: toolArgs?.workspace_filter,
            includeFailures: toolArgs?.include_failures !== false,
            includeGemini: toolArgs?.include_gemini !== false,
          });
          sendResult(id, toolText(summary));
        } else {
          sendError(id, -32601, `Unknown tool: ${toolName}`);
        }
        return;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
        return;
      }
    }
  } catch (err) {
    console.error(`[fireworks-mcp] unhandled error for ${method}:`, err);
    sendError(id, -32603, err?.message || "Internal error");
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

// Track pending requests so stdin EOF doesn't exit mid-request
let pending = 0;
let closed = false;

function maybeExit() {
  if (closed && pending === 0) {
    process.exit(0);
  }
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, "Parse error");
    return;
  }
  pending += 1;
  handleRequest(msg)
    .catch((err) => {
      console.error("[fireworks-mcp] request dispatch failed:", err);
    })
    .finally(() => {
      pending -= 1;
      maybeExit();
    });
});

rl.on("close", () => {
  closed = true;
  maybeExit();
});
