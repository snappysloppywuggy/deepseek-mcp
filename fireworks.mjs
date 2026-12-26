const RETRY_DELAYS_MS = [1500, 3500];
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const FALLBACK_STATUSES = new Set([429, 503]);
const HEARTBEAT_INTERVAL_MS = 5000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveSampling({ reasoningEffort, temperature, topP }) {
  const hasTemp = typeof temperature === "number" && Number.isFinite(temperature);
  const hasTopP = typeof topP === "number" && Number.isFinite(topP);

  if (reasoningEffort === "none") {
    return {
      temperature: hasTemp ? temperature : 0.0,
      top_p: hasTopP ? topP : undefined,
    };
  }

  return {
    temperature: hasTemp ? temperature : 1.0,
    top_p: hasTopP ? topP : 0.95,
  };
}

export function resolveMaxTokens({ requestedMaxTokens, defaultMaxTokens, reasoningEffort }) {
  if (
    typeof requestedMaxTokens === "number" &&
    Number.isInteger(requestedMaxTokens) &&
    requestedMaxTokens > 0
  ) {
    return requestedMaxTokens;
  }
  const base =
    typeof defaultMaxTokens === "number" && Number.isInteger(defaultMaxTokens) && defaultMaxTokens > 0
      ? defaultMaxTokens
      : 32768;
  if (reasoningEffort === "max") {
    return Math.max(base, 65536);
  }
  return base;
}

export function sanitizeContent(rawContent, rawReasoning) {
  const origContent = typeof rawContent === "string" ? rawContent : "";
  const origReasoning = typeof rawReasoning === "string" ? rawReasoning : "";

  const closeTag = "</think>";
  const idx = origContent.lastIndexOf(closeTag);
  if (idx !== -1) {
    const prefix = origContent.slice(0, idx).replace(/<think>/gi, "").trim();
    const suffix = origContent.slice(idx + closeTag.length).trim();
    return {
      content: suffix,
      reasoning: origReasoning.trim() ? origReasoning : prefix,
      strippedThinkLeak: true,
    };
  }

  return {
    content: origContent,
    reasoning: origReasoning,
    strippedThinkLeak: false,
  };
}

export function detectRawDsmlLeak(content) {
  if (typeof content !== "string" || !content) {
    return false;
  }
  return content.includes("<｜DSML｜") || content.includes("<|DSML|");
}

export function detectRepetitionLoop(text) {
  if (typeof text !== "string" || text.length < 72) {
    return false;
  }
  const tail = text.slice(-2400);

  // Check consecutive identical short lines containing letters (>= 8)
  const lines = tail.split(/\r?\n/);
  let run = 1;
  for (let i = 1; i < lines.length; i += 1) {
    const prev = lines[i - 1].trim();
    const curr = lines[i].trim();
    if (curr.length > 0 && curr.length <= 80 && curr === prev && /[a-zA-Z]{2,}/.test(curr)) {
      run += 1;
      if (run >= 8) {
        return true;
      }
    } else {
      run = 1;
    }
  }

  // Check consecutive repeated substring of 12..120 chars containing letters (>= 6 times)
  const longRepeat = tail.match(/(\S[\s\S]{10,118}\S)\1{5,}/);
  if (longRepeat && /[a-zA-Z]{2,}/.test(longRepeat[1])) {
    return true;
  }
  // Check short phrase with letters repeated consecutively >= 6 times (e.g. "Hmm. Hmm. Hmm. ")
  const shortRepeat = tail.match(/(.{4,40}?)\1{5,}/);
  if (shortRepeat && /[a-zA-Z]{2,}/.test(shortRepeat[1])) {
    return true;
  }

  return false;
}

class FireworksHttpError extends Error {
  constructor(status, statusText, body) {
    super(`Fireworks API error (${status} ${statusText}): ${body.slice(0, 2000)}`);
    this.name = "FireworksHttpError";
    this.status = status;
    this.statusText = statusText;
    this.body = body;
  }
}

