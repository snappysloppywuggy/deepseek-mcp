# DeepSeek MCP for Antigravity (`Fireworks` MCP Server v2.10.4)

Local MCP (`stdio`) server + interactive **MCP App Live UI** connecting Google Antigravity to **DeepSeek V4.1 Flash 1214 (Ultrafast)** on **Fireworks AI** over SSE streaming using your own API key.

Designed to offload 100% of autonomous coding, multi-file repo audits, builds, tests, git workflows, and SSH/SCP deploys to DeepSeek while keeping your primary Antigravity model (e.g. Gemini Neon, Claude, etc.) focused on architecture, review, and creative UI/UX — with **~60–75% lower primary-model quota burn** in Single Model mode.

## Key Features (`v2.10.4`)

- **Automatic In-Flight Context Handoff (256K Threshold) + Dynamic Reviewer Continuity**: Prevents long-context degradation ("context rot") on heavy multi-file runs by automatically checkpointing once `prompt_tokens` reaches **`256,000`** (`FIREWORKS_HANDOFF_TOKENS`, `0` to disable, max 2 handoffs / 3 segments per run). The retiring segment generates a structured delegation brief (`Completed`, `Remaining`, `Key Codebase Facts`, `Dead Ends`, `Verification Status`) while retaining `tools` (`tool_choice: "none"`) for prefix cache preservation, rotates seamlessly into a fresh DeepSeek MCP segment (`cacheKey-seg2/3`), grants **+1 bonus Layer-3 Reviewer slot per handoff** (up to 5 total), awaits pending reviewers even on `max_steps_reached`, and automatically attaches recent workspace visual/test screenshots (`screenshots/`, `test-results/`, `.tmp-ui-audit/`, `read_image`) to Layer-3 Reviewers when visual/UI files are in scope.

- **3-Layer Auto-Pipelined Review (`Spot` & `Curve`) + Effort-Aware Anti-Loop Rules**: Built-in Layer-3 independent READ-ONLY Review Subagents (`reviewer.mjs`) with fresh context, auto-preloaded `git diff`, vision screenshot audit (`read_image`), effort-calibrated discipline (`low`/`medium`/`high`/`xhigh`/`max`), runtime duplicate-query & repetition-loop hardening, **event-driven auto-pipelining** (automatically launches a background reviewer in parallel when Executor transitions from edits into verification test/build commands + streams completed findings live mid-run), dirty-file delta tracking (zero double-audit), honest `incomplete` verdict handling, and automatic final consolidation before returning to the Planner:
  - **`spot` (default in `full`/`edit`)**: Layer-2 Executor (`high`) + async Layer-3 Review Subagents (default **`max`** with strict single-pass anti-loop guardrails).
  - **`curve`**: Layer-2 Executor (`low`) + async Layer-3 Review Subagents (default **`max`**) for fast, lower-cost execution on well-pinpointed tasks.
  - **`reviewer_instructions` & `system_prompt`**: Layer concise task-specific rules on top of default Executor and Reviewer guidelines.
- **Autonomous Coding Agent (`Deepseek_MCP`)**: Workspace-bounded tool loop (`list_dir`, `find_files`, `grep_search`, `read_file`, `read_image`, `edit_file`, `write_file`, `delete_file`, `run_command`, plus async `spawn_reviewer`) with `full`, `edit`, and `read_only` modes and dependency-safe parallel wave batching (parallel read-only + disjoint-file edits, automatic barriers for same-file ops, `spawn_reviewer`, and `run_command`).
- **Interactive MCP App Live UI (`ui://deepseek/live.html` & `ui://deepseek/monitor.html`)**:
  - Collapsed-by-default inline card per tool call (`DeepSeek MCP Agent worked for Xs >`) — strictly sandboxed per run, with in-memory HTML caching and compact completed inline snapshots (~10× smaller `structuredContent`) for faster card mount/expand.
  - Real-time progress notifications (`Thinking Xs`, `Preparing tools Xs`, `Writing response Xs`) + live chronological feed.
  - Human-readable **Thought TL;DR** isolated from the model's raw reasoning history.
  - Clickable `#Lstart-Lend` file pills & `+N -M` diff pills opening directly in Antigravity's side pane (`com.google.antigravity/toggle-aux-pane`).
  - Auto-hide scrollbars, Antigravity-native hover highlights, and bottom usage/cost breakdown (`model · effort · duration · steps · actions · files · tokens · cache% · $cost`).
- **Dual-Mode Rule (`examples/deepseek-executor.md`)**: Auto-detects **Single Model Mode** (zero planner↔executor cold-cache miss, Safety Gate before destructive/ambiguous runs) and **Orchestrator Mode** (lean Plan Mode + pointer-based `exit_plan_mode` handoff), completely model-agnostic.
- **Selective Enforcement Hook (`deepseek-gate-hook.mjs`)**: `PreToolUse` hook blocking native `edit_file`/`write_file` on project code and heavy `run_command` mutations (`git commit/push`, `gh`, `ssh`/`scp`, test/build runners) while allowing creative UI/UX edits (Hybrid UI/UX), read-only checks (`git status`/`diff`/`log`), `IsDaemon: true` servers, and explicit user bypass (`"run natively"` / `"pakai gemini aja"`).
- **Context-Size Alert Hook (`context-alert-hook.mjs`)**: Non-intrusive `PreInvocation` hook warning once at `150K`, `250K`, and `350K` context tokens (**0 model tokens, 0 cache impact**).
- **Compact Text Trace Default (`include_trace: false`)**: Keeps parent chat context lean by omitting verbose `OK` trace lines in text summaries (failed `ERR` steps are still listed; Live UI always shows 100% of steps).
- **Fireworks Streaming & Hardening**:
  - Primary model: `accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast`
  - Automatic fallback on `429`/`503`: `accounts/fireworks/models/deepseek-v4p1-flash-1214`
  - Prefix cache affinity (`prompt_cache_key` + `x-session-affinity`), `</think>` & `<｜DSML｜` output hardening, repetition-loop recovery, atomic multi-edit (`edit_file.edits`) with near-match line hints, and persistent `session_id` history (`logs/sessions.json`).
  - Structured JSONL telemetry logger (`logger.mjs`) + CLI/MCP audit tool (`npm run logs` / `inspect_fireworks_logs`).

