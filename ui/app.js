import {
  App,
  McpUiOpenLinkResultSchema,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const root = document.getElementById("app");
const app = new App({ name: "DeepSeek Live", version: "2.11.2" }, {});

const SURFACE = window.__DS_SURFACE__ === "monitor" ? "monitor" : "inline";
const IS_MONITOR = SURFACE === "monitor";

let state = {
  run: null,
  recentRuns: [],
  selectedRunId: null,
  lockedRunId: null,
  query: {},
  lastSeq: -1,
  polling: false,
  pollTimer: null,
  tickTimer: null,
  cancelled: false,
  frozen: false,
  cardOpen: IS_MONITOR,
  expandedThoughts: new Set(),
  expandedTools: new Set(),
  diffOpen: false,
  responseOpen: false,
};

function hashTask(taskStr) {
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

function clearEl(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function attachAutoHideScrollbar(node) {
  if (!node) return node;
  node.classList.add("ag-scroll");
  let hideTimer = null;
  let dragging = false;

  const hideNow = () => {
    if (dragging) return;
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    node.classList.remove("scroll-visible");
  };

  const showBriefly = () => {
    node.classList.add("scroll-visible");
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (!dragging) {
      hideTimer = setTimeout(() => {
        node.classList.remove("scroll-visible");
        hideTimer = null;
      }, 750);
    }
  };

  node.addEventListener("scroll", showBriefly, { passive: true });
  node.addEventListener("wheel", showBriefly, { passive: true });
  node.addEventListener("mousemove", showBriefly, { passive: true });
  node.addEventListener("mouseleave", hideNow);
  node.addEventListener("pointerdown", () => {
    dragging = true;
    showBriefly();
    const onEnd = () => {
      dragging = false;
      showBriefly();
    };
    window.addEventListener("pointerup", onEnd, { once: true });
    window.addEventListener("pointercancel", onEnd, { once: true });
  });
  return node;
}

function createChevron(isOpen, tier = "sub") {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("class", `ag-chev ag-chev-${tier}${isOpen ? " open" : ""}`);
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svgNS, "path");
  path.setAttribute("d", "M4.5 2.5L8 6L4.5 9.5");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.35");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.appendChild(path);
  return svg;
}

function formatClockSeconds(totalSec) {
  const sec = Math.max(0, Math.round(totalSec));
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

function formatDuration(ms) {
  if (typeof ms !== "number" || ms < 0) return "0.0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return formatClockSeconds(ms / 1000);
}

function formatSeconds(ms) {
  if (typeof ms !== "number" || ms <= 0) return "<1s";
  const sec = Math.round(ms / 1000);
  return sec <= 0 ? "<1s" : formatClockSeconds(sec);
}

function formatTokens(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "0";
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(2)}K`;
  return String(Math.round(n));
}

function computeDisplayCost(run) {
  const u = run?.usage || {};
  if (typeof u.cost === "number" && u.cost > 0) return u.cost;
  const promptTokens = typeof u.promptTokens === "number" ? u.promptTokens : 0;
  const cachedTokens = typeof u.cachedTokens === "number" ? u.cachedTokens : 0;
  const completionTokens = typeof u.completionTokens === "number" ? u.completionTokens : 0;
  if (promptTokens <= 0 && completionTokens <= 0) return 0;
  const uncachedTokens = Math.max(0, promptTokens - cachedTokens);
  const isUltrafast =
    typeof run?.model === "string" && run.model.toLowerCase().includes("ultrafast");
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

function shortModel(m) {
  if (!m) return "DeepSeek";
  const parts = String(m).split("/");
  return parts[parts.length - 1];
}

function createSvgEl(tag, attrs = {}) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

function createFileIcon(filename) {
  const raw = String(filename || "");
  const base = raw.split(/[\\/]/).pop().toLowerCase();
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot + 1) : "";
  const svg = createSvgEl("svg", {
    class: "ag-file-icon",
    viewBox: "0 0 16 16",
    "aria-hidden": "true",
  });

  // package.json -> green Node hexagon (Antigravity native style)
  if (base === "package.json" || base === "package-lock.json") {
    svg.appendChild(
      createSvgEl("path", {
        d: "M8 1.4L13.6 4.6v6.8L8 14.6L2.4 11.4V4.6L8 1.4z",
        fill: "none",
        stroke: "#5ec269",
        "stroke-width": "1.35",
        "stroke-linejoin": "round",
      })
    );
    const t = createSvgEl("text", {
      x: "8",
      y: "8.4",
      "text-anchor": "middle",
      "dominant-baseline": "central",
      fill: "#5ec269",
      "font-size": "5.8",
      "font-weight": "700",
      "font-family": "system-ui, sans-serif",
    });
    t.textContent = "JS";
    svg.appendChild(t);
    return svg;
  }

  switch (ext) {
    case "js":
    case "mjs":
    case "cjs":
    case "jsx": {
      const t = createSvgEl("text", {
        x: "8",
        y: "8.4",
        "text-anchor": "middle",
        "dominant-baseline": "central",
        fill: "#e5c03c",
        "font-size": "10.6",
        "font-weight": "700",
        "letter-spacing": "-0.45",
        "font-family": "system-ui, -apple-system, sans-serif",
      });
      t.textContent = "JS";
      svg.appendChild(t);
      return svg;
    }
    case "ts":
    case "mts":
    case "cts":
    case "tsx": {
      const t = createSvgEl("text", {
        x: "8",
        y: "8.4",
        "text-anchor": "middle",
        "dominant-baseline": "central",
        fill: "#4da6ff",
        "font-size": "10.6",
        "font-weight": "700",
        "letter-spacing": "-0.45",
        "font-family": "system-ui, -apple-system, sans-serif",
      });
      t.textContent = "TS";
      svg.appendChild(t);
      return svg;
    }
    case "go": {
      // Cyan Go speed-lines + GO curves (matches Antigravity's native Go icon)
      svg.appendChild(
        createSvgEl("path", {
          d: "M1.3 6.3h2.1M1 8.3h1.8M1.7 10.2h1.6",
          stroke: "#29b6f6",
          "stroke-width": "1.1",
          "stroke-linecap": "round",
        })
      );
      svg.appendChild(
        createSvgEl("path", {
          d: "M8.8 6.4A2.1 2.1 0 1 0 9 8.6H7.2",
          fill: "none",
          stroke: "#29b6f6",
          "stroke-width": "1.35",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        })
      );
      svg.appendChild(
        createSvgEl("circle", {
          cx: "12.5",
          cy: "8.1",
          r: "2.05",
          fill: "none",
          stroke: "#29b6f6",
          "stroke-width": "1.35",
        })
      );
      return svg;
    }
    case "css":
    case "scss":
    case "less": {
      // Sky-blue curly braces { } (matches Antigravity's native CSS icon)
      svg.appendChild(
        createSvgEl("path", {
          d: "M6 3.5c-1.1 0-1.4.6-1.4 1.5v1.6c0 .8-.5 1.4-1.2 1.4.7 0 1.2.6 1.2 1.4V11c0 .9.3 1.5 1.4 1.5M10 3.5c1.1 0 1.4.6 1.4 1.5v1.6c0 .8.5 1.4 1.2 1.4-.7 0-1.2.6-1.2 1.4V11c0 .9-.3 1.5-1.4 1.5",
          fill: "none",
          stroke: "#42a5f5",
          "stroke-width": "1.35",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        })
      );
      return svg;
    }
    case "json":
    case "jsonc": {
      svg.appendChild(
        createSvgEl("path", {
          d: "M6 3.5c-1.1 0-1.4.6-1.4 1.5v1.6c0 .8-.5 1.4-1.2 1.4.7 0 1.2.6 1.2 1.4V11c0 .9.3 1.5 1.4 1.5M10 3.5c1.1 0 1.4.6 1.4 1.5v1.6c0 .8.5 1.4 1.2 1.4-.7 0-1.2.6-1.2 1.4V11c0 .9-.3 1.5-1.4 1.5",
          fill: "none",
          stroke: "#e2b93d",
          "stroke-width": "1.35",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        })
      );
      return svg;
    }
    case "html":
    case "htm":
    case "xml": {
      svg.appendChild(
        createSvgEl("path", {
          d: "M5.4 4.8L2.2 8l3.2 3.2M10.6 4.8L13.8 8l-3.2 3.2M8.9 3.8L7.1 12.2",
          fill: "none",
          stroke: "#e86f3a",
          "stroke-width": "1.35",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        })
      );
      return svg;
    }
    case "md":
    case "mdx": {
      svg.appendChild(
        createSvgEl("path", {
          d: "M2.2 11.4V4.8l2.5 3.1 2.5-3.1v6.6M11.6 4.8v6.2M9.6 9.1l2 2.1 2-2.1",
          fill: "none",
          stroke: "#6cb6ff",
          "stroke-width": "1.3",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        })
      );
      return svg;
    }
    case "py": {
      svg.appendChild(
        createSvgEl("path", {
          d: "M8 2.2c-2 0-2.8.8-2.8 2v1.6h3.2v.7H4.3c-1.1 0-2 .8-2 2.3s.8 2.3 1.8 2.3h1v-1.4c0-1.1.9-2 2-2h2.7c.9 0 1.6-.7 1.6-1.6V4.2c0-1.2-.9-2-3.4-2z",
          fill: "#4b8bbe",
        })
      );
      svg.appendChild(
        createSvgEl("path", {
          d: "M8 13.8c2 0 2.8-.8 2.8-2v-1.6H7.6v-.7h4.1c1.1 0 2-.8 2-2.3s-.8-2.3-1.8-2.3h-1v1.4c0 1.1-.9 2-2 2H6.2c-.9 0-1.6.7-1.6 1.6v1.9c0 1.2.9 2 3.4 2z",
          fill: "#ffd43b",
        })
      );
      return svg;
    }
    case "sh":
    case "bash":
    case "zsh":
    case "ps1":
    case "bat":
    case "cmd": {
      svg.appendChild(
        createSvgEl("path", {
          d: "M3 5l3.2 3L3 11M7.6 11h5.2",
          fill: "none",
          stroke: "#5ec269",
          "stroke-width": "1.4",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        })
      );
      return svg;
    }
    case "png":
    case "jpg":
    case "jpeg":
    case "webp":
    case "gif":
    case "svg": {
      svg.appendChild(
        createSvgEl("rect", {
          x: "2.2",
          y: "3",
          width: "11.6",
          height: "10",
          rx: "1.6",
          fill: "none",
          stroke: "#b392f0",
          "stroke-width": "1.25",
        })
      );
      svg.appendChild(
        createSvgEl("path", {
          d: "M3.4 11.4l2.8-3 2.2 2.2 1.8-1.9 2.4 2.7",
          fill: "none",
          stroke: "#b392f0",
          "stroke-width": "1.2",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        })
      );
      return svg;
    }
    default: {
      svg.appendChild(
        createSvgEl("path", {
          d: "M4.2 2.3h5l2.8 2.8v8.6H4.2V2.3zM9 2.3v3h3",
          fill: "none",
          stroke: "#8c929c",
          "stroke-width": "1.2",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
        })
      );
      return svg;
    }
  }
}

function toFileUri(workspaceDir, relPath) {
  const base = String(workspaceDir || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const rel = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  const full = base ? `${base}/${rel}` : rel;
  const segments = full.split("/").map((seg, idx) => {
    if (idx === 0 && /^[A-Za-z]:$/.test(seg)) return seg;
    return encodeURIComponent(seg);
  });
  const encoded = segments.join("/");
  if (/^[A-Za-z]:\//.test(encoded)) {
    return `file:///${encoded}`;
  }
  return encoded.startsWith("/") ? `file://${encoded}` : `file:///${encoded}`;
}

async function openFileInPane(workspaceDir, relPath, startLine = null, endLine = null) {
  if (!relPath) return;
  const baseUri = toFileUri(workspaceDir, relPath);
  if (Number.isInteger(startLine) && startLine >= 1) {
    const hasEnd = Number.isInteger(endLine) && endLine >= startLine;
    const frag = hasEnd ? `#L${startLine}-L${endLine}` : `#L${startLine}`;
    const params = {
      tabType: "fileView",
      uri: `${baseUri}${frag}`,
      startLine,
      ...(hasEnd ? { endLine } : {}),
    };
    try {
      const res = await app.request(
        { method: "com.google.antigravity/toggle-aux-pane", params },
        McpUiOpenLinkResultSchema
      );
      if (!res?.isError) return;
    } catch {
      // Fallback to plain baseUri below
    }
  }
  try {
    await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri: baseUri },
      },
      McpUiOpenLinkResultSchema
    );
  } catch {
    // Ignore if unsupported by host
  }
}

