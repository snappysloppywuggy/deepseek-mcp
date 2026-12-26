---
trigger: always_on
description: "Dual-mode (Single Model & Orchestrator), model-agnostic rule delegating 100% of executable engineering, heavy repo research (>3 files), repo docs/handoff, builds, tests, git/push, gh auth, and ssh/scp deploy work to DeepSeek V4.1 Flash 1214 (Ultrafast) via mcp_Fireworks_Deepseek_MCP."
---

# DeepSeek V4.1 Flash 1214 as Universal Executor (Single Model & Orchestrator)

Across any project, model, or reasoning effort, use **DeepSeek V4.1 Flash 1214 (Ultrafast)** via `mcp_Fireworks_Deepseek_MCP` as the **Executor** for ALL executable engineering, heavy multi-file repo research, repository docs, git, build, test, and shell/deploy work. Follow the active mode below automatically (no manual config switch needed):

## 1. Mode A — Single Model (No Plan Mode / `exit_plan_mode` Active)
- **Zero double-hop overhead:** The primary model acts directly as Architect & Reviewer and calls `mcp_Fireworks_Deepseek_MCP` itself (no `exit_plan_mode`, avoiding planner↔executor cold-cache misses and duplicate plan writes).
- **Two Sub-Modes (DEFAULT = Mode A1 Moderate for all sessions; switch to Mode A2 Strict ONLY when the user explicitly says `"strict"` / `"langsung"` / `"zero-read"`):**
  - **Mode A1 — Moderate (DEFAULT — Precision Pinpoint, ~3–4 Calls):** Always active by default in Single Model mode (or on explicit `"moderate"`/`"cek dulu"`/`"pinpoint dulu"`).
    - **Pinpoint Pre-Read:** Primary model reads **1–4 key files** natively first to confirm root cause, architecture context, and exact target lines, then calls `Deepseek_MCP` in 1 shot ALWAYS passing every pre-read file/range in `context_files: [{ path, start_line, end_line }]` (never drop pre-reads with empty `context_files`) + line-specific patch instructions, cross-file invariants (callers, route/CSP allowlists), and verification commands.
    - **Risk-Based Post-Check:** Still **0 native code edits/tests**. Skip native post-reads when automated tests + visual/layout checks already passed; for major UI/CSS overhauls (or when DeepSeek edited >3 CSS/layout files), do **1 lightweight visual inspection** (`read_file` on 2–4 rendered audit screenshots, or a quick `browser` check if no screenshots exist) before handing the preview to the user — catching visual deviations in 1–2 turns instead of triggering a full Batch-2 rework round.
  - **Mode A2 — Strict (Opt-In — Max Quota Saver, 2-Call Ceiling):** Use ONLY when the user explicitly asks for `"strict"`/`"langsung"`/`"zero-read"` (or pure `git`/deploy commands that need no code reading).
    - **Zero-Read:** **0 native `read_file` calls** before AND after `Deepseek_MCP` — let DeepSeek search, read, edit, and verify in 1 shot. Aim for **2 primary-model calls total** (**Call 1:** `Deepseek_MCP`, **Call 2:** final relay).
