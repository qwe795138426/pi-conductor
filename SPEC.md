# pi-conductor — Design Specification

A unified orchestration extension for the Pi coding agent that combines the strengths of
goal-task loops, team/swarm parallelism, and workflow orchestration.

## Goals

1. **Adaptive model routing without cost-based selection.** Model prices in
   `~/.pi/agent/models.json` are unreliable, so routing MUST NOT rank models by `cost`.
   Route by capability tier, task complexity/risk, availability/health, context window,
   and observed reliability (success / review-pass metrics).
2. **Shared runtime, isolated sessions.** Worker sessions MUST reuse the host session's
   `ModelRuntime` / model registry / auth when available so virtual models and adaptive
   routers work. Isolate `SessionManager`, resource loader, system prompt, tool/MCP
   grants, context, and working directory/worktree per worker.
3. **Quality first.** Every goal/task must pass independent review before being considered
   complete. Reviewer failures trigger bounded rework, then escalation, then blocked/human.
4. **Long-running goal mode.** Persistent goal state, task graph, checkpoints, resume,
   budget/turn/time limits, artifacts, optional commits.
5. **Team/parallel mode.** Dependency waves, one writer per git worktree, parallel
   workers, merge/arbiter, steering, pause/resume/cancel, live status.
6. **Orchestrator controls.** Per-role/per-phase model and thinking configuration,
   approval gates, handoffs, observability, routing decisions, token/usage accounting.
7. **Configurable capabilities including network/MCP.** Workers may use web/network and
   MCP tools when explicitly granted per role/phase. Defaults must be safe (no recursive
   delegation tools unless granted; reviewer/planner read-only).
8. **Model-pool change tolerant.** Do not hardcode model IDs in code. Resolve from the
   live model registry using tier rules/patterns/preferences from config. If preferred
   models disappear, fall back to available models that satisfy the tier requirements.

## Non-goals / constraints

- Do not modify existing installed packages (`pi-long-task`, `pi-subagents`, etc.).
- Do not modify `~/.pi/agent/settings.json` automatically.
- Do not rely on model `cost` fields for selection.
- Keep dependencies minimal; use Node built-ins and Pi SDK APIs where possible.
- Must work with Pi 1.10.0 and be installable as a local Pi package.

## Package layout

```
pi-conductor/
  package.json          # name "pi-conductor", pi manifest, scripts
  README.md             # usage, config, architecture, comparison
  SPEC.md
  src/
    index.ts            # extension entry: tools, commands, widgets
    config.ts           # config schema/loading/validation
    model-router.ts     # adaptive tier routing, thinking policy, metrics
    session.ts          # shared-runtime isolated worker session factory, capability grants
    goal/               # goal loop, planner, executor, reviewer, state/checkpoint
    team/               # task graph waves, worktrees, merge/arbiter, steering
    orchestrator/       # roles, approval gates, handoffs, scheduler
    tui.ts              # status widget/dashboard rendering
    types.ts
  tests/                # node:test unit tests with fake sessions
  examples/
    pi-conductor.json   # example config
```

## Configuration (`~/.pi/agent/pi-conductor.json` and project `.pi/pi-conductor.json`)

Example shape (must be documented and validated):

```json
{
  "tiers": {
    "fast": {
      "thinking": "max",
      "prefer": ["gpt-6-luna", "glm-5.3-flash", "deepseek-v4.1-flash"],
      "minContextWindow": 128000
    },
    "standard": {
      "thinking": "max",
      "prefer": ["gpt-6.2-sol", "glm-5.4", "gpt-6-luna"]
    },
    "strong": {
      "thinking": "medium",
      "prefer": ["gpt-6.3-astra", "gpt-6.2-astra", "glm-5.4"]
    }
  },
  "roles": {
    "planner": { "tier": "strong", "tools": ["read", "grep", "find", "ls"], "mcp": [], "network": false },
    "worker":  { "tier": "auto", "tools": ["read", "bash", "edit", "write", "grep", "find", "ls"], "mcp": [], "network": true },
    "reviewer":{ "tier": "strong", "tools": ["read", "grep", "find", "ls"], "mcp": [], "network": true }
  },
  "budgets": { "maxIterations": 12, "maxWaves": 8, "maxTurnsPerTask": 40 },
  "review": { "maxReworks": 3, "requireIndependentReview": true },
  "team": { "maxConcurrency": 4, "worktrees": true },
  "routing": { "stickyPerSession": true, "escalateOnFailure": true, "escalateOnReviewReject": true }
}
```

- Model IDs in `prefer` are optional hints, not hardcoded logic. A missing/unavailable
  preferred model must fall back to another available model in the tier.
- Tier requirements may include `minContextWindow`, `requireReasoning`, capability tags.
- Thinking levels must respect the model's `thinkingLevelMap` / supported levels and be
  clamped by Pi. Small/fast tiers default to `max`, strong tiers default to `medium`
  (configurable).