function countAllTools(run) {
  if (!run || !Array.isArray(run.steps)) return 0;
  let total = 0;
  for (const s of run.steps) {
    if (Array.isArray(s.toolCalls)) total += s.toolCalls.length;
  }
  return total;
}

function countChangedFiles(run) {
  if (!run || !run.files) return 0;
  return (
    (run.files.created?.length || 0) +
    (run.files.modified?.length || 0) +
    (run.files.deleted?.length || 0)
  );
}

function appendInlineMarkdown(parent, text) {
  const parts = String(text || "").split(/(`[^`]+`)/g);
  for (const part of parts) {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      parent.appendChild(el("code", null, part.slice(1, -1)));
    } else if (part) {
      parent.appendChild(document.createTextNode(part));
    }
  }
}

function renderSafeMarkdown(container, text) {
  const raw = String(text || "");
  if (!raw.trim()) return;
  const lines = raw.split(/\r?\n/);
  let inCode = false;
  let codeBuf = [];
  let listEl = null;

  const flushList = () => {
    if (listEl) {
      container.appendChild(listEl);
      listEl = null;
    }
  };

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      flushList();
      if (inCode) {
        const pre = el("pre");
        pre.appendChild(el("code", null, codeBuf.join("\n")));
        container.appendChild(pre);
        codeBuf = [];
        inCode = false;
      } else {
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      flushList();
      continue;
    }
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      flushList();
      const tag = `h${Math.min(4, headingMatch[1].length)}`;
      const h = el(tag);
      appendInlineMarkdown(h, headingMatch[2]);
      container.appendChild(h);
      continue;
    }
    const listMatch = trimmed.match(/^[-*]\s+(.+)$/);
    if (listMatch) {
      if (!listEl) listEl = el("ul");
      const li = el("li");
      appendInlineMarkdown(li, listMatch[1]);
      listEl.appendChild(li);
      continue;
    }
    flushList();
    const p = el("p");
    appendInlineMarkdown(p, trimmed);
    container.appendChild(p);
  }
  flushList();
  if (inCode && codeBuf.length > 0) {
    const pre = el("pre");
    pre.appendChild(el("code", null, codeBuf.join("\n")));
    container.appendChild(pre);
  }
}

function appendHeaderTitle(parent, run) {
  if (state.cancelled) {
    parent.appendChild(el("span", "header-title", "DeepSeek MCP Agent cancelled"));
    return;
  }
  if (!run) {
    parent.appendChild(
      el("span", "header-title", IS_MONITOR ? "DeepSeek Live waiting" : "DeepSeek MCP Agent starting")
    );
    return;
  }
  const durMs =
    run.status === "running" && run.startedAt
      ? Date.now() - run.startedAt
      : run.durationMs || 0;
  if (run.status === "running") {
    const curStep = run.currentStep || 1;
    const maxSteps = run.maxSteps || 100;
    const act = (run.currentAction || "Thinking").replace(/\.{3}$/, "");
    const text = `DeepSeek MCP Agent (step ${curStep}/${maxSteps}): ${act}`;
    const titleEl = el("span", "header-title", text);
    titleEl.title = text;
    parent.appendChild(titleEl);
    return;
  }
  const statusSuffix =
    run.status === "completed"
      ? ""
      : run.status === "stuck_loop_stopped"
        ? " · Stopped (loop)"
        : run.status === "max_steps_reached"
          ? " · Max steps"
          : " · Error";
  const text = `DeepSeek MCP Agent worked for ${formatDuration(durMs)}${statusSuffix}`;
  const titleEl = el("span", "header-title", text);
  titleEl.title = text;
  parent.appendChild(titleEl);
}

function createFilePill(run, m, extraRangeText = "") {
  const pill = el("span", "ag-file-pill");
  pill.setAttribute("role", "button");
  pill.setAttribute("tabindex", "0");
  pill.title = `Open in sidebar: ${m.rel || m.file}${extraRangeText ? ` ${extraRangeText}` : ""}`;
  pill.appendChild(createFileIcon(m.file));
  pill.appendChild(el("span", "ag-file", m.file));
  if (extraRangeText) {
    pill.appendChild(el("span", "ag-range", extraRangeText));
  }

  let startLine = null;
  let endLine = null;
  if (Number.isInteger(m.startLine) && m.startLine >= 1) {
    startLine = m.startLine;
    endLine = Number.isInteger(m.endLine) && m.endLine >= m.startLine ? m.endLine : m.startLine;
  } else if (Array.isArray(m.diffHunks) && m.diffHunks.length > 0) {
    const hLines = Array.isArray(m.diffHunks[0]?.lines) ? m.diffHunks[0].lines : [];
    const nums = hLines
      .map((l) => (Number.isInteger(l?.newLine) ? l.newLine : Number.isInteger(l?.oldLine) ? l.oldLine : null))
      .filter((n) => n !== null);
    if (nums.length > 0) {
      startLine = nums[0];
      endLine = nums[nums.length - 1];
    }
  }

  const open = (e) => {
    e.stopPropagation();
    openFileInPane(run.workspaceDir, m.rel || m.file, startLine, endLine);
  };
  pill.addEventListener("click", open);
  pill.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      open(e);
    }
  });
  return pill;
}

async function openDiffInPane(run, stepNum, tc) {
  const m = tc?.meta || {};
  try {
    const res = await app.callServerTool({
      name: "prepare_diff_file",
      arguments: {
        run_id: run?.runId || "run",
        step: stepNum,
        file: m.file || "edit",
        rel: m.rel || m.file || "",
        added: m.added ?? 0,
        removed: m.removed ?? 0,
        diff_hunks: Array.isArray(m.diffHunks) ? m.diffHunks : [],
      },
    });
    const uri = res?.structuredContent?.uri;
    if (uri) {
      await app.request(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: { tabType: "fileView", uri },
        },
        McpUiOpenLinkResultSchema
      );
      return;
    }
  } catch {
    // Fallback to opening the target file directly
  }
  await openFileInPane(run?.workspaceDir, m.rel || m.file);
}

function renderToolRow(run, stepNum, tc) {
  const key = `${stepNum}:${tc.id}`;
  const row = el("div", "ag-row-wrap");

  const m = tc.meta || null;
  const isRunning = tc.status === "running";
  const isErr = tc.status === "error";
  const isInlineExpandable =
    isErr ||
    tc.name === "run_command" ||
    tc.name === "grep_search" ||
    tc.name === "list_dir" ||
    tc.name === "find_files";

  const container = el(isInlineExpandable ? "button" : "div", `ag-row ${isInlineExpandable ? "expandable-row" : "static-row"}`);
  if (isInlineExpandable) {
    container.type = "button";
  }

  if (tc.name === "read_file" && m) {
    const rangeText = m.startLine && m.endLine ? `#L${m.startLine}-${m.endLine}` : "";
    container.appendChild(el("span", "ag-verb", isRunning ? "Analyzing" : "Analyzed"));
    container.appendChild(createFilePill(run, m, rangeText));
  } else if ((tc.name === "edit_file" || tc.name === "write_file") && m) {
    const verb =
      isErr
        ? tc.name === "write_file"
          ? "Write failed"
          : "Edit failed"
        : m.kind === "created"
          ? "Created"
          : isRunning
            ? "Editing"
            : "Edited";
    container.appendChild(el("span", isErr ? "ag-verb ag-err" : "ag-verb", verb));
    container.appendChild(createFilePill(run, m));
    if (!isErr && (typeof m.added === "number" || typeof m.removed === "number")) {
      if (m.kind !== "created" || (m.removed ?? 0) > 0) {
        const diffPill = el("span", "ag-diff-pill");
        diffPill.setAttribute("role", "button");
        diffPill.setAttribute("tabindex", "0");
        diffPill.setAttribute("data-tip", "Open Diff");
        diffPill.title = "Open Diff in sidebar";
        diffPill.appendChild(el("span", "ag-add", `+${m.added ?? 0}`));
        diffPill.appendChild(el("span", "ag-del", `\u2212${m.removed ?? 0}`));
        const openDiff = (e) => {
          e.stopPropagation();
          openDiffInPane(run, stepNum, tc);
        };
        diffPill.addEventListener("click", openDiff);
        diffPill.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openDiff(e);
          }
        });
        container.appendChild(diffPill);
      }
    }
  } else if (tc.name === "delete_file" && m) {
    container.appendChild(el("span", isErr ? "ag-verb ag-err" : "ag-verb", isErr ? "Delete failed" : "Deleted"));
    container.appendChild(createFileIcon(m.file));
    container.appendChild(el("span", "ag-file", m.file));
  } else if (tc.name === "read_image" && m) {
    container.appendChild(el("span", "ag-verb", "Inspected"));
    container.appendChild(createFilePill(run, m));
  } else if (tc.name === "run_command") {
    const cmdText = m?.command || tc.summary || "";
    container.appendChild(el("span", "ag-verb", isRunning ? "Running" : "Ran"));
    container.appendChild(el("span", "ag-cmd", cmdText));
    if (isErr && m?.exitCode !== undefined && m?.exitCode !== null) {
      container.appendChild(el("span", "ag-del", `exit ${m.exitCode}`));
    }
  } else if (tc.name === "grep_search" && m) {
    container.appendChild(el("span", "ag-verb", "Searched"));
    container.appendChild(el("span", "ag-cmd", `"${m.pattern}"`));
    container.appendChild(el("span", "ag-muted", `(${m.matches} hits)`));
  } else if (tc.name === "find_files" && m) {
    container.appendChild(el("span", "ag-verb", "Found"));
    container.appendChild(el("span", "ag-muted", `${m.matches} files`));
    container.appendChild(el("span", "ag-cmd", m.pattern));
  } else if (tc.name === "list_dir" && m) {
    container.appendChild(el("span", "ag-verb", "Listed"));
    container.appendChild(el("span", "ag-file", m.path || "."));
    container.appendChild(el("span", "ag-muted", `(${m.entries} items)`));
  } else if (tc.name === "spawn_reviewer") {
    container.appendChild(el("span", isErr ? "ag-verb ag-err" : "ag-verb", "Spawned"));
    const labelText = m?.num ? `Reviewer #${m.num} · ${m.label || "diff audit"}` : tc.summary || "Reviewer";
    container.appendChild(el("span", "ag-file", labelText));
    if (m?.filesCount) {
      container.appendChild(el("span", "ag-muted", `(${m.filesCount} files)`));
    }
  } else {
    container.appendChild(el("span", isErr ? "ag-verb ag-err" : "ag-verb", tc.actionLabel || tc.name));
  }

  if (isInlineExpandable) {
    container.appendChild(createChevron(state.expandedTools.has(key), "sub"));
    container.addEventListener("click", () => {
      if (state.expandedTools.has(key)) {
        state.expandedTools.delete(key);
      } else {
        state.expandedTools.add(key);
      }
      render();
    });
  }

  row.appendChild(container);

  if (isInlineExpandable && state.expandedTools.has(key) && tc.outputPreview) {
    row.appendChild(attachAutoHideScrollbar(el("pre", "ag-output", tc.outputPreview)));
  }

  return row;
}