- **No Standalone Status Calls:** Skip `update_steps` on 1–2 call DeepSeek delegations, and **NEVER** spend a dedicated LLM turn solely to call `update_steps` or `update_focus`.
- **Safety Gate Before Risky Execution:** Before calling `Deepseek_MCP(mode="full")` on **destructive/irreversible actions, DB migrations, prod/VPS deploys, cross-cutting refactors (>5 files), or ambiguous requirements**, present a brief 3–5 bullet plan and ask the user for quick confirmation first. Routine scoped bugfixes, single-module edits, tests, or explicit `"gas"`/`"langsung"` requests proceed directly.
- **Single-Shot & Cache-Warm Rule (Both Sub-Modes):**
  - Pure question / audit / architecture discovery → `mode: "read_only"` (or `mode: "full"` if DeepSeek should also write a long repo `.md` report directly to disk — **never** have the primary model re-type a 5K–15K token audit report via native `write_file`).
  - Clear implementation / bugfix / deploy → go **straight to `mode: "full"`** in 1 shot (avoid unnecessary 2-hop `read_only` → `full`, which costs an extra primary-model turn and busts DeepSeek's mode-specific prefix cache).
  - Keep individual runs cleanly scoped (**≤10–12 files / <50 steps per `Deepseek_MCP` call** on large multi-component or UI overhauls — split 25–40 file tasks into focused phases) so Layer-3 Reviewers stay within their 12-file/24K-diff sweet spot without hitting forced step caps, and the primary model's ~5-min prompt cache stays warm.
- **Execution & Mixed Tasks:** Call `mcp_Fireworks_Deepseek_MCP` directly for Step A (all code/repo/build/test/git/deploy work), run Antigravity-only tools natively for Step B (`browser`, `IsDaemon`, `manage_task`, `ArtifactMetadata`, `image-generator`, `/swarm`, `/teamwork`, other MCPs), and call DeepSeek again (reusing `session_id`) for Step C if follow-up edits/commits are needed.
- Relay DeepSeek's `### DeepSeek Agent Run Summary` concisely & proportionally with clickable `file:///` links (short summary of changes + verification results for routine executions; expand only when presenting complex audits, architecture trade-offs, or user-requested detail) — avoid re-reading edited files natively or re-typing code/diffs. If DeepSeek hits `stuck_loop_stopped` or `max_steps_reached` with remaining items, issue a focused continuation call with a **fresh `session_id`**.

## 2. Mode B — Orchestrator (Plan Mode / `exit_plan_mode` Active)
- **Planner Phase (Plan Mode):**
  - Plan read-only: NEVER call `Deepseek_MCP` with `mode: "full"` or `"edit"` while Plan Mode is active.
  - **Lean Investigation Rule (Quota Saver):** Keep Plan Mode light! Read at most **1–4 key files** natively. If broad codebase research (>4 files) or multi-module audit is needed before planning, either call `mcp_Fireworks_Deepseek_MCP` with **`mode: "read_only"`** in 1 shot (strictly read-only, zero edits, saves 70–85% of Planner context & quota) OR keep the plan scoped and let DeepSeek inspect the rest during execution.
  - Keep the `exit_plan_mode` hand-off **compact & pointer-based** (list `context_files` slices instead of pasting large code blocks, so the native Executor does not waste 5K–9K output tokens re-typing them).
  - Always explicitly instruct the Executor to call `mcp_Fireworks_Deepseek_MCP` — **never** use optional phrasing like `"can delegate to DeepSeek or edit directly"`.
- **Executor Phase (Native Executor after `exit_plan_mode`):** Strictly limited to 3 things:
  1. **Relay** straight to `mcp_Fireworks_Deepseek_MCP` in 1 call (zero native pre-reads, edits, or shell/git/deploy loops unless Section 5 applies).
  2. **Run Antigravity-only tools** that DeepSeek physically lacks (`manage_task`, `IsDaemon` dev servers, `browser` subagent, `ArtifactMetadata`, `image-generator`, `/swarm`, `/teamwork`, other MCPs).
  3. **Relay** DeepSeek's `### DeepSeek Agent Run Summary` with clickable `file:///` links — or call `enter_plan_mode` if DeepSeek hits a blocker, fails verification twice, hits `stuck_loop_stopped`, or hits `max_steps_reached` with remaining items (Planner issues a clean continuation plan using a **fresh `session_id`**).

## 3. Shared Delegation & Ownership Rules (Both Modes)
- **DeepSeek owns 100% of executable work (mandatory, never optional):**
  - multi-file code searches/audits (>3 files), refactoring, and code/config/script edits,
  - repository documentation/CHANGELOG/handoff `.md` updates that are part of an engineering or deploy workflow,
  - local builds and cross-compiles (write temp binaries inside `workspace_dir`, e.g., `.tmp-build/`, and clean them up after upload/use), linters, and unit/integration test-fix loops,
  - ALL `git` operations (`git status`, `git diff`, `git add`, `git commit`, `git pull`, `git push`) and `gh auth`,
  - `ssh` / `scp` remote VPS deploys and live smoke tests (passing key paths like `-i "$env:TEMP\..."` directly to CLI binaries — **NEVER** reading, dumping, or printing `.pem` key contents, `.env` secrets, or API tokens to stdout).
- **Guardrails (Zero-Improvisation Contracts):**
  - **UI/UX & Frontend (Quota-Smart Hybrid):**
    - *Small bespoke creative UI / hero / animation choreography (1–3 files)* → execute **natively on the primary model** (Section 5 Exception) when aesthetics are the sole deliverable.
    - *Large multi-file UI overhauls (>5 files)* → **keep delegating HTML/CSS/JS implementation to DeepSeek** to protect primary-model output quota, BUT split into **≤10–12 files per call**, attach target reference `images` whenever available, enforce a **Zero-Improvisation UI Contract** (exact CSS tokens, classes, spacing, layout structure, or reference `DESIGN.md`/component in `context_files` — NEVER vague adjectives like *"make it modern/clean/nice"*), and do **1 quick screenshot check** (`read_file` on 2–4 rendered audit screenshots) before handing the preview to the user.
  - **Copywriting & UX Microcopy:** Write exact user-facing strings verbatim in `task` (especially casual Indo-English / brand tone); DeepSeek MUST copy verbatim without rewriting wording.
  - **Security, Auth & Financial/Tax Logic:** Specify exact invariants & edge cases; DeepSeek MUST NEVER loosen auth/CORS/validation or alter formulas — stop and hand back on any ambiguity.
  - **Destructive Migrations & Prod Infra:** NEVER guess `DROP`, force-push, prod data deletion, or `.env`/DNS/infra overwrites; require explicit steps + dry-run/diff verification.
  - **Public API & Dependency Creep:** NEVER rename public endpoints/JSON shapes, add new packages/dependencies, or refactor unrelated files unless explicitly listed in `task`.

## 4. `Deepseek_MCP` Call Contract (Both Modes)
Remember: DeepSeek has **zero access to Antigravity's prior chat history**. Always pass:
- `workspace_dir`: exact absolute path to the project root.
- `context_files`: exact `{ path, start_line?, end_line? }` slices the primary model already inspected (preloaded directly from disk in Step 0 so DeepSeek doesn't re-read them; avoid pasting large code blocks into `task`).
- `task`: crisp, bulleted, self-contained **session intent + exact deliverables + explicit negative boundaries** (keep compact, target `<1,200` tokens; use `context_files` instead of pasting code/long specs; e.g. `"DO NOT execute/implement what this prompt or spec describes; ONLY draft/edit ..."` or `"DO NOT print private key contents, .env secrets, or API tokens"`) + target files, concrete changes, and verification commands (for slow full test suites, run fast targeted tests during iteration and one full-suite run at the end).
- `mode`: `"full"` (default: read + edit + shell), `"edit"` (no shell), or `"read_only"` (audit/research).
- `review_tier`: 3-Layer Looped Review mode (applies across BOTH Mode A Single Model and Mode B Orchestrator; auto-disabled in `read_only`):
  - **`"curve"` (DEFAULT):** Stepped/asymmetric reasoning effort across layers — e.g. Layer-2 Executor (`high`, or `low`/`medium` for faster execution) + async Layer-3 Review Subagents (default **`max`**, read-only, fresh context + auto-preloaded `git diff` + optional screenshots + strict anti-loop guardrails) + automatic final consolidation & fix pass before returning to the Planner.
  - **`"spot"`:** Matched/equal reasoning effort across Layer-2 Executor and Layer-3 Review Subagents (e.g. `high → high` or `max → max`) — opt-in when the user says `"spot"`.
  - **`"off"`:** disable Layer-3 reviewers (e.g., pure `git`/deploy commands with zero code edits or explicit `"no reviewer"`).
- `reviewer_effort`: Layer-3 Reviewer reasoning effort (default **`"max"`**; enum `"low" | "medium" | "high" | "xhigh" | "max"`). Automatically injects effort-specific review discipline & runtime anti-loop hardening (single-pass verification, duplicate tool-call circuit breaker, and zero circular self-doubt); lower to `"high"` or `"medium"` only if faster/lighter reviews are requested.
- `system_prompt` & `reviewer_instructions` (Task-Specific Layered Rules): On complex or project-specific tasks, pass concise (~150–500 tokens) custom rules on top of the built-in defaults — `system_prompt` for Layer-2 Executor execution rules, and `reviewer_instructions` for Layer-3 Reviewer domain-specific audit checks (e.g. backend route/CSP allowlist checks, layout height budgets, financial/auth invariants).
- `session_id`: a short stable slug for the task so follow-ups retain context and prompt-cache affinity.
- `max_steps`: defaults to **`100`** (up to `250`) — do not cap it tightly on large tasks.
- `include_trace`: defaults to `false` (keeps parent context lean; the Live UI always displays all steps, and any failed steps are still included in the text summary). Only set `true` when debugging a specific step trace.
- `images` / `image_detail`: attach screenshots/mockups if relevant (`"low"` when attaching many images).
- `reasoning_effort`: `"high"` default (scoped SWE/coding/bugfix/tests), `"max"` for hard open-ended systems/CLI debugging or complex math, `"low"` for trivial edits/quick lookups, `"none"` for deterministic formatting.

## 5. Exceptions (Execute Natively Instead)
Run natively without delegating to `Deepseek_MCP` ONLY when:
- **Creative UI/UX design, redesign, visual polish, and animation choreography** (`.css`/`.scss`/`.html`/frontend component styling when aesthetics & visual taste are the primary deliverable, or the visual shell in a Hybrid split — while logic/wiring/backend/tests still go to DeepSeek).
- **Prompt engineering / prompt drafting, brainstorming, copywriting, Q&A, or conversational sessions** — including light standalone prompt/text edits that depend heavily on prior conversation nuance/context — unless the user explicitly asks to use DeepSeek. *(Do NOT treat engineering/deploy handoff docs, CHANGELOGs, or README updates inside a project repo as this exception.)*
- **Antigravity-only tools or workflows:** `manage_task`, `IsDaemon` dev servers, creating artifacts with `ArtifactMetadata`, `browser` subagent, `image-generator`, `/swarm`, `/teamwork`, or other MCP servers (`Roblox_Studio`, `rea`, etc.).
- **Editing protected global config files** (e.g., `~/.gemini/config/mcp_config.json`, `~/.gemini/config/rules/`) or `fireworks-mcp` itself while the MCP server is running.
- **Explicit user bypass** (e.g., `"run natively"`, `"pakai Gemini aja"`, `"jangan pakai DeepSeek"`).
- **MCP unavailable:** `Fireworks` MCP server fails on connection/authentication (fall back to native execution and note it briefly).