## Tools

| Tool | Visibility | Purpose |
| --- | --- | --- |
| `Deepseek_MCP` | Eager | Autonomous workspace-bounded coding agent (`full`, `edit`, `read_only`) with `context_files` preloading, vision `images`, `session_id`, and Live MCP App UI. |
| `ask_deepseek` | Eager | Direct SSE chat/Q&A/vision prompt with optional `system_prompt`, `session_id`, and `include_reasoning`. |
| `deepseek_live_monitor` | Lazy / Pane | Opens the side-pane / global live monitor for recent DeepSeek runs. |
| `inspect_fireworks_logs` | Lazy | Summarizes local Fireworks DeepSeek + Antigravity Gemini JSONL usage, cache hit %, latency, errors, and cost. |
| `list_fireworks_models` | Lazy | Lists available models from the configured Fireworks endpoint. |
| `reset_session` | Lazy | Clears stored conversation history for a `session_id`. |

## Quick Start

1. **Clone & install dependencies** (Node.js 20+ recommended):
   ```bash
   git clone https://github.com/snappysloppywuggy/deepseek-mcp.git
   cd deepseek-mcp
   npm install
   npm run build:ui
   ```
2. **Register the MCP server** in `~/.gemini/config/mcp_config.json` using [examples/mcp_config.example.json](examples/mcp_config.example.json) and add your `FIREWORKS_API_KEY`.
3. **(Optional) Install global rule, subagent, and hooks**:
   - Copy [examples/deepseek-executor.md](examples/deepseek-executor.md) → `~/.gemini/config/rules/deepseek-executor.md`
   - Copy [examples/deepseek-fireworks.md](examples/deepseek-fireworks.md) → `~/.gemini/config/agents/deepseek-fireworks.md`
   - Merge [examples/hooks.example.json](examples/hooks.example.json) → `~/.gemini/config/hooks.json` (replace `<PATH_TO_NODE>` and `<PATH_TO_REPO>`)
4. **Restart Antigravity** (or reload MCP servers via **Plugins > Installed > MCP Servers** / `/mcp`).

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `FIREWORKS_API_KEY` | *(required)* | Your Fireworks AI API key. |
| `FIREWORKS_BASE_URL` | `https://api.fireworks.ai/inference/v1` | Fireworks OpenAI-compatible inference base URL. |
| `FIREWORKS_MODEL` | `accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast` | Primary Fireworks model/router ID. |
| `FIREWORKS_FALLBACK_MODEL` | `accounts/fireworks/models/deepseek-v4p1-flash-1214` | Fallback model on HTTP `429`/`503`. |
| `FIREWORKS_REASONING_EFFORT` | `high` | Default effort (`none`, `low`, `medium`, `high`, `xhigh`, `max`). |
| `FIREWORKS_REVIEW_TIER` | `spot` | Default Layer-3 review mode (`spot`, `curve`, or `off`). |
| `FIREWORKS_REVIEWER_EFFORT` | `max` | Default Layer-3 reviewer effort (`low`, `medium`, `high`, `xhigh`, `max`). |
| `FIREWORKS_MAX_TOKENS` | `32768` | Default completion cap (auto-floors to `65536` for `max`). |
| `FIREWORKS_MAX_STEPS` | `100` | Default max tool-loop steps (cap `250`). |
| `FIREWORKS_HANDOFF_TOKENS` | `256000` | Auto in-flight context handoff threshold in prompt tokens (`0` disables; min `16000`). |
| `FIREWORKS_TIMEOUT_MS` | `180000` | Per-request API timeout in milliseconds. |

## Security & Privacy Guardrails

- All file operations and shell `cwd` are canonicalized via `realpath` and strictly confined inside `workspace_dir` (blocks `..`, cross-drive paths, and symlink/junction escapes across direct reads and recursive walks).
- Access to `~/.gemini/config/` (including `mcp_config.json`) is blocked, and `run_command` strips `FIREWORKS_API_KEY` from child process environments.
- Automatic secret redaction strips private keys, `fw_...` keys, GitHub tokens, `sk-...` keys, AWS keys, and `Bearer` tokens across commands, preloaded files, live streaming snapshots, diffs, thought summaries, and JSONL logs.
- Destructive host-level command patterns (`rm -rf /`, PowerShell root `Remove-Item -Recurse`, `format`, `shutdown`, `diskpart`, `bcdedit`, etc.) are rejected.

## CLI Log Audit

```bash
npm run logs
# or filter by days / workspace:
node analyze-logs.mjs --days 7 --limit 20 --workspace myproj
```
