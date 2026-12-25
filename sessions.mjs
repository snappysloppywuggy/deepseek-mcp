import fs from "node:fs";
import path from "node:path";
import { getLogDir, redactText } from "./logger.mjs";

const MAX_CHAT_SESSIONS = 50;
const MAX_CHAT_MESSAGES = 20;
const MAX_AGENT_SESSIONS = 30;
const MAX_AGENT_MESSAGES = 12;

let loaded = false;
const chatSessions = new Map();
const agentSessions = new Map();

function getSessionsPath() {
  return process.env.FIREWORKS_SESSIONS_FILE || path.join(getLogDir(), "sessions.json");
}

function ensureLoaded() {
  if (loaded) {
    return;
  }
  loaded = true;
  const filePath = getSessionsPath();
  try {
    if (!fs.existsSync(filePath)) {
      return;
    }
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (Array.isArray(raw?.chat)) {
      for (const entry of raw.chat.slice(-MAX_CHAT_SESSIONS)) {
        if (Array.isArray(entry) && typeof entry[0] === "string" && Array.isArray(entry[1])) {
          chatSessions.set(entry[0], entry[1].slice(-MAX_CHAT_MESSAGES));
        }
      }
    }
    if (Array.isArray(raw?.agent)) {
      for (const entry of raw.agent.slice(-MAX_AGENT_SESSIONS)) {
        if (Array.isArray(entry) && typeof entry[0] === "string" && Array.isArray(entry[1])) {
          agentSessions.set(entry[0], entry[1].slice(-MAX_AGENT_MESSAGES));
        }
      }
    }
  } catch (err) {
    console.error("[fireworks-mcp] failed loading sessions.json:", err?.message || String(err));
  }
}

function persist() {
  const filePath = getSessionsPath();
  const dir = path.dirname(filePath);
  const payload = JSON.stringify({
    chat: [...chatSessions.entries()],
    agent: [...agentSessions.entries()],
  });
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmpPath, payload, "utf8");
      fs.renameSync(tmpPath, filePath);
    } catch {
      // Fallback direct write on Windows lock contention
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // ignore cleanup error
      }
      fs.writeFileSync(filePath, payload, "utf8");
    }
  } catch (err) {
    console.error("[fireworks-mcp] failed persisting sessions.json:", err?.message || String(err));
  }
}

function getFrom(map, sessionId) {
  ensureLoaded();
  if (!map.has(sessionId)) {
    return [];
  }
  const history = map.get(sessionId);
  map.delete(sessionId);
  map.set(sessionId, history);
  return history;
}

function saveTo(map, sessionId, userContent, assistantContent, maxSessions, maxMessages) {
  ensureLoaded();
  const existing = map.has(sessionId) ? map.get(sessionId) : [];
  if (map.has(sessionId)) {
    map.delete(sessionId);
  } else if (map.size >= maxSessions) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  const updated = [
    ...existing,
    { role: "user", content: redactText(String(userContent ?? ""), 12000) },
    { role: "assistant", content: redactText(String(assistantContent ?? ""), 12000) },
  ].slice(-maxMessages);
  map.set(sessionId, updated);
  persist();
}

function resetIn(map, sessionId) {
  ensureLoaded();
  const existed = map.delete(sessionId);
  if (existed) {
    persist();
  }
  return existed;
}

export function getChatHistory(sessionId) {
  return getFrom(chatSessions, sessionId);
}

export function saveChatTurn(sessionId, userContent, assistantContent) {
  saveTo(chatSessions, sessionId, userContent, assistantContent, MAX_CHAT_SESSIONS, MAX_CHAT_MESSAGES);
}

export function resetChatSession(sessionId) {
  return resetIn(chatSessions, sessionId);
}

export function getAgentHistory(sessionId) {
  return getFrom(agentSessions, sessionId);
}

export function saveAgentTurn(sessionId, task, finalAssistantSummary) {
  saveTo(agentSessions, sessionId, task, finalAssistantSummary, MAX_AGENT_SESSIONS, MAX_AGENT_MESSAGES);
}

export function resetAgentSession(sessionId) {
  return resetIn(agentSessions, sessionId);
}
