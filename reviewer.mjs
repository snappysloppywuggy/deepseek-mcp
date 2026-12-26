import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  callFireworksChatStream,
  detectRawDsmlLeak,
  detectRepetitionLoop,
  estimateFireworksCost,
  resolveMaxTokens,
  resolveSampling,
  sanitizeContent,
} from "./fireworks.mjs";
import { logEvent } from "./logger.mjs";
import {
  buildMultimodalUserContent,
  executeWorkspaceTool,
  getToolDefinitions,
  isBlockedSecretPath,
  isInsideRoot,
  redactCommandSecrets,
  resolveSafePath,
} from "./tools.mjs";

const REVIEWER_MAX_STEPS = 10;
export const REVIEWER_DIFF_CAP = 36000;
const REVIEWER_NEW_FILE_CAP = 10000;

export function captureScopedDiff(workspaceRoot, files = []) {
  const safeFiles = [];
  if (Array.isArray(files)) {
    for (const raw of files) {
      if (safeFiles.length >= 12) break;
      const cleaned = String(raw || "").trim();
      if (!cleaned) continue;
      try {
        const resolved = resolveSafePath(workspaceRoot, cleaned, { mustExist: false });
        if (isBlockedSecretPath(resolved) || !isInsideRoot(workspaceRoot, resolved)) continue;
        const rel = path.relative(workspaceRoot, resolved).replace(/\\/g, "/");
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
        safeFiles.push({ rel, abs: resolved });
      } catch {
        // reject traversal, symlink escape, or blocked paths
      }
    }
  }
  const relFiles = safeFiles.map((f) => f.rel);

  let diffText = "";
  try {
    const args =
      relFiles.length > 0
        ? ["-c", "safe.directory=*", "diff", "--", ...relFiles]
        : ["-c", "safe.directory=*", "diff"];
    const out = execFileSync("git", args, {
      cwd: workspaceRoot,
      timeout: 4000,
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    diffText = (out || "").trim();
  } catch {
    diffText = "";
  }

  // Also include untracked / newly created files from `safeFiles` that don't show up in `git diff`
  const extraParts = [];
  for (const { rel, abs } of safeFiles) {
    if (diffText.includes(`b/${rel}`)) continue;
    try {
      const real = fs.realpathSync(abs);
      if (isBlockedSecretPath(real) || !isInsideRoot(workspaceRoot, real)) continue;
      const st = fs.statSync(real);
      if (!st.isFile() || st.size > 200000) continue;
      const content = fs.readFileSync(real, "utf8");
      const trimmed =
        content.length > REVIEWER_NEW_FILE_CAP
          ? `${content.slice(0, REVIEWER_NEW_FILE_CAP)}\n...(truncated)...`
          : content;
      extraParts.push(`--- NEW / UNTRACKED FILE: ${rel} ---\n${trimmed}`);
    } catch {
      // ignore missing/unreadable/escaping symlinks
    }
  }

  const combined = [diffText, ...extraParts].filter(Boolean).join("\n\n");
  const redacted = redactCommandSecrets(combined);
  if (redacted.length > REVIEWER_DIFF_CAP) {
    return `${redacted.slice(0, REVIEWER_DIFF_CAP)}\n...(diff truncated at ${REVIEWER_DIFF_CAP} chars; use read_file for remaining lines)...`;
  }
  return redacted;
}

export function resolveSafeReviewerScreenshots(workspaceRoot, screenshots = []) {
  if (!Array.isArray(screenshots) || screenshots.length === 0) return [];
  const out = [];
  for (const raw of screenshots.slice(0, 4)) {
    const s = String(raw || "").trim();
    if (!s) continue;
    if (/^https?:\/\//i.test(s) || s.startsWith("data:image/")) {
      out.push(s);
      continue;
    }
    try {
      const safeAbs = resolveSafePath(workspaceRoot, s, { mustExist: true });
      if (isBlockedSecretPath(safeAbs) || !isInsideRoot(workspaceRoot, safeAbs)) continue;
      out.push(safeAbs);
    } catch {
      // reject missing or out-of-workspace paths / symlinks
    }
  }
  return out;
}

export function buildEffortDisciplineRules(effort = "max") {
  const level = String(effort || "max").trim().toLowerCase();
  if (level === "low" || level === "medium") {
    return [
      `Reasoning discipline (effort=${level} — fast tactical audit):`,
      "- Stay sharp and fast: prioritize obvious logic bugs, broken imports/symbols, missing callers, and clear acceptance-criteria misses.",
      "- Avoid deep speculative multi-file dives; finish and emit your VERDICT within 1-3 steps.",
    ].join("\n");
  }
  if (level === "xhigh" || level === "max") {
    return [
      `Reasoning discipline (effort=${level} — deep adversarial audit with STRICT ANTI-LOOP GUARDRAILS):`,
      "- Use your high reasoning budget to catch subtle race conditions, edge cases, state/cache bugs, cross-layer route/CSP mismatches, and security/auth/financial invariant breaks.",
      "- STRICT SINGLE-PASS VERIFICATION: Never re-read the same file/line range or repeat the same grep_search twice. Once a fact is verified, lock it in and advance.",
      "- ZERO CIRCULAR SELF-DOUBT: Test each hypothesis ONCE against concrete code evidence. Confirmed defect -> record it immediately; disproved -> drop it permanently. Never loop with 'wait, let me re-check again...'.",
      "- BOUNDED REASONING & STEP BUDGET: Organize reasoning cleanly by file/risk without restating the diff. Spend at most 1-3 tool steps fetching missing cross-file context, then IMMEDIATELY emit VERDICT: CLEAN or VERDICT: ISSUES_FOUND.",
      "- No perfectionist nitpicking: ignore stylistic/formatting opinions and never burn extra steps when no real defect remains.",
    ].join("\n");
  }
  return [
    `Reasoning discipline (effort=${level} — balanced deep audit):`,
    "- Verify diff + cross-file callers, route/CSP allowlists, edge cases, and layout/visual constraints.",
    "- Do not re-read already-checked files or repeat identical searches; commit to your VERDICT within 2-5 steps once evidence is clear.",
  ].join("\n");
}

function buildReviewerSystemPrompt(
  workspaceRoot,
  maxSteps,
  reviewerInstructions = "",
  effort = "max"
) {
  const lines = [
    "You are a Layer-3 Independent Code & Visual Review Subagent (READ-ONLY) powered by DeepSeek V4.1 Flash 1214.",
    `Workspace root: ${workspaceRoot}`,
    `Step budget: ${maxSteps} read-only steps.`,
    "",
    "Mission:",
    "Independently audit the Executor's recent changes with a fresh, skeptical engineering eye. Catch real bugs, regressions, and unmet constraints BEFORE the work returns to the main Planner.",
    "",
    "What to check (HIGH-SIGNAL ONLY):",
    "1. Logic bugs, off-by-one errors, race conditions, unhandled null/empty/boundary states, or broken math/security/auth invariants.",
    "2. Cross-file & shared-module regressions: renamed symbols/exports with missed callers, missing imports, newly added modules/assets missing from build manifests/routing/allowlist configs, and whenever a SHARED-FILE RIPPLE-EFFECT ALERT is listed, verify that edits to shared modules/stylesheets do not break unmodified consumers (selectors, CSS cascade/specificity, shared state, or API contracts).",
    "3. Visual, UI, or rendering defects (when visual/UI/frontend/game files or screenshots are in scope): layout overflow/clipping, broken responsive or state constraints, or unintended regressions. If screenshots are attached or listed, inspect them visually.",
    "4. Strict adherence to the task's acceptance criteria and negative boundaries (no unrequested scope creep or decorative bloat).",
    "",
    buildEffortDisciplineRules(effort),
    "",
    "Rules:",
    "- You are STRICTLY READ-ONLY. Never attempt to edit files or run shell commands.",
    "- Use the preloaded git diff below first; only call read_file / grep_search / read_image to verify callers, allowlists, surrounding context, or screenshots.",
    "- Batch ALL independent read_file, grep_search, find_files, list_dir, and read_image calls into a SINGLE parallel tool-call turn whenever possible so the audit finishes in 1-2 steps.",
    "- Do NOT invent trivial style nitpicks. Only flag genuine CRITICAL, HIGH, or MEDIUM defects that affect correctness, security, layout, or acceptance criteria.",
    "- End with a crisp structured report starting with EXACTLY one of these lines:",
    "  VERDICT: CLEAN",
    "  or",
    "  VERDICT: ISSUES_FOUND",
    "- If ISSUES_FOUND, list numbered findings with exact `file:line`, severity (`CRITICAL`/`HIGH`/`MEDIUM`), concrete bug explanation, and exact fix instruction.",
    "- If CLEAN, give 1-2 short factual sentences confirming what was verified.",
  ];
  if (typeof reviewerInstructions === "string" && reviewerInstructions.trim().length > 0) {
    lines.push("", "Task-specific review rules from Planner (MUST enforce):", reviewerInstructions.trim());
  }
  return lines.join("\n");
}

export function parseReviewerVerdict(reportText) {
  const text = String(reportText || "").trim();
  if (!text || /^\s*VERDICT\s*:\s*INCOMPLETE\b/im.test(text)) {
    return { verdict: "incomplete", issuesCount: 0 };
  }
  const hasIssuesHeader = /^\s*VERDICT\s*:\s*ISSUES_FOUND\b/im.test(text);
  const hasCleanHeader = /^\s*VERDICT\s*:\s*CLEAN\b/im.test(text);
  let verdict = "clean";
  if (hasIssuesHeader) {
    verdict = "issues_found";
  } else if (!hasCleanHeader && /\b(CRITICAL|HIGH|MEDIUM)\b/.test(text)) {
    verdict = "issues_found";
  }

  let issuesCount = 0;
  if (verdict === "issues_found") {
    const severityMatches = text.match(/\b(CRITICAL|HIGH|MEDIUM)\b/g);
    const numberedMatches = text.match(/^\s*\d+\.\s+/gm);
    issuesCount = Math.max(
      1,
      severityMatches ? severityMatches.length : 0,
      numberedMatches ? numberedMatches.length : 0
    );
  }
  return { verdict, issuesCount };
}

export async function runReviewSubagent({
  parentRunId,
  reviewerNum,
  label,
  files = [],
  focus = "",
  screenshots = [],
  parentTaskPreview = "",
  workspaceRoot,
  baseUrl,
  apiKey,
  model,
  fallbackModel,
  timeoutMs = 120000,
  defaultMaxTokens = 32768,
  effort = "max",
  reviewerInstructions = "",
  onUsage,
}) {
  const startMs = Date.now();
  const reviewerId = `${parentRunId}:rev-${reviewerNum}`;
  const normalizedEffort = ["low", "medium", "high", "xhigh", "max"].includes(
    String(effort || "").trim().toLowerCase()
  )
    ? String(effort).trim().toLowerCase()
    : "max";
  const isDeepEffort = normalizedEffort === "max" || normalizedEffort === "xhigh";
  const effortTokenCap = isDeepEffort ? 32768 : normalizedEffort === "low" ? 8192 : 16384;
  const effortTimeoutCap = isDeepEffort ? 180000 : normalizedEffort === "low" ? 90000 : 120000;
  const tools = getToolDefinitions("read_only");
  const sampling = resolveSampling({ reasoningEffort: normalizedEffort });
  const resolvedMaxTokens = resolveMaxTokens({
    requestedMaxTokens: Math.max(Math.min(defaultMaxTokens, effortTokenCap), effortTokenCap),
    defaultMaxTokens: effortTokenCap,
    reasoningEffort: normalizedEffort,
  });
  const toolCtx = {
    workspaceRoot,
    mode: "read_only",
    tracker: { created: new Set(), modified: new Set(), deleted: new Set() },
  };

  const scopedDiff = captureScopedDiff(workspaceRoot, files);
  const filesList =
    Array.isArray(files) && files.length > 0
      ? files.slice(0, 12).join(", ")
      : "(all modified workspace files)";

  const promptParts = [
    `Review target (#${reviewerNum}): ${label || "Recent code changes"}`,
    `Files in scope: ${filesList}`,
  ];
  if (focus && focus.trim()) {
    promptParts.push(`Specific review focus & invariants:\n${focus.trim()}`);
  }
  if (parentTaskPreview && parentTaskPreview.trim()) {
    promptParts.push(`Parent task context:\n${parentTaskPreview.trim()}`);
  }
  if (scopedDiff) {
    promptParts.push(`PRELOADED GIT DIFF / NEW FILES:\n\`\`\`diff\n${scopedDiff}\n\`\`\``);
  } else {
    promptParts.push(
      "No git diff output was captured (files may already be staged/committed or outside git). Use read_file on the files in scope to inspect them."
    );
  }
  if (Array.isArray(screenshots) && screenshots.length > 0) {
    promptParts.push(
      `Screenshots attached/referenced for visual audit: ${screenshots.slice(0, 4).join(", ")}`
    );
  }

  let userContent = promptParts.join("\n\n");
  if (Array.isArray(screenshots) && screenshots.length > 0) {
    const resolvedImages = resolveSafeReviewerScreenshots(workspaceRoot, screenshots);
    if (resolvedImages.length > 0) {
      try {
        const mm = buildMultimodalUserContent(userContent, resolvedImages, {
          workspaceRoot,
          allowOutsideWorkspace: false,
          imageDetail: "auto",
        });
        userContent = mm.content;
      } catch {
        // Fallback to plain text if image path is missing; reviewer can still use read_image
      }
    }
  }

  const messages = [
    {
      role: "system",
      content: buildReviewerSystemPrompt(
        workspaceRoot,
        REVIEWER_MAX_STEPS,
        reviewerInstructions,
        normalizedEffort
      ),
    },
    { role: "user", content: userContent },
  ];

  logEvent("reviewer_start", {
    run_id: parentRunId,
    reviewer_id: reviewerId,
    reviewer_num: reviewerNum,
    label,
    effort: normalizedEffort,
    files: Array.isArray(files) ? files.slice(0, 12) : [],
    screenshots_count: Array.isArray(screenshots) ? screenshots.length : 0,
  });

  let stepsUsed = 0;
  let finalReport = "";
  let resolvedModel = model;
  let totalCost = 0;
  let forceVerdictNext = false;
  let forcedVerdict = false;
  let recoveryRetries = 0;
  const seenToolSigs = new Set();
  let consecutiveDupBatches = 0;

  try {
    for (let step = 1; step <= REVIEWER_MAX_STEPS; step += 1) {
      stepsUsed = step;
      const isLastStep = step === REVIEWER_MAX_STEPS || forceVerdictNext;
      if (isLastStep) {
        forcedVerdict = true;
      }
      const payload = {
        model,
        messages: isLastStep
          ? [
              ...messages,
              {
                role: "user",
                content:
                  "Final verdict step: do NOT call any more tools and do NOT re-analyze already checked files. Output your concise VERDICT: CLEAN or VERDICT: ISSUES_FOUND report right now.",
              },
            ]
          : messages,
        ...(isLastStep ? {} : { tools, parallel_tool_calls: true }),
        temperature: sampling.temperature,
        max_tokens: resolvedMaxTokens,
        reasoning_effort: normalizedEffort,
      };
      if (sampling.top_p !== undefined) {
        payload.top_p = sampling.top_p;
      }

      const res = await callFireworksChatStream({
        baseUrl,
        apiKey,
        timeoutMs: Math.min(timeoutMs, effortTimeoutCap),
        payload,
        cacheKey: `rev:${reviewerId}`,
        fallbackModel,
      });

      resolvedModel = res.model || resolvedModel;
      if (res.usage) {
        const c =
          typeof res.usage.cost === "number" && Number.isFinite(res.usage.cost)
            ? res.usage.cost
            : estimateFireworksCost(resolvedModel, res.usage);
        totalCost += c;
        if (typeof onUsage === "function") {
          onUsage(res.usage, resolvedModel, Boolean(res.fallbackUsed));
        }
      }

      const toolCalls = Array.isArray(res.message?.tool_calls) ? res.message.tool_calls : [];
      const sanitized = sanitizeContent(res.message?.content, res.message?.reasoning_content);
      const hasLoop =
        detectRepetitionLoop(sanitized.reasoning) || detectRepetitionLoop(sanitized.content);
      const hasDsml = detectRawDsmlLeak(sanitized.content);

      if ((hasLoop || hasDsml) && recoveryRetries < 1 && step < REVIEWER_MAX_STEPS) {
        recoveryRetries += 1;
        forceVerdictNext = true;
        logEvent("reviewer_recovery", {
          run_id: parentRunId,
          reviewer_id: reviewerId,
          step,
          effort: normalizedEffort,
          reason: hasLoop ? "repetition_loop" : "dsml_leak",
        });
        continue;
      }

      if (toolCalls.length > 0 && !isLastStep) {
        const assistantMsg = {
          role: "assistant",
          content: sanitized.content || null,
          tool_calls: toolCalls,
        };
        if (sanitized.reasoning.length > 0) {
          assistantMsg.reasoning_content = sanitized.reasoning;
        }
        messages.push(assistantMsg);

        const attachedImages = [];
        let dupCount = 0;
        const planned = toolCalls.map((tc) => {
          const tName = tc.function?.name || "";
          const rawArgs = tc.function?.arguments ?? "{}";
          let sigArgs = typeof rawArgs === "string" ? rawArgs.trim() : JSON.stringify(rawArgs || {});
          try {
            const parsed = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
            if (parsed && typeof parsed === "object") {
              sigArgs = JSON.stringify(
                Object.keys(parsed)
                  .sort()
                  .reduce((acc, k) => {
                    acc[k] = parsed[k];
                    return acc;
                  }, {})
              );
            }
          } catch {
            // keep raw string
          }
          const sig = `${tName}:${sigArgs}`;
          if (seenToolSigs.has(sig)) {
            dupCount += 1;
            return { tc, duplicate: true };
          }
          seenToolSigs.add(sig);
          return { tc, duplicate: false, tName, rawArgs };
        });

        const batchResults = await Promise.all(
          planned.map(async (item) => {
            if (item.duplicate) {
              return {
                tc: item.tc,
                output:
                  "[Anti-loop] Duplicate read-only query already executed earlier in this review. Reuse the result already in context and move to the next check or emit your VERDICT now.",
                attachedImage: null,
              };
            }
            const execRes = await executeWorkspaceTool(item.tName, item.rawArgs, toolCtx);
            return {
              tc: item.tc,
              output: execRes.output,
              attachedImage: execRes.attachedImage || null,
            };
          })
        );

        for (let bi = 0; bi < batchResults.length; bi += 1) {
          const item = batchResults[bi];
          let toolOut = item.output;
          if (bi === batchResults.length - 1) {
            if (step === REVIEWER_MAX_STEPS - 1) {
              toolOut += `\n\n[Review budget notice: step ${step}/${REVIEWER_MAX_STEPS}. Final tool step used — emit your concise VERDICT: CLEAN or VERDICT: ISSUES_FOUND on the next turn.]`;
            } else if (step >= 6) {
              toolOut += `\n\n[Review budget notice: step ${step}/${REVIEWER_MAX_STEPS}. STOP exploratory searches — emit your concise VERDICT: CLEAN or VERDICT: ISSUES_FOUND on the next turn unless verifying one confirmed bug.]`;
            } else if (step >= 4) {
              toolOut += `\n\n[Review budget notice: step ${step}/${REVIEWER_MAX_STEPS}. Wrap up any remaining cross-file check in 1 batched turn, then emit your VERDICT immediately.]`;
            }
          }
          messages.push({
            role: "tool",
            tool_call_id: item.tc.id,
            content: toolOut,
          });
          if (item.attachedImage) {
            attachedImages.push(item.attachedImage);
          }
        }
        if (dupCount === toolCalls.length) {
          consecutiveDupBatches += 1;
          if (consecutiveDupBatches >= 2) {
            forceVerdictNext = true;
          }
        } else {
          consecutiveDupBatches = 0;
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
        continue;
      }

      const trimmedContent = sanitized.content.trim();
      finalReport = trimmedContent
        ? trimmedContent
        : "VERDICT: INCOMPLETE\nReviewer stopped without emitting a final verdict (empty response or max_tokens reached).";
      break;
    }

    const { verdict, issuesCount } = parseReviewerVerdict(finalReport);
    const statusVal = verdict === "incomplete" ? "incomplete" : "completed";
    const durationMs = Date.now() - startMs;

    logEvent("reviewer_end", {
      run_id: parentRunId,
      reviewer_id: reviewerId,
      reviewer_num: reviewerNum,
      label,
      effort: normalizedEffort,
      status: statusVal,
      verdict,
      issues_count: issuesCount,
      steps_used: stepsUsed,
      forced_verdict: forcedVerdict,
      duration_ms: durationMs,
      cost: totalCost,
    });

    return {
      id: reviewerId,
      num: reviewerNum,
      label,
      effort: normalizedEffort,
      status: statusVal,
      verdict,
      issuesCount,
      stepsUsed,
      forcedVerdict,
      durationMs,
      cost: totalCost,
      files: Array.isArray(files) ? files.slice(0, 12) : [],
      report: redactCommandSecrets(finalReport),
      error: null,
    };
  } catch (err) {
    const durationMs = Date.now() - startMs;
    const errMsg = redactCommandSecrets(err?.message || String(err));
    logEvent("reviewer_end", {
      run_id: parentRunId,
      reviewer_id: reviewerId,
      reviewer_num: reviewerNum,
      label,
      effort: normalizedEffort,
      status: "error",
      verdict: "error",
      issues_count: 0,
      steps_used: stepsUsed,
      duration_ms: durationMs,
      cost: totalCost,
      error: errMsg,
    });
    return {
      id: reviewerId,
      num: reviewerNum,
      label,
      effort: normalizedEffort,
      status: "error",
      verdict: "error",
      issuesCount: 0,
      stepsUsed,
      durationMs,
      cost: totalCost,
      files: Array.isArray(files) ? files.slice(0, 12) : [],
      report: "",
      error: errMsg,
    };
  }
}