async function parseSseCompletion(response, fallbackModel, onHeartbeat, onDelta, onChunk = null) {
  if (!response.body || typeof response.body.getReader !== "function") {
    const rawText = await response.text();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      throw new Error(`Failed to parse Fireworks API JSON response: ${rawText.slice(0, 1000)}`);
    }
    const choice = data?.choices?.[0];
    const msg = choice?.message || {};
    return {
      model: data?.model || fallbackModel,
      message: {
        role: "assistant",
        content: typeof msg.content === "string" ? msg.content : "",
        reasoning_content: typeof msg.reasoning_content === "string" ? msg.reasoning_content : "",
        tool_calls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
      },
      finish_reason: choice?.finish_reason ?? null,
      usage: data?.usage ?? null,
    };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  let model = fallbackModel;
  let content = "";
  let reasoningContent = "";
  let finishReason = null;
  let usage = null;
  const toolCallsMap = new Map();
  let lastHeartbeat = 0;

  const maybeHeartbeat = (phase) => {
    if (typeof onHeartbeat !== "function") {
      return;
    }
    const now = Date.now();
    if (now - lastHeartbeat >= HEARTBEAT_INTERVAL_MS) {
      lastHeartbeat = now;
      try {
        onHeartbeat({
          phase,
          chars: content.length + reasoningContent.length,
        });
      } catch {
        // ignore heartbeat errors
      }
    }
  };

  const processDataLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("data:")) {
      return;
    }
    const dataStr = trimmed.slice(5).trim();
    if (!dataStr || dataStr === "[DONE]") {
      return;
    }
    let chunk;
    try {
      chunk = JSON.parse(dataStr);
    } catch {
      console.error("[fireworks-mcp] skipping unparseable SSE chunk:", dataStr.slice(0, 200));
      return;
    }

    if (typeof chunk?.model === "string" && chunk.model.length > 0) {
      model = chunk.model;
    }
    if (chunk?.usage && typeof chunk.usage === "object") {
      usage = chunk.usage;
    }

    const choice = chunk?.choices?.[0];
    if (!choice) {
      return;
    }
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      finishReason = choice.finish_reason;
    }

    const delta = choice.delta || {};
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
      reasoningContent += delta.reasoning_content;
      maybeHeartbeat("thinking");
      if (typeof onDelta === "function") {
        try {
          onDelta({
            type: "reasoning",
            delta: delta.reasoning_content,
            totalChars: reasoningContent.length,
          });
        } catch {
          // ignore delta errors
        }
      }
    }
    if (typeof delta.content === "string" && delta.content.length > 0) {
      content += delta.content;
      maybeHeartbeat("writing");
      if (typeof onDelta === "function") {
        try {
          onDelta({
            type: "content",
            delta: delta.content,
            totalChars: content.length,
          });
        } catch {
          // ignore delta errors
        }
      }
    }
    if (Array.isArray(delta.tool_calls)) {
      let lastToolName = "";
      let lastToolIdx = 0;
      for (const tc of delta.tool_calls) {
        const idx = typeof tc?.index === "number" ? tc.index : 0;
        lastToolIdx = idx;
        let entry = toolCallsMap.get(idx);
        if (!entry) {
          entry = {
            id: "",
            type: "function",
            function: { name: "", arguments: "" },
          };
          toolCallsMap.set(idx, entry);
        }
        if (typeof tc?.id === "string" && tc.id.length > 0) {
          entry.id = tc.id;
        }
        if (typeof tc?.type === "string" && tc.type.length > 0) {
          entry.type = tc.type;
        }
        if (typeof tc?.function?.name === "string" && tc.function.name.length > 0) {
          entry.function.name += tc.function.name;
        }
        if (typeof tc?.function?.arguments === "string" && tc.function.arguments.length > 0) {
          entry.function.arguments += tc.function.arguments;
        }
        lastToolName = entry.function.name;
      }
      maybeHeartbeat("tool_calls");
      if (typeof onDelta === "function") {
        try {
          onDelta({
            type: "tool_call_delta",
            index: lastToolIdx,
            name: lastToolName,
          });
        } catch {
          // ignore delta errors
        }
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (typeof onChunk === "function") {
      onChunk();
    }
    buffer += decoder.decode(value, { stream: true });
    let nlIdx;
    while ((nlIdx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nlIdx);
      buffer = buffer.slice(nlIdx + 1);
      processDataLine(line);
    }
  }

  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const line of buffer.split(/\r?\n/)) {
      processDataLine(line);
    }
  }

  const toolCalls = [...toolCallsMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, val]) => val);

  return {
    model,
    message: {
      role: "assistant",
      content,
      reasoning_content: reasoningContent,
      tool_calls: toolCalls,
    },
    finish_reason: finishReason,
    usage,
  };
}

