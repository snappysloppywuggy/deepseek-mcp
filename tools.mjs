import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  ".cache",
]);

const READ_ONLY_TOOLS = new Set(["list_dir", "find_files", "grep_search", "read_file", "read_image"]);
const EDIT_TOOLS = new Set([...READ_ONLY_TOOLS, "edit_file", "write_file", "delete_file"]);
const FULL_TOOLS = new Set([...EDIT_TOOLS, "run_command"]);

const IMAGE_MIME_BY_EXT = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
]);

const VALID_IMAGE_DETAILS = new Set(["auto", "low", "high"]);

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES_PER_CALL = 8;

const MAX_LIST_DEPTH = 5;
const MAX_LIST_ENTRIES = 300;
const MAX_FIND_RESULTS = 200;
const MAX_GREP_MATCHES = 100;
const MAX_GREP_FILE_BYTES = 1024 * 1024;
const MAX_READ_LINES = 400;
const MAX_READ_CHARS = 40000;
const MAX_CMD_OUTPUT_CHARS = 16000;
const MIN_CMD_TIMEOUT_MS = 1000;
const MAX_CMD_TIMEOUT_MS = 300000;

const DESTRUCTIVE_CMD_PATTERNS = [
  /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\s+(\/|~|\*|[a-zA-Z]:\\)/i,
  /\b(?:remove-item|ri|del|rmdir|rd)\b(?=[^\n;]*(?:-recurse\b|\/s\b))[^\n;]*(?:\s+["']?(?:\/|~|[a-zA-Z]:\\?|\$env:userprofile|\$home)["']?(?:\s|$|;))/i,
  /\bformat\s+[a-zA-Z]:/i,
  /\bshutdown\b/i,
  /\breg\s+delete\b/i,
  /\bdiskpart\b/i,
  /\bbcdedit\b/i,
];

function normalizeForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isInsideRoot(workspaceRoot, candidatePath) {
  const rootCmp = normalizeForCompare(workspaceRoot);
  const targetCmp = normalizeForCompare(candidatePath);
  const rel = path.relative(rootCmp, targetCmp);
  if (rel === "") {
    return true;
  }
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function isBlockedSecretPath(candidatePath) {
  const norm = String(candidatePath || "").replace(/\\/g, "/").toLowerCase();
  return norm.includes("/.gemini/config/") || norm.endsWith("/.gemini/config");
}

function isSafeWalkEntry(workspaceRoot, fullPath, dirent) {
  if (isBlockedSecretPath(fullPath)) {
    return false;
  }
  if (!isInsideRoot(workspaceRoot, fullPath)) {
    return false;
  }
  if (dirent && typeof dirent.isSymbolicLink === "function" && dirent.isSymbolicLink()) {
    try {
      const real = fs.realpathSync(fullPath);
      if (!isInsideRoot(workspaceRoot, real) || isBlockedSecretPath(real)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export function canonicalizeWorkspaceRoot(workspaceDir) {
  if (typeof workspaceDir !== "string" || workspaceDir.trim().length === 0) {
    throw new Error("Parameter 'workspace_dir' is required and must be a non-empty string.");
  }
  const resolved = path.resolve(workspaceDir.trim());
  let realRoot;
  try {
    realRoot = fs.realpathSync(resolved);
  } catch (err) {
    throw new Error(`Workspace directory does not exist or cannot be accessed: ${resolved} (${err.message})`);
  }
  const stat = fs.statSync(realRoot);
  if (!stat.isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${realRoot}`);
  }
  return realRoot;
}

export function resolveSafePath(workspaceRoot, inputPath = ".", { mustExist = true } = {}) {
  if (typeof inputPath !== "string") {
    throw new Error("Path must be a string.");
  }
  const raw = inputPath.trim() || ".";
  const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspaceRoot, raw);

  if (!isInsideRoot(workspaceRoot, resolved)) {
    throw new Error(`Access denied: path '${inputPath}' is outside workspace root '${workspaceRoot}'.`);
  }
  if (isBlockedSecretPath(resolved)) {
    throw new Error(`Access denied: '${inputPath}' is a protected Antigravity configuration file.`);
  }

  if (fs.existsSync(resolved)) {
    const realTarget = fs.realpathSync(resolved);
    if (!isInsideRoot(workspaceRoot, realTarget)) {
      throw new Error(`Access denied: symlink/junction target for '${inputPath}' escapes workspace root.`);
    }
    if (isBlockedSecretPath(realTarget)) {
      throw new Error(`Access denied: '${inputPath}' resolves to a protected Antigravity configuration file.`);
    }
    return realTarget;
  }

  if (mustExist) {
    throw new Error(`Path does not exist: '${inputPath}'.`);
  }

  // Walk up to nearest existing ancestor directory to block symlink/junction escapes on write
  let ancestor = path.dirname(resolved);
  while (true) {
    if (fs.existsSync(ancestor)) {
      const realAncestor = fs.realpathSync(ancestor);
      if (!isInsideRoot(workspaceRoot, realAncestor)) {
        throw new Error(`Access denied: parent directory for '${inputPath}' resolves outside workspace root.`);
      }
      if (isBlockedSecretPath(realAncestor)) {
        throw new Error(`Access denied: parent directory for '${inputPath}' is protected.`);
      }
      break;
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) {
      break;
    }
    ancestor = parent;
  }

  return resolved;
}

const MAX_DIFF_HUNKS = 6;
const MAX_DIFF_LINES = 60;
const MAX_DIFF_LINE_CHARS = 240;

function trimDiffLine(line) {
  const safe = redactCommandSecrets(String(line ?? ""));
  return safe.length > MAX_DIFF_LINE_CHARS ? `${safe.slice(0, MAX_DIFF_LINE_CHARS)}…` : safe;
}

function buildEditDiffHunks(workText, allSpans) {
  if (!Array.isArray(allSpans) || allSpans.length === 0) return [];
  const origLines = workText.split("\n");
  const sortedAsc = [...allSpans].sort((a, b) => a.start - b.start);
  const hunks = [];
  let lineShift = 0;
  let totalLines = 0;

  for (const sp of sortedAsc) {
    if (hunks.length >= MAX_DIFF_HUNKS || totalLines >= MAX_DIFF_LINES) break;
    const before = workText.slice(0, sp.start);
    const spanStartLine = before.length === 0 ? 1 : before.split("\n").length;
    const oldSlice = workText.slice(sp.start, sp.end);
    const oldLines = oldSlice === "" ? [] : oldSlice.split("\n");
    const newLines = sp.replacement === "" ? [] : sp.replacement.split("\n");

    let prefix = 0;
    while (
      prefix < oldLines.length &&
      prefix < newLines.length &&
      oldLines[prefix] === newLines[prefix]
    ) {
      prefix += 1;
    }
    let oldEnd = oldLines.length - 1;
    let newEnd = newLines.length - 1;
    while (oldEnd >= prefix && newEnd >= prefix && oldLines[oldEnd] === newLines[newEnd]) {
      oldEnd -= 1;
      newEnd -= 1;
    }

    const changeOldStart = spanStartLine + prefix;
    const changeNewStart = changeOldStart + lineShift;
    const lines = [];

    // Up to 2 context lines before
    const ctxBeforeStart = Math.max(1, changeOldStart - 2);
    for (let ln = ctxBeforeStart; ln < changeOldStart && totalLines < MAX_DIFF_LINES; ln += 1) {
      lines.push({
        type: "ctx",
        oldLine: ln,
        newLine: ln + lineShift,
        text: trimDiffLine(origLines[ln - 1] ?? ""),
      });
      totalLines += 1;
    }

    // Removed lines
    for (let i = prefix; i <= oldEnd && totalLines < MAX_DIFF_LINES; i += 1) {
      lines.push({
        type: "del",
        oldLine: spanStartLine + i,
        newLine: null,
        text: trimDiffLine(oldLines[i]),
      });
      totalLines += 1;
    }

    // Added lines
    for (let i = prefix; i <= newEnd && totalLines < MAX_DIFF_LINES; i += 1) {
      lines.push({
        type: "add",
        oldLine: null,
        newLine: spanStartLine + lineShift + i,
        text: trimDiffLine(newLines[i]),
      });
      totalLines += 1;
    }

    // Up to 2 context lines after
    const ctxAfterStartOld = spanStartLine + oldEnd + 1;
    const ctxAfterStartNew = spanStartLine + lineShift + newEnd + 1;
    const ctxAfterEnd = Math.min(origLines.length, ctxAfterStartOld + 1);
    for (let ln = ctxAfterStartOld; ln <= ctxAfterEnd && totalLines < MAX_DIFF_LINES; ln += 1) {
      lines.push({
        type: "ctx",
        oldLine: ln,
        newLine: ctxAfterStartNew + (ln - ctxAfterStartOld),
        text: trimDiffLine(origLines[ln - 1] ?? ""),
      });
      totalLines += 1;
    }

    if (lines.length > 0) {
      hunks.push({ oldStart: ctxBeforeStart, newStart: ctxBeforeStart + lineShift, lines });
    }
    lineShift += newLines.length - oldLines.length;
  }

  return hunks;
}

function buildWriteDiffHunks(origText, newText, existed) {
  const normNew = typeof newText === "string" ? newText.replace(/\r\n/g, "\n") : "";
  const newLines = normNew === "" ? [] : normNew.split("\n");
  if (!existed) {
    const cap = Math.min(newLines.length, 50);
    const lines = [];
    for (let i = 0; i < cap; i += 1) {
      lines.push({ type: "add", oldLine: null, newLine: i + 1, text: trimDiffLine(newLines[i]) });
    }
    if (newLines.length > cap) {
      lines.push({ type: "note", oldLine: null, newLine: null, text: `… +${newLines.length - cap} more lines` });
    }
    return lines.length > 0 ? [{ oldStart: 0, newStart: 1, lines }] : [];
  }

  const normOld = typeof origText === "string" ? origText.replace(/\r\n/g, "\n") : "";
  const oldLines = normOld === "" ? [] : normOld.split("\n");
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= prefix && newEnd >= prefix && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const lines = [];
  let total = 0;
  const ctxBefore = Math.max(0, prefix - 2);
  for (let i = ctxBefore; i < prefix && total < MAX_DIFF_LINES; i += 1) {
    lines.push({ type: "ctx", oldLine: i + 1, newLine: i + 1, text: trimDiffLine(oldLines[i]) });
    total += 1;
  }
  for (let i = prefix; i <= oldEnd && total < MAX_DIFF_LINES; i += 1) {
    lines.push({ type: "del", oldLine: i + 1, newLine: null, text: trimDiffLine(oldLines[i]) });
    total += 1;
  }
  for (let i = prefix; i <= newEnd && total < MAX_DIFF_LINES; i += 1) {
    lines.push({ type: "add", oldLine: null, newLine: i + 1, text: trimDiffLine(newLines[i]) });
    total += 1;
  }
  const ctxAfterEnd = Math.min(oldLines.length - 1, oldEnd + 2);
  for (let i = oldEnd + 1; i <= ctxAfterEnd && total < MAX_DIFF_LINES; i += 1) {
    const offset = i - (oldEnd + 1);
    lines.push({
      type: "ctx",
      oldLine: i + 1,
      newLine: newEnd + 2 + offset,
      text: trimDiffLine(oldLines[i]),
    });
    total += 1;
  }
  return lines.length > 0 ? [{ oldStart: ctxBefore + 1, newStart: ctxBefore + 1, lines }] : [];
}

function computeLineDelta(oldText, newText) {
  const normOld = typeof oldText === "string" ? oldText.replace(/\r\n/g, "\n") : "";
  const normNew = typeof newText === "string" ? newText.replace(/\r\n/g, "\n") : "";
  const oldLines = normOld === "" ? [] : normOld.split("\n");
  const newLines = normNew === "" ? [] : normNew.split("\n");
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= prefix && newEnd >= prefix && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  return {
    added: Math.max(0, newEnd - prefix + 1),
    removed: Math.max(0, oldEnd - prefix + 1),
  };
}

function toRelPosix(workspaceRoot, absPath) {
  const rel = path.relative(workspaceRoot, absPath);
  return rel ? rel.replace(/\\/g, "/") : ".";
}

function globToRegex(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const pattern = escaped.replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${pattern}$`, "i");
}

function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

function truncateMiddle(text, maxChars) {
  if (text.length <= maxChars) {
    return text;
  }
  const headChars = Math.floor(maxChars * 0.6);
  const tailChars = Math.floor(maxChars * 0.35);
  const omitted = text.length - headChars - tailChars;
  return `${text.slice(0, headChars)}\n... [truncated ${omitted} chars] ...\n${text.slice(text.length - tailChars)}`;
}

export function resolveImageInput(entry, { workspaceRoot = null, allowOutsideWorkspace = false } = {}) {
  if (typeof entry !== "string" || entry.trim().length === 0) {
    throw new Error("Image entry must be a non-empty string (file path, https URL, or data URI).");
  }
  const raw = entry.trim();
  if (/^(data:image\/|https?:\/\/)/i.test(raw)) {
    return {
      label: raw.length > 60 ? `${raw.slice(0, 60)}...` : raw,
      url: raw,
    };
  }

  let filePath;
  if (workspaceRoot && !allowOutsideWorkspace) {
    filePath = resolveSafePath(workspaceRoot, raw, { mustExist: true });
  } else {
    const resolved =
      workspaceRoot && !path.isAbsolute(raw)
        ? path.resolve(workspaceRoot, raw)
        : path.resolve(raw);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Image file does not exist: '${raw}'.`);
    }
    const realTarget = fs.realpathSync(resolved);
    if (isBlockedSecretPath(realTarget)) {
      throw new Error(`Access denied: '${raw}' is a protected Antigravity configuration file.`);
    }
    if (workspaceRoot && !allowOutsideWorkspace && !isInsideRoot(workspaceRoot, realTarget)) {
      throw new Error(`Access denied: image path '${raw}' is outside workspace root.`);
    }
    filePath = realTarget;
  }

  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`Image path is not a file: '${raw}'.`);
  }
  const ext = path.extname(filePath).toLowerCase();
  const mime = IMAGE_MIME_BY_EXT.get(ext);
  if (!mime) {
    throw new Error(
      `Unsupported image extension '${ext || "(none)"}' for '${raw}'. Supported: .png, .jpg, .jpeg, .webp, .gif.`
    );
  }
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error(
      `Image '${raw}' is too large (${stat.size} bytes). Max allowed is ${MAX_IMAGE_BYTES} bytes (10 MB).`
    );
  }
  const buf = fs.readFileSync(filePath);
  const dataUri = `data:${mime};base64,${buf.toString("base64")}`;
  const label =
    workspaceRoot && isInsideRoot(workspaceRoot, filePath)
      ? toRelPosix(workspaceRoot, filePath)
      : path.basename(filePath);
  return {
    label,
    url: dataUri,
    mime,
    bytes: stat.size,
  };
}

export function buildMultimodalUserContent(text, imageSpecs, options = {}) {
  const list = Array.isArray(imageSpecs)
    ? imageSpecs.filter((x) => typeof x === "string" && x.trim().length > 0)
    : [];
  if (list.length === 0) {
    return { content: text, labels: [] };
  }
  if (list.length > MAX_IMAGES_PER_CALL) {
    throw new Error(`Too many images (${list.length}). Max allowed per call is ${MAX_IMAGES_PER_CALL}.`);
  }
  const rawDetail =
    typeof options?.imageDetail === "string" ? options.imageDetail.trim().toLowerCase() : "";
  const detail = VALID_IMAGE_DETAILS.has(rawDetail) ? rawDetail : null;
  const resolved = list.map((item) => resolveImageInput(item, options));
  const content = [
    { type: "text", text },
    ...resolved.map((img) => ({
      type: "image_url",
      image_url: detail ? { url: img.url, detail } : { url: img.url },
    })),
  ];
  return {
    content,
    labels: resolved.map((img) => img.label),
  };
}

export function isReadOnlyTool(name) {
  return READ_ONLY_TOOLS.has(name);
}

export function getAllowedToolSet(mode) {
  if (mode === "read_only") {
    return READ_ONLY_TOOLS;
  }
  if (mode === "edit") {
    return EDIT_TOOLS;
  }
  return FULL_TOOLS;
}

const ALL_TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "list_dir",
      description:
        "List files and directories inside the workspace up to a given depth. Skips common heavy directories like .git and node_modules.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Directory path relative to workspace root (default: '.').",
          },
          max_depth: {
            type: "integer",
            description: "Maximum recursion depth between 1 and 5 (default: 2).",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "find_files",
      description:
        "Recursively find files inside the workspace matching a glob (*, ?) or case-insensitive substring.",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "Optional glob or substring to match against filename or relative path.",
          },
          path: {
            type: "string",
            description: "Starting directory relative to workspace root (default: '.').",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep_search",
      description:
        "Search UTF-8 text files inside the workspace for a literal string or regex. Returns matching relative paths, line numbers, and lines.",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "Text or regular expression to search for.",
          },
          path: {
            type: "string",
            description: "File or directory path relative to workspace root (default: '.').",
          },
          is_regex: {
            type: "boolean",
            description: "Treat pattern as a JavaScript regular expression (default: false).",
          },
          case_sensitive: {
            type: "boolean",
            description: "Case-sensitive search (default: false).",
          },
          file_glob: {
            type: "string",
            description: "Optional filename glob filter, e.g. '*.js' or '*.ts'.",
          },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a text file inside the workspace with 1-based line numbers. Returns up to 400 lines or 40,000 characters per call.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "File path relative to workspace root (or absolute inside workspace).",
          },
          start_line: {
            type: "integer",
            description: "1-based start line (default: 1).",
          },
          end_line: {
            type: "integer",
            description: "1-based inclusive end line (optional).",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_image",
      description:
        "Load an image file inside the workspace (.png, .jpg, .jpeg, .webp, .gif; max 10 MB) for visual inspection in the next reasoning step.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Image file path relative to workspace root (or absolute inside workspace).",
          },
          detail: {
            type: "string",
            enum: ["auto", "low", "high"],
            description: "Optional visual detail level ('low' saves tokens at ~512x512; default: 'auto').",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Make an exact text replacement (or atomic multi-edit via 'edits') in an existing file inside the workspace. All edits are validated before writing (all-or-nothing) and preserve CRLF line endings on Windows.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "File path relative to workspace root.",
          },
          target: {
            type: "string",
            description: "Single edit: exact existing text to replace.",
          },
          replacement: {
            type: "string",
            description: "Single edit: replacement text.",
          },
          replace_all: {
            type: "boolean",
            description: "Single edit: replace all occurrences instead of requiring a unique match (default: false).",
          },
          edits: {
            type: "array",
            description: "Atomic multi-edit: list of { target, replacement, replace_all? } applied all-or-nothing (must not overlap).",
            items: {
              type: "object",
              properties: {
                target: { type: "string" },
                replacement: { type: "string" },
                replace_all: { type: "boolean" },
              },
              required: ["target", "replacement"],
            },
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description:
        "Create a new file (or overwrite an existing file when overwrite=true) inside the workspace. Creates parent directories automatically.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "File path relative to workspace root.",
          },
          content: {
            type: "string",
            description: "Full file content to write.",
          },
          overwrite: {
            type: "boolean",
            description: "Allow overwriting an existing file (default: false).",
          },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_file",
      description: "Delete a single file inside the workspace. Refuses directories.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "File path relative to workspace root.",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description:
        "Execute a shell command inside the workspace (Windows PowerShell 5.1 on Windows, /bin/sh on POSIX). Use ';' instead of '&&' in PowerShell 5.1.",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "Shell command to execute.",
          },
          cwd: {
            type: "string",
            description: "Working directory relative to workspace root (default: '.').",
          },
          timeout_ms: {
            type: "integer",
            description: "Timeout in milliseconds between 1000 and 300000 (default: 60000). Pass 240000-300000 directly for slow full test suites instead of detaching with Start-Sleep.",
          },
        },
        required: ["command"],
      },
    },
  },
];

export function getToolDefinitions(mode = "full") {
  const allowed = getAllowedToolSet(mode);
  return ALL_TOOL_DEFINITIONS.filter((t) => allowed.has(t.function.name));
}

function toolListDir(args, ctx) {
  const targetDir = resolveSafePath(ctx.workspaceRoot, args?.path ?? ".", { mustExist: true });
  const stat = fs.statSync(targetDir);
  if (!stat.isDirectory()) {
    return { ok: false, output: `Not a directory: '${args?.path ?? "."}'.` };
  }
  const rawDepth = Number.isInteger(args?.max_depth) ? args.max_depth : 2;
  const maxDepth = Math.max(1, Math.min(MAX_LIST_DEPTH, rawDepth));
  const entries = [];
  let truncated = false;

  function walk(dir, depth) {
    if (entries.length >= MAX_LIST_ENTRIES) {
      truncated = true;
      return;
    }
    let items;
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      entries.push(`${"  ".repeat(depth)}[error reading ${toRelPosix(ctx.workspaceRoot, dir)}: ${err.message}]`);
      return;
    }
    items.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) {
        return a.isDirectory() ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });
    for (const item of items) {
      if (entries.length >= MAX_LIST_ENTRIES) {
        truncated = true;
        return;
      }
      if (item.isDirectory() && IGNORED_DIRS.has(item.name)) {
        continue;
      }
      const full = path.join(dir, item.name);
      if (!isSafeWalkEntry(ctx.workspaceRoot, full, item)) {
        continue;
      }
      const indent = "  ".repeat(depth);
      if (item.isDirectory()) {
        entries.push(`${indent}${item.name}/`);
        if (depth + 1 < maxDepth) {
          walk(full, depth + 1);
        }
      } else {
        let sizeSuffix = "";
        try {
          const s = fs.statSync(full);
          sizeSuffix = ` (${s.size} B)`;
        } catch {
          // ignore stat errors
        }
        entries.push(`${indent}${item.name}${sizeSuffix}`);
      }
    }
  }

  walk(targetDir, 0);
  const relDir = toRelPosix(ctx.workspaceRoot, targetDir);
  const header = `[dir: ${relDir} | max_depth: ${maxDepth} | entries: ${entries.length}${truncated ? " (truncated)" : ""}]`;
  return {
    ok: true,
    output: entries.length ? `${header}\n${entries.join("\n")}` : `${header}\n(empty)`,
    meta: { kind: "listed", path: relDir, entries: entries.length },
  };
}

function toolFindFiles(args, ctx) {
  const startDir = resolveSafePath(ctx.workspaceRoot, args?.path ?? ".", { mustExist: true });
  const stat = fs.statSync(startDir);
  if (!stat.isDirectory()) {
    return { ok: false, output: `Not a directory: '${args?.path ?? "."}'.` };
  }
  const rawPattern = typeof args?.pattern === "string" ? args.pattern.trim() : "";
  const isGlob = rawPattern.includes("*") || rawPattern.includes("?");
  const globRe = rawPattern && isGlob ? globToRegex(rawPattern) : null;
  const subLower = rawPattern && !isGlob ? rawPattern.toLowerCase() : "";

  const matches = [];
  let truncated = false;

  function walk(dir) {
    if (matches.length >= MAX_FIND_RESULTS) {
      truncated = true;
      return;
    }
    let items;
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (matches.length >= MAX_FIND_RESULTS) {
        truncated = true;
        return;
      }
      const full = path.join(dir, item.name);
      if (!isSafeWalkEntry(ctx.workspaceRoot, full, item)) {
        continue;
      }
      if (item.isDirectory()) {
        if (!IGNORED_DIRS.has(item.name)) {
          walk(full);
        }
        continue;
      }
      const rel = toRelPosix(ctx.workspaceRoot, full);
      if (!rawPattern) {
        matches.push(rel);
      } else if (globRe) {
        if (globRe.test(item.name) || globRe.test(rel)) {
          matches.push(rel);
        }
      } else if (item.name.toLowerCase().includes(subLower) || rel.toLowerCase().includes(subLower)) {
        matches.push(rel);
      }
    }
  }

  walk(startDir);
  const relStart = toRelPosix(ctx.workspaceRoot, startDir);
  const findMeta = {
    kind: "found",
    pattern: (rawPattern || "*").slice(0, 48),
    path: relStart,
    matches: matches.length,
  };
  if (matches.length === 0) {
    return {
      ok: true,
      output: rawPattern ? `No files matched '${rawPattern}'.` : "No files found.",
      meta: findMeta,
    };
  }
  const footer = truncated ? `\n... [truncated at ${MAX_FIND_RESULTS} results]` : "";
  return { ok: true, output: `${matches.join("\n")}${footer}`, meta: findMeta };
}

function toolGrepSearch(args, ctx) {
  const pattern = args?.pattern;
  if (typeof pattern !== "string" || pattern.length === 0) {
    return { ok: false, output: "Parameter 'pattern' is required and must be a non-empty string." };
  }
  const targetPath = resolveSafePath(ctx.workspaceRoot, args?.path ?? ".", { mustExist: true });
  const isRegex = args?.is_regex === true;
  const caseSensitive = args?.case_sensitive === true;
  const fileGlob = typeof args?.file_glob === "string" ? args.file_glob.trim() : "";
  const globRe = fileGlob ? globToRegex(fileGlob) : null;

  let matcher;
  if (isRegex) {
    try {
      const re = new RegExp(pattern, caseSensitive ? "" : "i");
      matcher = (line) => re.test(line);
    } catch (err) {
      return { ok: false, output: `Invalid regex '${pattern}': ${err.message}` };
    }
  } else {
    const needle = caseSensitive ? pattern : pattern.toLowerCase();
    matcher = (line) => (caseSensitive ? line : line.toLowerCase()).includes(needle);
  }

  const hits = [];
  let truncated = false;

  function searchFile(filePath) {
    if (hits.length >= MAX_GREP_MATCHES) {
      truncated = true;
      return;
    }
    if (isBlockedSecretPath(filePath)) {
      return;
    }
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return;
    }
    if (!stat.isFile() || stat.size > MAX_GREP_FILE_BYTES) {
      return;
    }
    if (globRe) {
      const base = path.basename(filePath);
      const rel = toRelPosix(ctx.workspaceRoot, filePath);
      if (!globRe.test(base) && !globRe.test(rel)) {
        return;
      }
    }
    let buf;
    try {
      buf = fs.readFileSync(filePath);
    } catch {
      return;
    }
    if (isBinaryBuffer(buf)) {
      return;
    }
    const rel = toRelPosix(ctx.workspaceRoot, filePath);
    const lines = buf.toString("utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (matcher(lines[i])) {
        const snippet = lines[i].length > 300 ? `${lines[i].slice(0, 300)}...` : lines[i];
        hits.push(`${rel}:${i + 1}: ${snippet}`);
        if (hits.length >= MAX_GREP_MATCHES) {
          truncated = true;
          return;
        }
      }
    }
  }

  function walk(dir) {
    if (hits.length >= MAX_GREP_MATCHES) {
      truncated = true;
      return;
    }
    let items;
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (hits.length >= MAX_GREP_MATCHES) {
        truncated = true;
        return;
      }
      const full = path.join(dir, item.name);
      if (!isSafeWalkEntry(ctx.workspaceRoot, full, item)) {
        continue;
      }
      if (item.isDirectory()) {
        if (!IGNORED_DIRS.has(item.name)) {
          walk(full);
        }
      } else if (item.isFile()) {
        searchFile(full);
      }
    }
  }

  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    searchFile(targetPath);
  } else {
    walk(targetPath);
  }

  const relGrep = toRelPosix(ctx.workspaceRoot, targetPath);
  const grepMeta = {
    kind: "searched",
    pattern: pattern.slice(0, 48),
    path: relGrep,
    matches: hits.length,
  };
  if (hits.length === 0) {
    return { ok: true, output: `No matches found for '${pattern}'.`, meta: grepMeta };
  }
  const footer = truncated ? `\n... [truncated at ${MAX_GREP_MATCHES} matches]` : "";
  return { ok: true, output: `${hits.join("\n")}${footer}`, meta: grepMeta };
}

function toolReadFile(args, ctx) {
  const filePath = resolveSafePath(ctx.workspaceRoot, args?.path, { mustExist: true });
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    return { ok: false, output: `Not a file: '${args?.path}'.` };
  }
  const buf = fs.readFileSync(filePath);
  if (isBinaryBuffer(buf)) {
    return { ok: false, output: `Refusing to read binary file: '${toRelPosix(ctx.workspaceRoot, filePath)}' (${stat.size} B).` };
  }
  const text = buf.toString("utf8");
  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;
  const startLine = Number.isInteger(args?.start_line) && args.start_line >= 1 ? args.start_line : 1;
  const requestedEnd =
    Number.isInteger(args?.end_line) && args.end_line >= startLine
      ? Math.min(totalLines, args.end_line)
      : Math.min(totalLines, startLine + MAX_READ_LINES - 1);
  const clampedEnd = Math.min(requestedEnd, startLine + MAX_READ_LINES - 1);

  if (startLine > totalLines) {
    const relEof = toRelPosix(ctx.workspaceRoot, filePath);
    return {
      ok: true,
      output: `[file: ${relEof} | total lines: ${totalLines}] (start_line ${startLine} is past EOF)`,
      meta: {
        kind: "analyzed",
        file: path.basename(relEof),
        rel: relEof,
        startLine,
        endLine: startLine,
        totalLines,
      },
    };
  }

  const outLines = [];
  let chars = 0;
  let actualEnd = startLine - 1;
  let charTruncated = false;

  for (let i = startLine; i <= clampedEnd; i += 1) {
    const formatted = `L${i}: ${lines[i - 1]}`;
    if (chars + formatted.length + 1 > MAX_READ_CHARS && outLines.length > 0) {
      charTruncated = true;
      break;
    }
    outLines.push(formatted);
    chars += formatted.length + 1;
    actualEnd = i;
  }

  const rel = toRelPosix(ctx.workspaceRoot, filePath);
  const header = `[file: ${rel} | lines ${startLine}-${actualEnd} of ${totalLines}${charTruncated || actualEnd < totalLines ? " (more lines available)" : ""}]`;
  return {
    ok: true,
    output: `${header}\n${outLines.join("\n")}`,
    meta: {
      kind: "analyzed",
      file: path.basename(rel),
      rel,
      startLine,
      endLine: actualEnd,
      totalLines,
    },
  };
}

function toolReadImage(args, ctx) {
  const img = resolveImageInput(args?.path, {
    workspaceRoot: ctx.workspaceRoot,
    allowOutsideWorkspace: false,
  });
  const rawDetail = typeof args?.detail === "string" ? args.detail.trim().toLowerCase() : "";
  const detail = VALID_IMAGE_DETAILS.has(rawDetail) ? rawDetail : null;
  return {
    ok: true,
    output: `Loaded image '${img.label}' (${img.mime}, ${img.bytes} B${detail ? `, detail=${detail}` : ""}) for visual inspection.`,
    attachedImage: { label: img.label, url: img.url, detail },
    meta: { kind: "inspected", file: path.basename(img.label), rel: img.label },
  };
}

function findMatchSpans(haystack, needle) {
  const spans = [];
  let idx = 0;
  while (true) {
    const found = haystack.indexOf(needle, idx);
    if (found === -1) {
      break;
    }
    spans.push({ start: found, end: found + needle.length });
    idx = found + needle.length;
  }
  return spans;
}

function findNearestLineHint(workText, normTarget) {
  const targetLines = String(normTarget || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  let anchor = targetLines[0] || "";
  if (anchor.length < 4 && targetLines[1]) anchor = targetLines[1];
  if (anchor.length < 4) return "";
  const anchorLower = anchor.toLowerCase();
  const tokens = anchorLower.match(/[a-z0-9_$-]{3,}/g) || [];
  const fileLines = workText.split("\n");
  if (fileLines.length > 10000) return "";
  let bestIdx = -1;
  let bestScore = 0;
  for (let i = 0; i < fileLines.length; i += 1) {
    const trimmed = fileLines[i].trim();
    if (!trimmed) continue;
    let score = 0;
    if (trimmed === anchor) {
      score = 1.0;
    } else {
      const lower = trimmed.toLowerCase();
      if (anchorLower.length >= 8 && lower.length >= 8 && (lower.includes(anchorLower) || anchorLower.includes(lower))) {
        score = 0.85;
      } else if (tokens.length > 0) {
        let hits = 0;
        for (const tok of tokens) {
          if (lower.includes(tok)) hits += 1;
        }
        score = hits / tokens.length;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
      if (bestScore === 1.0) break;
    }
  }
  if (bestIdx < 0 || bestScore < 0.5) return "";
  const lo = Math.max(0, bestIdx - 1);
  const hi = Math.min(fileLines.length - 1, bestIdx + 2);
  const rawSnippet = [];
  for (let ln = lo; ln <= hi; ln += 1) {
    rawSnippet.push(`${ln + 1}: ${fileLines[ln]}`);
  }
  const redacted = redactCommandSecrets(rawSnippet.join("\n"));
  const capped = redacted.length > 280 ? `${redacted.slice(0, 277)}...` : redacted;
  return `\n  Closest match near line ${bestIdx + 1}:\n${capped}`;
}

function toolEditFile(args, ctx) {
  const editSpecs =
    Array.isArray(args?.edits) && args.edits.length > 0
      ? args.edits
      : [
          {
            target: args?.target,
            replacement: args?.replacement,
            replace_all: args?.replace_all,
          },
        ];

  const filePath = resolveSafePath(ctx.workspaceRoot, args?.path, { mustExist: true });
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    return { ok: false, output: `Not a file: '${args?.path}'.` };
  }

  const rel = toRelPosix(ctx.workspaceRoot, filePath);
  const original = fs.readFileSync(filePath, "utf8");
  const usesCRLF = original.includes("\r\n");
  const workText = usesCRLF ? original.replace(/\r\n/g, "\n") : original;

  const errors = [];
  const allSpans = [];

  for (let i = 0; i < editSpecs.length; i += 1) {
    const spec = editSpecs[i];
    const label = editSpecs.length > 1 ? `Edit #${i + 1}: ` : "";
    if (typeof spec?.target !== "string" || spec.target.length === 0) {
      errors.push(`${label}Parameter 'target' is required and must be a non-empty string.`);
      continue;
    }
    if (typeof spec?.replacement !== "string") {
      errors.push(`${label}Parameter 'replacement' is required and must be a string.`);
      continue;
    }
    const normTarget = spec.target.replace(/\r\n/g, "\n");
    const normReplacement = spec.replacement.replace(/\r\n/g, "\n");
    const replaceAll = spec.replace_all === true;

    const spans = findMatchSpans(workText, normTarget);
    if (spans.length === 0) {
      const hint = findNearestLineHint(workText, normTarget);
      errors.push(`${label}Target string not found in '${rel}'. Read the file first and copy exact text.${hint}`);
      continue;
    }
    if (spans.length > 1 && !replaceAll) {
      errors.push(
        `${label}Target matched ${spans.length} occurrences in '${rel}'. Provide more surrounding context or set replace_all=true.`
      );
      continue;
    }
    for (const sp of spans) {
      allSpans.push({
        start: sp.start,
        end: sp.end,
        replacement: normReplacement,
        editIdx: i + 1,
      });
    }
  }

  if (allSpans.length > 1) {
    const sortedAsc = [...allSpans].sort((a, b) => a.start - b.start || a.end - b.end);
    for (let i = 1; i < sortedAsc.length; i += 1) {
      if (sortedAsc[i].start < sortedAsc[i - 1].end) {
        errors.push(
          `Edits overlap between Edit #${sortedAsc[i - 1].editIdx} and Edit #${sortedAsc[i].editIdx}. Combine neighboring changes into one edit.`
        );
        break;
      }
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      output: `No edits applied to '${rel}':\n- ${errors.join("\n- ")}`,
    };
  }

  // Compute exact line deltas and compact diff hunks before mutating workText
  let added = 0;
  let removed = 0;
  for (const sp of allSpans) {
    const delta = computeLineDelta(workText.slice(sp.start, sp.end), sp.replacement);
    added += delta.added;
    removed += delta.removed;
  }
  const diffHunks = buildEditDiffHunks(workText, allSpans);

  // Apply replacements from end to start so offsets stay valid
  const sortedDesc = [...allSpans].sort((a, b) => b.start - a.start);
  let updatedNorm = workText;
  for (const sp of sortedDesc) {
    updatedNorm = updatedNorm.slice(0, sp.start) + sp.replacement + updatedNorm.slice(sp.end);
  }
  const updated = usesCRLF ? updatedNorm.replace(/\n/g, "\r\n") : updatedNorm;

  fs.writeFileSync(filePath, updated, "utf8");
  ctx.tracker.modified.add(rel);
  const totalRepl = allSpans.length;
  return {
    ok: true,
    output:
      editSpecs.length > 1
        ? `Edited '${rel}' (${editSpecs.length} edits, ${totalRepl} replacement${totalRepl === 1 ? "" : "s"}).`
        : `Edited '${rel}' (${totalRepl} replacement${totalRepl === 1 ? "" : "s"}).`,
    meta: {
      kind: "edited",
      file: path.basename(rel),
      rel,
      added,
      removed,
      diffHunks,
    },
  };
}

function toolWriteFile(args, ctx) {
  const content = args?.content;
  const overwrite = args?.overwrite === true;
  if (typeof content !== "string") {
    return { ok: false, output: "Parameter 'content' is required and must be a string." };
  }

  const filePath = resolveSafePath(ctx.workspaceRoot, args?.path, { mustExist: false });
  const existed = fs.existsSync(filePath);
  if (existed) {
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      return { ok: false, output: `Cannot overwrite directory: '${args?.path}'.` };
    }
    if (!overwrite) {
      return {
        ok: false,
        output: `File '${toRelPosix(ctx.workspaceRoot, filePath)}' already exists. Use edit_file for targeted changes or pass overwrite=true.`,
      };
    }
  }

  let origContent = "";
  if (existed) {
    try {
      origContent = fs.readFileSync(filePath, "utf8");
    } catch {
      origContent = "";
    }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  const rel = toRelPosix(ctx.workspaceRoot, filePath);
  if (existed) {
    const delta = computeLineDelta(origContent, content);
    const diffHunks = buildWriteDiffHunks(origContent, content, true);
    ctx.tracker.modified.add(rel);
    return {
      ok: true,
      output: `Overwrote '${rel}' (${content.length} chars).`,
      meta: {
        kind: "edited",
        file: path.basename(rel),
        rel,
        added: delta.added,
        removed: delta.removed,
        diffHunks,
      },
    };
  }
  const added = content.length === 0 ? 0 : content.replace(/\r\n/g, "\n").split("\n").length;
  const diffHunks = buildWriteDiffHunks("", content, false);
  ctx.tracker.created.add(rel);
  return {
    ok: true,
    output: `Created '${rel}' (${content.length} chars).`,
    meta: {
      kind: "created",
      file: path.basename(rel),
      rel,
      added,
      removed: 0,
      diffHunks,
    },
  };
}

function toolDeleteFile(args, ctx) {
  const filePath = resolveSafePath(ctx.workspaceRoot, args?.path, { mustExist: true });
  const stat = fs.statSync(filePath);
  if (stat.isDirectory()) {
    return { ok: false, output: `Refusing to delete directory: '${toRelPosix(ctx.workspaceRoot, filePath)}'.` };
  }
  fs.unlinkSync(filePath);
  const rel = toRelPosix(ctx.workspaceRoot, filePath);
  ctx.tracker.deleted.add(rel);
  return {
    ok: true,
    output: `Deleted '${rel}'.`,
    meta: { kind: "deleted", file: path.basename(rel), rel },
  };
}

function killProcessTree(child) {
  if (!child || !child.pid) {
    return;
  }
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    // ignore cleanup errors
  }
}

const MAX_PRELOAD_FILES = 30;
const MAX_PRELOAD_TOTAL_CHARS = 180000;

export function preloadContextFiles(workspaceRoot, contextFiles) {
  if (!Array.isArray(contextFiles) || contextFiles.length === 0) {
    return { text: "", loadedCount: 0, skippedCount: 0, labels: [] };
  }

  const slice = contextFiles.slice(0, MAX_PRELOAD_FILES);
  const blocks = [];
  const labels = [];
  let loadedCount = 0;
  let skippedCount = 0;
  let totalChars = 0;

  for (const rawEntry of slice) {
    let rawPath = "";
    let startLine;
    let endLine;

    if (typeof rawEntry === "string") {
      const trimmed = rawEntry.trim();
      const rangeMatch = trimmed.match(/^(.*?):(\d+)(?:-(\d+))?$/);
      if (rangeMatch && !/^[A-Za-z]$/.test(rangeMatch[1])) {
        rawPath = rangeMatch[1].trim();
        startLine = Number.parseInt(rangeMatch[2], 10);
        endLine = rangeMatch[3] ? Number.parseInt(rangeMatch[3], 10) : undefined;
      } else {
        rawPath = trimmed;
      }
    } else if (rawEntry && typeof rawEntry === "object") {
      rawPath = typeof rawEntry.path === "string" ? rawEntry.path.trim() : "";
      startLine = Number.isInteger(rawEntry.start_line) ? rawEntry.start_line : undefined;
      endLine = Number.isInteger(rawEntry.end_line) ? rawEntry.end_line : undefined;
    }

    if (!rawPath) {
      skippedCount += 1;
      continue;
    }

    if (totalChars >= MAX_PRELOAD_TOTAL_CHARS) {
      skippedCount += 1;
      blocks.push(`[Preload stopped at budget (${MAX_PRELOAD_TOTAL_CHARS} chars); skipped '${rawPath}']`);
      continue;
    }

    try {
      const res = toolReadFile(
        { path: rawPath, start_line: startLine, end_line: endLine },
        { workspaceRoot }
      );
      if (!res.ok) {
        skippedCount += 1;
        blocks.push(`[Preload skipped for '${rawPath}': ${redactCommandSecrets(res.output)}]`);
        continue;
      }
      const redacted = redactCommandSecrets(res.output);
      const remaining = MAX_PRELOAD_TOTAL_CHARS - totalChars;
      const chunk =
        redacted.length > remaining
          ? `${redacted.slice(0, remaining)}\n... [preload budget truncated]`
          : redacted;
      blocks.push(chunk);
      totalChars += chunk.length;
      loadedCount += 1;
      const rangeLabel =
        startLine !== undefined
          ? `:${startLine}${endLine !== undefined ? `-${endLine}` : ""}`
          : "";
      labels.push(`${rawPath.replace(/\\/g, "/")}${rangeLabel}`);
    } catch (err) {
      skippedCount += 1;
      blocks.push(`[Preload skipped for '${rawPath}': ${err?.message || String(err)}]`);
    }
  }

  if (blocks.length === 0) {
    return { text: "", loadedCount: 0, skippedCount, labels };
  }

  const text = [
    `=== PRELOADED WORKSPACE CONTEXT (${loadedCount} file slice(s) — DO NOT re-read these exact line ranges) ===`,
    "",
    blocks.join("\n\n"),
  ].join("\n");

  return { text, loadedCount, skippedCount, labels };
}

export function redactCommandSecrets(text) {
  if (typeof text !== "string" || text.length === 0) {
    return typeof text === "string" ? text : "";
  }
  return text
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[REDACTED_PRIVATE_KEY]"
    )
    .replace(/\bfw_[A-Za-z0-9]{12,}\b/g, "[REDACTED_FIREWORKS_KEY]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, "[REDACTED_GH_TOKEN]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GH_TOKEN]")
    .replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_API_KEY]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi, "Bearer [REDACTED]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]");
}

const SCRUBBED_CHILD_ENV_KEYS = new Set([
  "FIREWORKS_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "STRIPE_SECRET_KEY",
  "NPM_TOKEN",
  "VERCEL_TOKEN",
  "CLOUDFLARE_API_TOKEN",
  "SUPABASE_SERVICE_ROLE_KEY",
]);

const SCRUBBED_CHILD_ENV_RE =
  /^(?:FIREWORKS|OPENAI|ANTHROPIC|GEMINI|DEEPSEEK|OPENROUTER|STRIPE|SUPABASE|CLOUDFLARE|VERCEL|AWS_SECRET|AWS_SESSION)_/i;

export function buildSafeChildEnv(baseEnv = process.env) {
  const childEnv = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    const upper = k.toUpperCase();
    if (SCRUBBED_CHILD_ENV_KEYS.has(upper) || SCRUBBED_CHILD_ENV_RE.test(upper)) {
      continue;
    }
    childEnv[k] = v;
  }
  return childEnv;
}

export function detectRedundantShellReadCommand(command) {
  const raw = String(command || "").trim();
  if (!raw) return null;
  // Never block commands that redirect output to files or invoke mutations/scripts/pipelines with ForEach
  if (/(?:^|[^2])>>?|\b(?:out-file|set-content|add-content|tee-object|remove-item|move-item|copy-item|new-item|foreach-object)\b/i.test(raw)) {
    return null;
  }
  const segments = raw
    .split(/[;\r\n]+|\&\&|\|\|/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return null;

  const READ_HEAD_RE =
    /^(?:get-childitem|gci|dir|ls|get-content|gc|type|cat|select-string|sls|grep|rg|head|tail)\b/i;
  const PASSIVE_PIPE_RE =
    /^(?:select-object|select|select-string|sls|where-object|where|\?|sort-object|sort|format-table|ft|format-list|fl|measure-object|measure|out-string|head|tail|wc|grep|uniq)\b/i;
  const HARMLESS_SEG_RE = /^(?:cd|set-location|sl|pwd|get-location|write-output|echo)\b/i;

  let readSegCount = 0;
  for (const seg of segments) {
    if (HARMLESS_SEG_RE.test(seg)) continue;
    const pipeParts = seg.split("|").map((p) => p.trim()).filter(Boolean);
    if (pipeParts.length === 0) continue;
    if (!READ_HEAD_RE.test(pipeParts[0])) {
      return null;
    }
    for (let i = 1; i < pipeParts.length; i += 1) {
      if (!PASSIVE_PIPE_RE.test(pipeParts[i])) {
        return null;
      }
    }
    readSegCount += 1;
  }
  if (readSegCount === 0) return null;
  return "Shell read/search blocked (0ms): use native parallel workspace tools (`list_dir`, `find_files`, `grep_search`, `read_file`) instead of shelling out for file listing, reading, or searching—they are ~100x faster and batch in parallel.";
}

async function toolRunCommand(args, ctx) {
  const command = args?.command;
  if (typeof command !== "string" || command.trim().length === 0) {
    return { ok: false, output: "Parameter 'command' is required and must be a non-empty string." };
  }
  for (const re of DESTRUCTIVE_CMD_PATTERNS) {
    if (re.test(command)) {
      return { ok: false, output: `Command blocked by safety policy (matched destructive pattern).` };
    }
  }
  const redundantReadMsg = detectRedundantShellReadCommand(command);
  if (redundantReadMsg) {
    return { ok: false, output: redundantReadMsg };
  }

  const cwdPath = resolveSafePath(ctx.workspaceRoot, args?.cwd ?? ".", { mustExist: true });
  const cwdStat = fs.statSync(cwdPath);
  if (!cwdStat.isDirectory()) {
    return { ok: false, output: `Working directory is not a directory: '${args?.cwd ?? "."}'.` };
  }

  const rawTimeout = Number.isInteger(args?.timeout_ms) ? args.timeout_ms : 60000;
  const timeoutMs = Math.max(MIN_CMD_TIMEOUT_MS, Math.min(MAX_CMD_TIMEOUT_MS, rawTimeout));

  const isWin = process.platform === "win32";
  const shellExe = isWin ? "powershell.exe" : "/bin/sh";
  const shellArgs = isWin
    ? ["-NoProfile", "-NonInteractive", "-Command", command]
    : ["-c", command];

  return await new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const childEnv = buildSafeChildEnv(process.env);

    const child = spawn(shellExe, shellArgs, {
      cwd: cwdPath,
      env: childEnv,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      if (stdout.length < MAX_CMD_OUTPUT_CHARS * 2) {
        stdout += chunk.toString("utf8");
      }
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < MAX_CMD_OUTPUT_CHARS * 2) {
        stderr += chunk.toString("utf8");
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, output: `Failed to start command: ${err.message}` });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const outPayload = {
        exit_code: code,
        timed_out: timedOut,
        stdout: truncateMiddle(redactCommandSecrets(stdout.trimEnd()), Math.floor(MAX_CMD_OUTPUT_CHARS * 0.7)),
        stderr: truncateMiddle(redactCommandSecrets(stderr.trimEnd()), Math.floor(MAX_CMD_OUTPUT_CHARS * 0.3)),
      };
      const combined = JSON.stringify(outPayload, null, 2);
      resolve({
        ok: !timedOut && code === 0,
        output: truncateMiddle(combined, MAX_CMD_OUTPUT_CHARS),
        meta: {
          kind: "ran",
          command: command.replace(/\s+/g, " ").trim().slice(0, 120),
          exitCode: code,
          timedOut,
        },
      });
    });
  });
}