- Config precedence: project config over user config over built-in defaults.

## Model router

- Resolve models from the shared registry at runtime.
- Choose a tier for a task using deterministic signals: task kind, size/keywords,
  risk, dependencies, retry attempt, reviewer rejection, previous failure.
- Within a tier, order available models by: preferred patterns, explicit priority,
  health/availability, observed success/review-pass rate, then deterministic stable
  order. Never use `cost`.
- Stick to the selected model for the whole worker session (avoid mid-session model
  switching that breaks prompt cache/thinking signatures). Rotate only on failure,
  context threshold, or explicit escalation.
- Escalation ladder: fast -> standard -> strong on task failure, invalid result, or
  reviewer rejection, up to configured max attempts. Record routing decisions and
  outcomes in `~/.pi/agent/pi-conductor/routing.jsonl` or run artifacts.
- Expose a virtual model or resolver API so other sessions/tools can request
  `conductor/auto` / role aliases if Pi virtual model API supports it.

## Worker session isolation and capability grants

- Prefer host `ModelRuntime`/model registry/auth. Only create a new runtime as fallback
  when the host does not expose one (document the limitation).
- Each worker gets its own `SessionManager` (in-memory or persisted per run),
  resource loader, system prompt, cwd/worktree, and tool allowlist.
- Do not load all parent extensions blindly. Support per-role grants for:
  - direct tools (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, etc.)
  - web/network capability
  - MCP servers/tools (from Pi MCP config or explicit allowlist)
  - selected extensions
- Always exclude recursive orchestration/subagent/goal tools unless explicitly granted.
- Reviewer/planner roles are read-only by default.
- Record effective capabilities and model/thinking per session in run artifacts.

## Goal mode

- Input: goal string, optional acceptance criteria/commands, budgets.
- Planner produces a task graph with: task id/title, scope, acceptance criteria,
  dependencies, risk, suggested tier, predicted files/blast radius.
- Persist state under `tmp/pi-conductor/<run-id>/` (or configurable artifact root):
  `state.json`, `TODO.md`, `TASKS.json`, `events.jsonl`, `report.md`, per-task artifacts.
- Execution loop: plan -> execute eligible tasks -> independent review -> rework ->
  goal review -> iterate until complete/unmet/budget/timeout/cancelled.
- Resume from checkpoint; pause/steer/cancel; optional git commits per completed task.
- Reviewer must run with fresh context and read-only tools; it verifies acceptance
  criteria by inspecting files/running checks (where allowed), not just trusting worker.
- Goal reviewer checks the integrated whole against the original goal and acceptance
  criteria; unmet triggers targeted/full replan up to limits.

## Team / parallel mode

- Compute dependency waves from the task graph.
- Tasks in a wave may run concurrently up to `maxConcurrency`.
- One writer per worktree; create/cleanup git worktrees under a safe root; branch from
  the wave base; merge/cleanup after wave completion.
- Merge strategy: fast-forward/disjoint, regenerate generated files, semantic merge
  worker/arbiter for overlaps, then human escalation if unresolved.
- Steering/mailbox: allow parent/user messages to running workers; record events.
- Status/TUI: task tree, wave progress, active workers, model/thinking, tokens,
  routing decisions, transcripts, pause/resume/cancel controls.

## Orchestrator / roles / gates

- Roles: planner, worker, reviewer, merger, goal-reviewer, refactor, arbiter (at minimum).
- Per-role model tier/thinking/tool/capability config; mode-specific overrides.
- Optional approval gates before execution/merge; handoff artifacts between phases.
- Observability: `/conductor status`, `/conductor routing`, `/conductor runs`, widgets.
- Commands/tools should be intuitive and documented.

## Testing and verification

- Unit tests with fake session runners for router selection, tier fallback, thinking
  clamping, config validation, goal state transitions, review/rework/escalation,
  task graph/waves, worktree path safety, budget/timeout limits.
- Typecheck/lint if tooling available; at minimum `node --experimental-strip-types`
  tests and a smoke test that loads the extension in Pi headless mode without network
  or model calls.
- README must clearly document installation, config, commands, tools, architecture,
  limitations, and how it differs from pi-long-task / pi-goal / pi-subagents.

## Acceptance criteria for this build

1. Package loads as a Pi extension (`pi -e /home/fyn/项目/pi-conductor` or package path).
2. Goal mode works end-to-end with fake/real sessions: plan, execute, review, rework,
   persist, resume.
3. Adaptive router selects models from live registry without cost; honors tiers,
   thinking policy, stickiness, escalation, and fallback when preferred models vanish.
4. Worker sessions share host runtime when available; capability grants include
   network/MCP hooks and safe defaults.
5. Team/wave worktree orchestration and merge path implemented with tests.
6. Tests pass; README and example config complete; git commits for completed work.