export async function callFireworksChatStream({
  baseUrl,
  apiKey,
  timeoutMs,
  payload,
  cacheKey = null,
  fallbackModel = null,
  onHeartbeat = null,
  onDelta = null,
  fetchImpl = fetch,
}) {
  const url = `${baseUrl}/chat/completions`;
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
  if (cacheKey) {
    headers["x-session-affinity"] = cacheKey;
  }

  async function attemptModel(targetModel) {
    const startMs = Date.now();
    let httpRetries = 0;
    const reqBody = {
      ...payload,
      model: targetModel,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (reqBody.top_p === undefined) {
      delete reqBody.top_p;
    }
    if (cacheKey) {
      reqBody.prompt_cache_key = cacheKey;
    }

    const idleTimeoutMs = Math.max(15000, Math.min(timeoutMs, 120000));
    const hardCeilingMs = Math.max(timeoutMs * 2, 360000);

    let lastError;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      const controller = new AbortController();
      let idleTimer = null;
      let hardTimer = null;
      const clearTimers = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (hardTimer) {
          clearTimeout(hardTimer);
          hardTimer = null;
        }
      };
      const armIdleTimer = (ms) => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          controller.abort(new Error(`Fireworks stream idle timeout after ${ms}ms`));
        }, ms);
      };
      hardTimer = setTimeout(() => {
        controller.abort(new Error(`Fireworks request exceeded hard ceiling of ${hardCeilingMs}ms`));
      }, hardCeilingMs);
      armIdleTimer(timeoutMs);

      try {
        const response = await fetchImpl(url, {
          method: "POST",
          headers,
          body: JSON.stringify(reqBody),
          signal: controller.signal,
        });

        if (!response.ok) {
          const rawBody = await response.text();
          clearTimers();
          if (RETRYABLE_STATUSES.has(response.status) && attempt < RETRY_DELAYS_MS.length) {
            httpRetries += 1;
            console.error(
              `[fireworks-mcp] HTTP ${response.status} on ${targetModel} attempt ${attempt + 1}, retrying in ${RETRY_DELAYS_MS[attempt]}ms`
            );
            await sleep(RETRY_DELAYS_MS[attempt]);
            continue;
          }
          throw new FireworksHttpError(response.status, response.statusText, rawBody);
        }

        const contentType = (response.headers?.get?.("content-type") || "").toLowerCase();
        if (contentType.includes("application/json") && !contentType.includes("event-stream")) {
          const rawText = await response.text();
          clearTimers();
          let data;
          try {
            data = JSON.parse(rawText);
          } catch {
            throw new Error(`Failed to parse Fireworks API JSON response: ${rawText.slice(0, 1000)}`);
          }
          const choice = data?.choices?.[0];
          const msg = choice?.message || {};
          return {
            model: data?.model || targetModel,
            message: {
              role: "assistant",
              content: typeof msg.content === "string" ? msg.content : "",
              reasoning_content: typeof msg.reasoning_content === "string" ? msg.reasoning_content : "",
              tool_calls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
            },
            finish_reason: choice?.finish_reason ?? null,
            usage: data?.usage ?? null,
            latencyMs: Date.now() - startMs,
            httpRetries,
          };
        }

        armIdleTimer(idleTimeoutMs);
        const parsed = await parseSseCompletion(
          response,
          targetModel,
          onHeartbeat,
          onDelta,
          () => armIdleTimer(idleTimeoutMs)
        );
        clearTimers();
        return { ...parsed, latencyMs: Date.now() - startMs, httpRetries };
      } catch (err) {
        clearTimers();
        lastError = err;
        if (!(err instanceof FireworksHttpError) && attempt < RETRY_DELAYS_MS.length) {
          httpRetries += 1;
          console.error(
            `[fireworks-mcp] transient error on ${targetModel} attempt ${attempt + 1}: ${err?.message}, retrying in ${RETRY_DELAYS_MS[attempt]}ms`
          );
          await sleep(RETRY_DELAYS_MS[attempt]);
          continue;
        }
        throw err;
      }
    }
    throw lastError || new Error("Fireworks API request failed.");
  }

  try {
    const res = await attemptModel(payload.model);
    return { ...res, fallbackUsed: false };
  } catch (err) {
    if (
      err instanceof FireworksHttpError &&
      FALLBACK_STATUSES.has(err.status) &&
      typeof fallbackModel === "string" &&
      fallbackModel.trim().length > 0 &&
      fallbackModel.trim() !== payload.model
    ) {
      const fb = fallbackModel.trim();
      console.error(
        `[fireworks-mcp] ${payload.model} returned HTTP ${err.status} after retries; falling back to ${fb}`
      );
      const res = await attemptModel(fb);
      return { ...res, fallbackUsed: true };
    }
    throw err;
  }
}

