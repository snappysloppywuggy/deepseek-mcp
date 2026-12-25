import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const THRESHOLDS = [150000, 250000, 350000];
const TAIL_BYTES = 64 * 1024;

function emitEmpty() {
  process.stdout.write("{}");
  process.exit(0);
}

function readLatestContextTokens(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return 0;
  }
  const stat = fs.statSync(transcriptPath);
  if (!stat.isFile() || stat.size === 0) {
    return 0;
  }
  const readSize = Math.min(stat.size, TAIL_BYTES);
  const start = stat.size - readSize;
  const buf = Buffer.alloc(readSize);
  const fd = fs.openSync(transcriptPath, "r");
  try {
    fs.readSync(fd, buf, 0, readSize, start);
  } finally {
    fs.closeSync(fd);
  }
  const lines = buf.toString("utf8").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || !line.startsWith("{")) {
      continue;
    }
    try {
      const obj = JSON.parse(line);
      if (obj?.type === "PLANNER_RESPONSE") {
        return (obj.input_tokens || 0) + (obj.cache_read_tokens || 0);
      }
    } catch {
      // skip truncated first line
    }
  }
  return 0;
}

function getBucket(tokens) {
  let bucket = 0;
  for (const t of THRESHOLDS) {
    if (tokens >= t) {
      bucket = t;
    }
  }
  return bucket;
}

function loadState(statePath) {
  try {
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    }
  } catch {
    // ignore corrupt state
  }
  return {};
}

function saveState(statePath, state) {
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state), "utf8");
  } catch {
    // ignore write errors
  }
}

function main() {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    emitEmpty();
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    emitEmpty();
    return;
  }

  // Only check once at the start of each user turn (zero overhead on follow-up tool calls)
  if (payload?.invocationNum !== 0) {
    emitEmpty();
    return;
  }

  const conversationId = payload?.conversationId;
  const transcriptPath = payload?.transcriptPath;
  if (!conversationId || !transcriptPath) {
    emitEmpty();
    return;
  }

  const totalTokens = readLatestContextTokens(transcriptPath);
  const bucket = getBucket(totalTokens);

  const stateBase = payload?.artifactDirectoryPath || os.tmpdir();
  const statePath = path.join(stateBase, "scratch", ".context_alert_state.json");
  const state = loadState(statePath);
  const prevBucket = typeof state[conversationId] === "number" ? state[conversationId] : 0;

  if (bucket === 0) {
    if (prevBucket !== 0) {
      delete state[conversationId];
      saveState(statePath, state);
    }
    emitEmpty();
    return;
  }

  if (bucket <= prevBucket) {
    emitEmpty();
    return;
  }

  state[conversationId] = bucket;
  saveState(statePath, state);

  const kLabel = Math.round(totalTokens / 1000);
  const response = {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: {
            user_markdown: `> **Context Alert (~${kLabel}K tokens):** Percakapan ini sudah cukup panjang — pertimbangkan \`/compact\` atau buka chat baru supaya kuota Gemini nggak kena cold-cache miss besar saat jeda/switch model.`,
          },
        },
      },
    ],
  };

  process.stdout.write(JSON.stringify(response));
  process.exit(0);
}

try {
  main();
} catch {
  emitEmpty();
}