function render() {
  if (!root) return;
  const prevFeed = root.querySelector(".ag-feed");
  const prevFeedScrollTop = prevFeed ? prevFeed.scrollTop : 0;
  const run = state.run;
  const isExpanded = state.cardOpen;
  root.className = `shell ${isExpanded ? "expanded" : "collapsed"}${IS_MONITOR ? " monitor" : ""}`;
  clearEl(root);

  // Header bar (always 1-line collapsed toggle in inline mode)
  const header = el("div", "header");
  const toggleBtn = el("button", "header-toggle");
  toggleBtn.type = "button";

  const left = el("div", "header-left");
  appendHeaderTitle(left, run);
  toggleBtn.appendChild(left);
  toggleBtn.appendChild(createChevron(isExpanded, "primary"));

  toggleBtn.addEventListener("click", () => {
    state.cardOpen = !state.cardOpen;
    render();
  });
  header.appendChild(toggleBtn);

  if (IS_MONITOR && state.recentRuns.length > 1) {
    const sel = el("select", "run-select");
    for (const r of state.recentRuns) {
      const opt = el(
        "option",
        null,
        `${r.status === "running" ? "● " : ""}${r.taskPreview || r.runId}`
      );
      opt.value = r.runId;
      if (run && r.runId === run.runId) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener("change", () => {
      state.selectedRunId = sel.value || null;
      state.lastSeq = -1;
      pollOnce();
    });
    header.appendChild(sel);
  }

  root.appendChild(header);

  if (!isExpanded) {
    return;
  }

  const body = el("div", "body");
  if (!run) {
    const idle = el("div", "idle");
    idle.appendChild(
      el("div", null, IS_MONITOR ? "Waiting for DeepSeek MCP Agent run…" : "Starting DeepSeek MCP Agent…")
    );
    body.appendChild(idle);
    root.appendChild(body);
    return;
  }

  // Chronological Antigravity-style feed with smooth top fade on scroll
  const feed = attachAutoHideScrollbar(el("div", "ag-feed"));
  const syncTopFade = () => {
    feed.classList.toggle("has-top-fade", feed.scrollTop > 2);
  };
  feed.addEventListener("scroll", syncTopFade, { passive: true });
  const steps = Array.isArray(run.steps) ? run.steps : [];

  for (const s of steps) {
    const isThinkingNow = run.status === "running" && run.currentStep === s.step && run.phase === "thinking";
    const hasThinking =
      (typeof s.thinkingSummary === "string" && s.thinkingSummary.trim().length > 0) ||
      (typeof s.thinking === "string" && s.thinking.trim().length > 0) ||
      isThinkingNow;
    if (hasThinking) {
      const tKey = `t:${s.step}`;
      const isOpen = state.expandedThoughts.has(tKey);
      const tBtn = el("button", "ag-row expandable-row ag-thought");
      tBtn.type = "button";
      const label = isThinkingNow
        ? "Thinking"
        : `Thought ${formatSeconds(s.thinkingDurationMs || (s.endedAt && s.startedAt ? s.endedAt - s.startedAt : 0))}`;
      tBtn.appendChild(el("span", "ag-thought-label", label));
      tBtn.appendChild(createChevron(isOpen, "sub"));
      tBtn.addEventListener("click", () => {
        if (state.expandedThoughts.has(tKey)) {
          state.expandedThoughts.delete(tKey);
        } else {
          state.expandedThoughts.add(tKey);
        }
        render();
      });
      feed.appendChild(tBtn);

      if (isOpen) {
        const thoughtText = isThinkingNow
          ? s.thinkingSummary || run.liveReasoning || s.thinking
          : s.thinkingSummary || s.thinking;
        if (thoughtText && thoughtText.trim()) {
          feed.appendChild(attachAutoHideScrollbar(el("div", "ag-thought-body", thoughtText)));
        }
      }
    }

    if (Array.isArray(s.toolCalls)) {
      for (const tc of s.toolCalls) {
        feed.appendChild(renderToolRow(run, s.step, tc));
      }
    }

    if (s.handoff) {
      const h = s.handoff;
      const hKey = `handoff:${s.step}:${h.num || h.segment}`;
      const isOpen = state.expandedTools.has(hKey);
      const hasBrief = Boolean(h.brief && h.brief.trim());
      const hWrap = el("div", "ag-row-wrap");
      const hBtn = el(
        hasBrief ? "button" : "div",
        `ag-row ${hasBrief ? "expandable-row" : "static-row"}`
      );
      if (hasBrief) hBtn.type = "button";
      const fromK = Math.round((h.fromTokens || 0) / 1000);
      hBtn.appendChild(el("span", "ag-verb", "Context handoff"));
      hBtn.appendChild(el("span", "ag-file", `${fromK}K → Segment #${h.segment || 2}`));
      if (typeof h.durationMs === "number" && h.durationMs > 0) {
        hBtn.appendChild(el("span", "ag-muted", formatSeconds(h.durationMs)));
      }
      if (hasBrief) {
        hBtn.appendChild(createChevron(isOpen, "sub"));
        hBtn.addEventListener("click", () => {
          if (state.expandedTools.has(hKey)) {
            state.expandedTools.delete(hKey);
          } else {
            state.expandedTools.add(hKey);
          }
          render();
        });
      }
      hWrap.appendChild(hBtn);
      if (hasBrief && isOpen) {
        hWrap.appendChild(attachAutoHideScrollbar(el("pre", "ag-output", h.brief)));
      }
      feed.appendChild(hWrap);
    }
  }

  if (Array.isArray(run.reviewers) && run.reviewers.length > 0) {
    for (const rev of run.reviewers) {
      const rKey = `rev:${rev.id}`;
      const isOpen = state.expandedTools.has(rKey);
      const hasBody = Boolean((rev.report && rev.report.trim()) || rev.error);
      const row = el("div", "ag-tool");
      const btn = el("button", `ag-row${hasBody ? " expandable-row" : ""}`);
      btn.type = "button";

      const isRevRunning = rev.status === "running";
      const isRevErr = rev.status === "error" || rev.verdict === "error";
      const isRevIncomplete = rev.status === "incomplete" || rev.verdict === "incomplete";
      const hasIssues = rev.verdict === "issues_found";
      btn.appendChild(el("span", isRevErr ? "ag-verb ag-err" : "ag-verb", `Reviewer #${rev.num}`));
      btn.appendChild(el("span", "ag-file", rev.label || "diff audit"));

      const revEffLabel = rev.effort || "max";
      const statusText = isRevRunning
        ? `(${revEffLabel}) · Reviewing...`
        : isRevErr
          ? `(${revEffLabel}) · Error`
          : isRevIncomplete
            ? `(${revEffLabel}) · Incomplete`
            : hasIssues
              ? `(${revEffLabel}) · ${rev.issuesCount || 1} issue${(rev.issuesCount || 1) === 1 ? "" : "s"}`
              : `(${revEffLabel}) · Clean`;
      const statusCls = hasIssues
        ? "ag-del"
        : isRevRunning
          ? "ag-muted"
          : isRevIncomplete
            ? "ag-warn"
            : isRevErr
              ? "ag-err"
              : "ag-add";
      btn.appendChild(el("span", statusCls, statusText));

      if (!isRevRunning && typeof rev.durationMs === "number" && rev.durationMs > 0) {
        btn.appendChild(el("span", "ag-muted", formatSeconds(rev.durationMs)));
      }
      if (hasBody) {
        btn.appendChild(createChevron(isOpen, "sub"));
        btn.addEventListener("click", () => {
          if (state.expandedTools.has(rKey)) {
            state.expandedTools.delete(rKey);
          } else {
            state.expandedTools.add(rKey);
          }
          render();
        });
      }
      row.appendChild(btn);
      if (hasBody && isOpen) {
        const text = rev.report && rev.report.trim() ? rev.report : rev.error || "";
        row.appendChild(attachAutoHideScrollbar(el("pre", "ag-output", text)));
      }
      feed.appendChild(row);
    }
  }

  if (feed.childNodes.length === 0 && !run.error) {
    feed.appendChild(el("div", "ag-empty", run.status === "running" ? "Thinking…" : "No tool actions recorded."));
  }

  // Full run & usage stats footer inside expanded steps, right below the last step
  const durMs =
    run.status === "running" && run.startedAt
      ? Date.now() - run.startedAt
      : run.durationMs || 0;
  const stepsCount = Array.isArray(run.steps) ? run.steps.length : run.currentStep || 0;
  const toolCount = countAllTools(run);
  const changedCount = countChangedFiles(run);
  const u = run.usage || {};
  const execEff = run.reasoningEffort || "high";
  const revEff = run.reviewerEffort || (run.reviewTier === "spot" ? execEff : "max");
  const tierLabel =
    run.reviewTier === "curve"
      ? `curve (${execEff}→${revEff})`
      : run.reviewTier === "spot"
        ? `spot (${execEff}→${revEff})`
        : execEff;
  const statsParts = [
    shortModel(run.model) + (run.fallbackUsed ? " (fb)" : ""),
    tierLabel,
    `${run.status === "running" ? "working for" : "worked for"} ${formatDuration(durMs)}`,
    `${stepsCount} step${stepsCount === 1 ? "" : "s"}`,
    `${toolCount} action${toolCount === 1 ? "" : "s"}`,
  ];
  const handoffsCount = Array.isArray(run.handoffs) ? run.handoffs.length : 0;
  if (handoffsCount > 0) {
    statsParts.push(`${handoffsCount} handoff${handoffsCount === 1 ? "" : "s"}`);
  }
  if (changedCount > 0) {
    statsParts.push(`${changedCount} file${changedCount === 1 ? "" : "s"}`);
  }
  if (u.promptTokens > 0 || u.completionTokens > 0) {
    statsParts.push(`${formatTokens(u.promptTokens)}/${formatTokens(u.completionTokens)}`);
    statsParts.push(`${u.cacheHitPct ?? 0}% cache`);
  }
  const displayCost = computeDisplayCost(run);
  if (displayCost > 0) {
    statsParts.push(`$${displayCost.toFixed(4)}`);
  }
  feed.appendChild(el("div", "stats-line", statsParts.join(" · ")));

  body.appendChild(feed);

  if (run.error) {
    body.appendChild(el("div", "error-box", run.error));
  }

  // Monitor-only extras (kept out of inline chat mode)
  if (IS_MONITOR) {
    if (run.gitDiffStat && run.gitDiffStat.trim().length > 0) {
      const sec = el("div", "sub-section");
      const btn = el("button", "sub-header");
      btn.type = "button";
      btn.appendChild(el("span", null, "git diff --stat"));
      btn.appendChild(createChevron(state.diffOpen, "sub"));
      btn.addEventListener("click", () => {
        state.diffOpen = !state.diffOpen;
        render();
      });
      sec.appendChild(btn);
      if (state.diffOpen) {
        sec.appendChild(el("pre", "diff-stat", run.gitDiffStat));
      }
      body.appendChild(sec);
    }

    const responseText =
      run.status === "running" ? run.liveContent : run.finalText || run.liveContent;
    if (responseText && responseText.trim().length > 0) {
      const sec = el("div", "sub-section");
      const btn = el("button", "sub-header");
      btn.type = "button";
      btn.appendChild(el("span", null, "Final Response"));
      btn.appendChild(createChevron(state.responseOpen, "sub"));
      btn.addEventListener("click", () => {
        state.responseOpen = !state.responseOpen;
        render();
      });
      sec.appendChild(btn);
      if (state.responseOpen) {
        const box = el("div", "response-box");
        renderSafeMarkdown(box, responseText);
        sec.appendChild(box);
      }
      body.appendChild(sec);
    }
  }

  root.appendChild(body);
  if (prevFeedScrollTop > 0) {
    feed.scrollTop = prevFeedScrollTop;
  }
  syncTopFade();
}

function stopTimers() {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  if (state.tickTimer) {
    clearInterval(state.tickTimer);
    state.tickTimer = null;
  }
}

function ensureTickTimer() {
  if (!state.frozen && state.run && state.run.status === "running") {
    if (!state.tickTimer) {
      state.tickTimer = setInterval(() => {
        const pill = document.getElementById("live-duration-pill");
        if (pill && state.run && state.run.status === "running" && state.run.startedAt) {
          pill.textContent = formatDuration(Date.now() - state.run.startedAt);
        }
      }, 250);
    }
  } else if (state.tickTimer) {
    clearInterval(state.tickTimer);
    state.tickTimer = null;
  }
}

function scheduleNextPoll(delayMs) {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  if (state.cancelled) return;
  if (!IS_MONITOR && state.frozen) return;
  state.pollTimer = setTimeout(() => {
    pollOnce();
  }, delayMs);
}

async function pollOnce() {
  if (state.polling || state.cancelled) return;
  if (!IS_MONITOR && state.frozen) return;
  state.polling = true;
  try {
    let args;
    if (IS_MONITOR) {
      args = { ...state.query, strict: false };
      if (state.selectedRunId) args.run_id = state.selectedRunId;
      if (state.lastSeq >= 0) args.after_seq = state.lastSeq;
    } else if (state.lockedRunId) {
      args = { run_id: state.lockedRunId, strict: true };
      if (state.lastSeq >= 0) args.after_seq = state.lastSeq;
    } else {
      args = { ...state.query, strict: true };
    }

    const res = await app.callServerTool({
      name: "get_live_run_state",
      arguments: args,
    });

    if (!IS_MONITOR && (state.frozen || state.cancelled)) {
      return;
    }

    const sc = res?.structuredContent;
    if (sc) {
      if (IS_MONITOR && Array.isArray(sc.recentRuns)) {
        state.recentRuns = sc.recentRuns;
      }
      if (!sc.unchanged && sc.run) {
        if (!IS_MONITOR) {
          if (!state.lockedRunId) {
            state.lockedRunId = sc.run.runId;
          }
          if (sc.run.runId !== state.lockedRunId) {
            return;
          }
        }
        state.run = sc.run;
        state.lastSeq = sc.run.seq;
        if (!IS_MONITOR && sc.run.status !== "running") {
          state.frozen = true;
          stopTimers();
        }
        render();
      }
    }
  } catch {
    // Keep polling quietly on transient errors
  } finally {
    state.polling = false;
    ensureTickTimer();
    if (IS_MONITOR) {
      if (state.run && state.run.status === "running") {
        scheduleNextPoll(450);
      } else {
        scheduleNextPoll(1500);
      }
    } else if (!state.frozen && !state.cancelled) {
      scheduleNextPoll(450);
    }
  }
}

// Register ALL handlers BEFORE app.connect()
app.ontoolinput = ({ arguments: args }) => {
  const a = args && typeof args === "object" ? args : {};
  if (IS_MONITOR) {
    if (typeof a.run_id === "string" && a.run_id.trim()) {
      state.selectedRunId = a.run_id.trim();
      state.query = { run_id: state.selectedRunId };
    } else {
      state.query = {};
    }
    state.lastSeq = -1;
    render();
    pollOnce();
    return;
  }

  // Inline strict sandboxed mode
  if (state.frozen) return;
  const task = typeof a.task === "string" ? a.task.trim() : "";
  state.query = {
    strict: true,
    workspace_dir: typeof a.workspace_dir === "string" ? a.workspace_dir.trim() : "",
    session_id: typeof a.session_id === "string" ? a.session_id.trim() : "",
    task_prefix: task.slice(0, 80),
    task_hash: hashTask(task),
  };
  state.lastSeq = -1;
  render();
  // Delay first poll briefly so historical completed calls receive ontoolresult first and emit 0 polls
  scheduleNextPoll(150);
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  if (IS_MONITOR) {
    if (sc && Array.isArray(sc.recentRuns)) {
      state.recentRuns = sc.recentRuns;
    }
    if (sc && sc.run) {
      state.run = sc.run;
      state.lastSeq = sc.run.seq;
      render();
      ensureTickTimer();
      scheduleNextPoll(sc.run.status === "running" ? 450 : 1500);
    }
    return;
  }

  // Hard-stop inline card forever on tool result
  state.frozen = true;
  stopTimers();
  if (sc && sc.run) {
    state.run = sc.run;
    state.lockedRunId = sc.run.runId;
    state.lastSeq = sc.run.seq;
  }
  render();
};

app.ontoolcancelled = () => {
  state.cancelled = true;
  state.frozen = true;
  stopTimers();
  render();
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  const connectPromise = app.connect().catch(() => null);
  render();
  await connectPromise;
  try {
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  } catch {
    // Graceful degradation outside host
  }
  if (IS_MONITOR) {
    pollOnce();
  }
}

boot();