export function estimateFireworksCost(model, usage) {
  if (!usage || typeof usage !== "object") return 0;
  const promptTokens = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0;
  const cachedTokens =
    typeof usage.prompt_tokens_details?.cached_tokens === "number"
      ? usage.prompt_tokens_details.cached_tokens
      : typeof usage.cached_tokens === "number"
        ? usage.cached_tokens
        : 0;
  const completionTokens =
    typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0;
  const uncachedTokens = Math.max(0, promptTokens - cachedTokens);
  const isUltrafast = typeof model === "string" && model.toLowerCase().includes("ultrafast");
  const rates = isUltrafast
    ? { uncachedInput: 0.375, cachedInput: 0.0075, output: 1.5 }
    : { uncachedInput: 0.15, cachedInput: 0.003, output: 0.6 };
  return (
    (uncachedTokens * rates.uncachedInput +
      cachedTokens * rates.cachedInput +
      completionTokens * rates.output) /
    1_000_000
  );
}

export function formatElapsedSeconds(totalSec) {
  const sec = Math.max(0, Math.round(Number(totalSec) || 0));
  if (sec < 60) return `${sec}s`;
  const hours = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const rem = sec % 60;
  if (hours > 0) {
    const parts = [`${hours}h`];
    if (mins > 0) parts.push(`${mins}m`);
    if (rem > 0) parts.push(`${rem}s`);
    return parts.join(" ");
  }
  return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
}