export async function executeWorkspaceTool(name, rawArgs, ctx) {
  const allowed = getAllowedToolSet(ctx.mode);
  if (!allowed.has(name)) {
    return {
      ok: false,
      output: `Tool '${name}' is not allowed in mode '${ctx.mode}'.`,
    };
  }

  let args = {};
  if (typeof rawArgs === "string") {
    const trimmed = rawArgs.trim();
    if (trimmed.length > 0) {
      try {
        args = JSON.parse(trimmed);
      } catch (err) {
        return {
          ok: false,
          output: `Invalid JSON arguments for '${name}': ${err.message}. Please retry with valid JSON.`,
        };
      }
    }
  } else if (rawArgs && typeof rawArgs === "object") {
    args = rawArgs;
  }

  try {
    switch (name) {
      case "list_dir":
        return toolListDir(args, ctx);
      case "find_files":
        return toolFindFiles(args, ctx);
      case "grep_search":
        return toolGrepSearch(args, ctx);
      case "read_file":
        return toolReadFile(args, ctx);
      case "read_image":
        return toolReadImage(args, ctx);
      case "edit_file":
        return toolEditFile(args, ctx);
      case "write_file":
        return toolWriteFile(args, ctx);
      case "delete_file":
        return toolDeleteFile(args, ctx);
      case "run_command":
        return await toolRunCommand(args, ctx);
      default:
        return { ok: false, output: `Unknown tool: '${name}'.` };
    }
  } catch (err) {
    console.error(`[fireworks-mcp] tool '${name}' failed:`, err);
    return { ok: false, output: `Tool error in '${name}': ${err?.message || String(err)}` };
  }
}