export function cleanThoughtTldr(text, maxParagraphs = 2) {
  let s = typeof text === "string" ? text.replace(/\r\n/g, "\n").trim() : "";
  if (!s) return "";
  for (let i = 0; i < 6; i += 1) {
    const next = s
      .replace(/^(?:TL;DR|Summary|Ringkasan|Think(?:ing)?|Thought|Reasoning|Note)\s*[:\-—]\s*/i, "")
      .replace(/^(?:For\s+)?Step\s+\d+(?:\s*\/\s*\d+)?\s*(?:[:.\-—]|,\s*|\s+(?=[A-Za-z`"']))/i, "")
      .trim();
    if (next === s) break;
    s = next;
  }
  const cap = Number.isInteger(maxParagraphs) && maxParagraphs >= 1 ? maxParagraphs : 2;
  const paragraphs = s
    .split(/\n{2,}/)
    .map((p) =>
      p
        .replace(/^\s*[-*•]\s+/gm, "")
        .replace(/\bStep\s+\d+(?:\s*\/\s*\d+)?\s*[:\-—]\s*/gi, "")
        .replace(/\b(?:Think(?:ing)?|Thought)\s*:\s*/gi, "")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter(Boolean)
    .slice(0, cap)
    .map((p) => (/^[a-z]/.test(p) ? p[0].toUpperCase() + p.slice(1) : p));
  return paragraphs.join("\n\n");
}

export function needsLlmThoughtSummary(rawReasoning, heuristicTldr = "") {
  if (typeof rawReasoning !== "string") return false;
  const trimmed = rawReasoning.trim();
  if (trimmed.length < 35) return false;
  const looksMessyOrConversational =
    /```|=>|===|!==|\b(?:const|let|var|import|export|return)\s+\S|\bfunction\s*[a-zA-Z_$]*\s*\(|[{};]|^\s*Step\s+\d+|^\s*(?:Think(?:ing)?|Thought)\s*:|\b(?:okay|ok|hmm+|wait|actually|alright|let'?s|let me|i need to|i should|i'll|i will|i'm going to|i can|we need to|we should)\b/im.test(
      trimmed
    );
  if (looksMessyOrConversational) return true;
  if (trimmed.length >= 45) return true;
  if (typeof heuristicTldr === "string" && heuristicTldr.length >= 25) {
    return false;
  }
  return true;
}

export async function summarizeThoughtText({
  baseUrl,
  apiKey,
  model,
  reasoning,
  actionLabels = [],
  recentOpeners = [],
  timeoutMs = 8000,
  fetchImpl = fetch,
}) {
  try {
    if (!apiKey || typeof reasoning !== "string" || !reasoning.trim()) {
      return null;
    }
    const trimmed = reasoning.trim();
    const isDeepReasoning = trimmed.length >= 1800;
    const excerpt =
      trimmed.length > 3600
        ? `${trimmed.slice(0, 1800)}\n...\n${trimmed.slice(-1800)}`
        : trimmed;
    const actionsLine =
      Array.isArray(actionLabels) && actionLabels.length > 0
        ? `\nNext tool actions: ${actionLabels.slice(0, 6).join("; ")}`
        : "";
    const recentLine =
      Array.isArray(recentOpeners) && recentOpeners.length > 0
        ? `\nAvoid starting with any of these recently used opening words: ${recentOpeners.slice(-5).join(", ")}`
        : "";
    const userPrompt = `${excerpt}${actionsLine}${recentLine}`;
    const lengthGuidance = isDeepReasoning
      ? "2. Explain CAUSE -> EFFECT -> DECISION clearly. Since this reasoning covers substantial planning or root-cause analysis, use 2-3 short, information-dense paragraphs separated by blank lines (~85-150 words total) covering the key plan/constraints, root causes, and concrete resolution—never pad with filler."
      : "2. Explain CAUSE -> EFFECT -> DECISION (why something happens or what risk/constraint matters, then the concrete resolution). Do not pad trivial steps: use 1 sharp sentence (~18-35 words) for simple steps, or 1-2 short paragraphs separated by a blank line (2-4 sentences, ~45-95 words) for multi-part plans or trade-offs.";

    const url = `${baseUrl}/chat/completions`;
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        stream: false,
        reasoning_effort: "none",
        temperature: 0.35,
        max_tokens: isDeepReasoning ? 360 : 240,
        messages: [
          {
            role: "system",
            content: [
              "Distill an AI coding agent's raw chain-of-thought into a crisp, calm, explanatory engineering note matching Gemini's Thinking style.",
              "Core style rules:",
              "1. Lead directly with the TECHNICAL SUBJECT, CONSTRAINT, SYMPTOM, OR ROOT CAUSE (a concrete noun phrase)—NEVER narrate tool clicks.",
              lengthGuidance,
              "3. STRICTLY BANNED OPENING WORDS (never start a sentence or paragraph with these repetitive gerunds): Inspecting, Checking, Reading, Examining, Looking, Searching, Analyzing, Auditing, Reviewing, Opening, Fetching, Listing, Scanning, Running, Verifying, Updating, Editing.",
              "4. STRICTLY FORBIDDEN ANYWHERE: first-person ('I', 'me', 'my', 'we', 'let's', 'let me'), meta-talk ('The agent', 'The model', 'The assistant'), fillers ('Okay', 'Hmm', 'Wait', 'Actually', 'Now'), raw code blocks, bullet lists, markdown headings, step numbers ('Step X:'), or prefixes ('Think:', 'Thought:', 'TL;DR:', 'Summary:').",
              "5. Match the primary language of the reasoning.",
              "Style contrasts:",
              "- BAD: 'Inspecting bee-toolbar.css to check why buttons wrap on narrow viewports.'",
              "- GOOD: 'Responsive flex constraints in bee-toolbar.css risk pushing action buttons onto a second line on narrow viewports. Container sizing rules need verification to separate flex-wrap behavior from intrinsic width caps.'",
              "- BAD: 'Checking backend routing to verify whether bee-blueprint.js is allowed.'",
              "- GOOD: 'Unlisted static overlay assets trigger recursive redirect loops on public authentication routes. Backend allowlist rules need an explicit exemption or template exclusion before deployment.'",
            ].join("\n"),
          },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      return null;
    }
    const data = await response.json();
    const raw = data?.choices?.[0]?.message?.content;
    const cleaned = cleanThoughtTldr(sanitizeContent(raw, "").content, isDeepReasoning ? 3 : 2);
    if (!cleaned) {
      return null;
    }
    const usage = data?.usage ?? null;
    const cost =
      typeof usage?.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0
        ? usage.cost
        : estimateFireworksCost(model, usage);
    return { text: cleaned, usage, cost };
  } catch {
    return null;
  }
}
