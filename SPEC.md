# Conductor Service Specification — Linear Project + Cycle Edition

Status: Draft v1 (language-agnostic, project-and-cycle-scoped)

Purpose: Define a service that orchestrates coding agents to get project work done, sourcing tasks exclusively from a **specified Linear Project** intersected with the **current active Cycle** of the configured team.

---

## 1. Problem Statement

Conductor is a long-running automation service that continuously reads work from Linear, creates an isolated workspace for each issue, and runs a coding agent session for that issue inside the workspace. To prevent agents from executing tasks outside their intended scope, Conductor enforces **dual-scoped dispatch**: an issue is eligible only if it belongs to both the **configured project** and the **team's current active cycle**.

The service solves five operational problems:

- It turns issue execution into a repeatable daemon workflow instead of manual scripts.
- It isolates agent execution in per-issue workspaces so agent commands run only inside per-issue workspace directories.
- **It enforces project boundaries so that agents can never pick up work belonging to a different project**, even if those issues are in the same team or cycle.
- It keeps the workflow policy in-repo (`WORKFLOW.md`) so teams version the agent prompt and runtime settings with their code.
- It provides enough observability to operate and debug multiple concurrent agent runs.

**Key constraint — Project + Cycle dual-scoped dispatch:**

> Issues are eligible for dispatch **only if they satisfy both conditions**:
>
> 1. The issue belongs to the **Linear project** identified by `tracker.project_slug`.
> 2. The issue belongs to the **team's current active Cycle**, resolved via `tracker.team_key`.
>
> Issues that belong to the project but are outside the active cycle are not dispatched. Issues in the active cycle but belonging to a different project are not dispatched. When a cycle rolls over, the service automatically picks up qualifying issues from the new active cycle on the next poll tick.

Implementations are expected to document their trust and safety posture explicitly. This specification does not require a single approval, sandbox, or operator-confirmation policy.

Important boundary:

- Conductor is a scheduler/runner and tracker reader.
- Ticket writes (state transitions, comments, PR links) are typically performed by the coding agent using tools available in the workflow/runtime environment.
- A successful run may end at a workflow-defined handoff state (for example `Human Review`), not necessarily `Done`.

## 2. Goals and Non-Goals

### 2.1 Goals

- Poll the current active Linear Cycle on a fixed cadence and dispatch work with bounded concurrency.
- **Enforce project-level isolation**: only issues belonging to the configured `project_slug` are ever dispatched, preventing agents from working on another project's tasks.
- **Enforce cycle-level scoping**: only issues in the team's current active cycle are dispatched, keeping work aligned with the current sprint/iteration.
- Maintain a single authoritative orchestrator state for dispatch, retries, and reconciliation.
- Automatically track cycle rollover: when the active cycle changes, eligible issues change accordingly.
- Create deterministic per-issue workspaces and preserve them across runs.
- Stop active runs when issue state changes make them ineligible.
- Recover from transient failures with exponential backoff.
- Load runtime behavior from a repository-owned `WORKFLOW.md` contract.
- Expose operator-visible observability (at minimum structured logs).
- Support restart recovery without requiring a persistent database.

### 2.2 Non-Goals

- Rich web UI or multi-tenant control plane.
- Prescribing a specific dashboard or terminal UI implementation.
- General-purpose workflow engine or distributed job scheduler.
- Built-in business logic for how to edit tickets, PRs, or comments.
- Mandating strong sandbox controls beyond what the coding agent and host OS provide.
- Mandating a single default approval, sandbox, or operator-confirmation posture for all implementations.
- Cross-cycle issue tracking or backlog grooming automation.
- Cross-project issue dispatch (explicitly prevented by design).

## 3. System Overview

### 3.1 Main Components

1. `Workflow Loader`
   - Reads `WORKFLOW.md`.
   - Parses YAML front matter and prompt body.
   - Returns `{config, prompt_template}`.

2. `Config Layer`
   - Exposes typed getters for workflow config values.
   - Applies defaults and environment variable indirection.
   - Performs validation used by the orchestrator before dispatch.

3. `Issue Tracker Client`
   - Fetches the current active cycle for the configured team.
   - Fetches candidate issues **from that active cycle AND the configured project** in active states.
   - Fetches current states for specific issue IDs (reconciliation), including project membership.
   - Fetches terminal-state issues during startup cleanup.
   - Normalizes tracker payloads into a stable issue model.

4. `Orchestrator`
   - Owns the poll tick.
   - Owns the in-memory runtime state.
   - Decides which issues to dispatch, retry, stop, or release.
   - Tracks session metrics and retry queue state.

5. `Workspace Manager`
   - Maps issue identifiers to workspace paths.
   - Ensures per-issue workspace directories exist.
   - Runs workspace lifecycle hooks.
   - Cleans workspaces for terminal issues.

6. `Agent Runner`
   - Creates workspace.
   - Builds prompt from issue + workflow template.
   - Launches the coding agent app-server client.
   - Streams agent updates back to the orchestrator.

7. `Status Surface` (optional)
   - Presents human-readable runtime status.

8. `Logging`
   - Emits structured runtime logs to one or more configured sinks.

### 3.2 Abstraction Levels

1. `Policy Layer` (repo-defined)
   - `WORKFLOW.md` prompt body.
   - Team-specific rules for ticket handling, validation, and handoff.

2. `Configuration Layer` (typed getters)
   - Parses front matter into typed runtime settings.
   - Handles defaults, environment tokens, and path normalization.

3. `Coordination Layer` (orchestrator)
   - Polling loop, cycle resolution, issue eligibility, concurrency, retries, reconciliation.

4. `Execution Layer` (workspace + agent subprocess)
   - Filesystem lifecycle, workspace preparation, coding-agent protocol.

5. `Integration Layer` (Linear adapter)
   - API calls and normalization for tracker data.
   - **Active cycle resolution.**
   - **Project-scoped issue filtering.**

6. `Observability Layer` (logs + optional status surface)
   - Operator visibility into orchestrator and agent behavior.

### 3.3 External Dependencies

- Linear API (GraphQL).
- Local filesystem for workspaces and logs.
- Optional workspace population tooling (for example Git CLI).
- Coding-agent executable that supports JSON-RPC-like app-server mode over stdio.
- Host environment authentication for Linear and the coding agent.

## 4. Core Domain Model

### 4.1 Entities

#### 4.1.1 Issue

Normalized issue record used by orchestration, prompt rendering, and observability output.

Fields:

- `id` (string) — Stable Linear-internal ID.
- `identifier` (string) — Human-readable ticket key (example: `ABC-123`).
- `title` (string)
- `description` (string or null)
- `priority` (integer or null) — Lower numbers are higher priority in dispatch sorting.
- `state` (string) — Current tracker state name.
- `branch_name` (string or null)
- `url` (string or null)
- `labels` (list of strings) — Normalized to lowercase.
- `project_id` (string or null) — The ID of the Linear project this issue belongs to.
- `project_slug` (string or null) — The slug of the Linear project (e.g. `"checkout-web"`).
- `cycle_id` (string) — The ID of the cycle this issue belongs to.
- `cycle_name` (string or null) — Human-readable cycle name/number.
- `blocked_by` (list of blocker refs)
  - Each blocker ref contains:
    - `id` (string or null)
    - `identifier` (string or null)
    - `state` (string or null)
- `created_at` (timestamp or null)
- `updated_at` (timestamp or null)

#### 4.1.2 Cycle

Normalized cycle record used by the orchestrator to scope dispatch.

Fields:

- `id` (string) — Stable Linear cycle ID.
- `number` (integer) — Cycle number within the team.
- `name` (string or null) — Optional cycle name.
- `starts_at` (timestamp) — Cycle start date.
- `ends_at` (timestamp) — Cycle end date.
- `is_active` (boolean) — Whether this is the team's current active cycle.

#### 4.1.3 Workflow Definition

Parsed `WORKFLOW.md` payload:

- `config` (map) — YAML front matter root object.
- `prompt_template` (string) — Markdown body after front matter, trimmed.

#### 4.1.4 Service Config (Typed View)

Typed runtime values derived from `WorkflowDefinition.config` plus environment resolution.

Examples:

- poll interval
- workspace root
- active and terminal issue states
- concurrency limits
- coding-agent executable/args/timeouts
- workspace hooks
- **team key** (for cycle resolution)
- **project slug** (for project-scoped filtering)

#### 4.1.5 Workspace

Filesystem workspace assigned to one issue identifier.

Fields (logical):

- `path` (workspace path)
- `workspace_key` (sanitized issue identifier)
- `created_now` (boolean, used to gate `after_create` hook)

#### 4.1.6 Run Attempt

One execution attempt for one issue.

Fields (logical):

- `issue_id`
- `issue_identifier`
- `cycle_id` — The cycle the issue belonged to when dispatched.
- `attempt` (integer or null, `null` for first run, `>=1` for retries/continuation)
- `workspace_path`
- `started_at`
- `status`
- `error` (optional)

#### 4.1.7 Live Session (Agent Session Metadata)

Fields:

- `session_id` (string, `<thread_id>-<turn_id>`)
- `thread_id` (string)
- `turn_id` (string)
- `codex_app_server_pid` (string or null)
- `last_codex_event` (string/enum or null)
- `last_codex_timestamp` (timestamp or null)
- `last_codex_message` (summarized payload)
- `codex_input_tokens` (integer)
- `codex_output_tokens` (integer)
- `codex_total_tokens` (integer)
- `last_reported_input_tokens` (integer)
- `last_reported_output_tokens` (integer)
- `last_reported_total_tokens` (integer)
- `turn_count` (integer)

#### 4.1.8 Retry Entry

Fields:

- `issue_id`
- `identifier` (best-effort human ID for status surfaces/logs)
- `cycle_id` — The cycle at the time the retry was scheduled.
- `attempt` (integer, 1-based for retry queue)
- `due_at_ms` (monotonic clock timestamp)
- `timer_handle` (runtime-specific timer reference)
- `error` (string or null)

#### 4.1.9 Orchestrator Runtime State

Single authoritative in-memory state owned by the orchestrator.

Fields:

- `poll_interval_ms` (current effective poll interval)
- `max_concurrent_agents` (current effective global concurrency limit)
- `current_cycle` (Cycle entity or null) — The resolved active cycle for the current tick.
- `running` (map `issue_id -> running entry`)
- `claimed` (set of issue IDs reserved/running/retrying)
- `retry_attempts` (map `issue_id -> RetryEntry`)
- `completed` (set of issue IDs; bookkeeping only, not dispatch gating)
- `codex_totals` (aggregate tokens + runtime seconds)
- `codex_rate_limits` (latest rate-limit snapshot from agent events)

### 4.2 Stable Identifiers and Normalization Rules

- `Issue ID` — Use for tracker lookups and internal map keys.
- `Issue Identifier` — Use for human-readable logs and workspace naming.
- `Cycle ID` — Use for cycle-scoped filtering and stale-cycle detection.
- `Workspace Key` — Derive from `issue.identifier` by replacing any character not in `[A-Za-z0-9._-]` with `_`.
- `Normalized Issue State` — Compare states after `lowercase`.
- `Session ID` — Compose from coding-agent `thread_id` and `turn_id` as `<thread_id>-<turn_id>`.

## 5. Workflow Specification (Repository Contract)

### 5.1 File Discovery and Path Resolution

Workflow file path precedence:

1. Explicit application/runtime setting (set by CLI startup path).
2. Default: `WORKFLOW.md` in the current process working directory.

Loader behavior:

- If the file cannot be read, return `missing_workflow_file` error.

### 5.2 File Format

`WORKFLOW.md` is a Markdown file with optional YAML front matter.

Parsing rules:

- If file starts with `---`, parse lines until the next `---` as YAML front matter.
- Remaining lines become the prompt body.
- If front matter is absent, treat the entire file as prompt body and use an empty config map.
- YAML front matter must decode to a map/object; non-map YAML is an error.
- Prompt body is trimmed before use.

Returned workflow object:

- `config`: front matter root object.
- `prompt_template`: trimmed Markdown body.

### 5.3 Front Matter Schema

Top-level keys:

- `tracker`
- `polling`
- `workspace`
- `hooks`
- `agent`
- `codex`

Unknown keys should be ignored for forward compatibility.

#### 5.3.1 `tracker` (object)

Fields:

- `kind` (string)
  - Required for dispatch.
  - Supported value: `linear`
- `endpoint` (string)
  - Default: `https://api.linear.app/graphql`
- `api_key` (string)
  - May be a literal token or `$VAR_NAME`.
  - Canonical environment variable: `LINEAR_API_KEY`.
  - If `$VAR_NAME` resolves to an empty string, treat the key as missing.
- **`team_key`** (string)
  - **Required for dispatch.** The Linear team key (e.g. `"ENG"`, `"PLAT"`).
  - Used to resolve the team and its current active cycle.
- **`project_slug`** (string)
  - **Required for dispatch.** The Linear project slug ID (e.g. `"checkout-web"`, `"loan-service"`).
  - Used to filter candidate issues to only those belonging to this project.
  - This is the primary project-isolation mechanism: agents can never pick up work from a different project, even if those issues are in the same team cycle.
  - Maps to Linear project `slugId`.
- `active_states` (list of strings)
  - Default: `Todo`, `In Progress`
- `terminal_states` (list of strings)
  - Default: `Closed`, `Cancelled`, `Canceled`, `Duplicate`, `Done`
- `require_cycle` (boolean)
  - Default: `true`
  - When `true`, dispatch is blocked if the team has no active cycle. When `false`, falls back to fetching all team issues in active states (not recommended).

#### 5.3.2 `polling` (object)

Fields:

- `interval_ms` (integer or string integer)
  - Default: `30000`
  - Changes should be re-applied at runtime.

#### 5.3.3 `workspace` (object)

Fields:

- `root` (path string or `$VAR`)
  - Default: `<system-temp>/conductor_workspaces`
  - `~` and strings containing path separators are expanded.

#### 5.3.4 `hooks` (object)

Fields:

- `after_create` (multiline shell script string, optional)
- `before_run` (multiline shell script string, optional)
- `after_run` (multiline shell script string, optional)
- `before_remove` (multiline shell script string, optional)
- `timeout_ms` (integer, optional)
  - Default: `60000`

#### 5.3.5 `agent` (object)

Fields:

- `max_concurrent_agents` (integer or string integer)
  - Default: `10`
- `max_retry_backoff_ms` (integer or string integer)
  - Default: `300000` (5 minutes)
- `max_concurrent_agents_by_state` (map `state_name -> positive integer`)
  - Default: empty map.
  - State keys are normalized (`lowercase`) for lookup.

#### 5.3.6 `codex` (object)

Fields (pass-through Codex config values):

- `command` (string shell command) — Default: `codex app-server`
- `approval_policy` — Default: implementation-defined.
- `thread_sandbox` — Default: implementation-defined.
- `turn_sandbox_policy` — Default: implementation-defined.
- `turn_timeout_ms` (integer) — Default: `3600000` (1 hour)
- `read_timeout_ms` (integer) — Default: `5000`
- `stall_timeout_ms` (integer) — Default: `300000` (5 minutes)

### 5.4 Prompt Template Contract

The Markdown body of `WORKFLOW.md` is the per-issue prompt template.

Rendering requirements:

- Use a strict template engine (Liquid-compatible semantics are sufficient).
- Unknown variables must fail rendering.
- Unknown filters must fail rendering.

Template input variables:

- `issue` (object) — Includes all normalized issue fields, including `project_id`, `project_slug`, `cycle_id`, `cycle_name`, labels, and blockers.
- `project` (object) — The configured project entity (slug, name).
- `cycle` (object) — The active cycle entity (id, number, name, starts_at, ends_at).
- `attempt` (integer or null) — `null`/absent on first attempt.

Fallback prompt behavior:

- If the workflow prompt body is empty, the runtime may use a minimal default prompt (`You are working on an issue from the current Linear cycle in project <project_slug>.`).
- Workflow file read/parse failures are configuration/validation errors.

### 5.5 Workflow Validation and Error Surface

Error classes:

- `missing_workflow_file`
- `workflow_parse_error`
- `workflow_front_matter_not_a_map`
- `template_parse_error`
- `template_render_error`

Dispatch gating behavior:

- Workflow file read/YAML errors block new dispatches until fixed.
- Template errors fail only the affected run attempt.

## 6. Configuration Specification

### 6.1 Source Precedence and Resolution Semantics

Configuration precedence:

1. Workflow file path selection (runtime setting -> cwd default).
2. YAML front matter values.
3. Environment indirection via `$VAR_NAME` inside selected YAML values.
4. Built-in defaults.

### 6.2 Dynamic Reload Semantics

- Watch `WORKFLOW.md` for changes.
- On change, re-read and re-apply workflow config and prompt template without restart.
- Invalid reloads keep last known good effective configuration and emit an operator-visible error.

### 6.3 Dispatch Preflight Validation

Startup validation (fail startup if any fail):

- Workflow file can be loaded and parsed.
- `tracker.kind` is present and supported (`linear`).
- `tracker.api_key` is present after `$` resolution.
- **`tracker.team_key` is present and non-empty.**
- **`tracker.project_slug` is present and non-empty.**
- `codex.command` is present and non-empty.

Per-tick dispatch validation (additional, after startup):

- **The configured team exists in Linear.**
- **The configured project exists in Linear** (verified on first tick; cached thereafter).
- **The team has an active cycle** (when `tracker.require_cycle` is `true`).

If per-tick validation fails, skip dispatch for that tick but continue reconciliation.

### 6.4 Config Fields Summary (Cheat Sheet)

- `tracker.kind`: string, required, currently `linear`
- `tracker.endpoint`: string, default `https://api.linear.app/graphql`
- `tracker.api_key`: string or `$VAR`, canonical env `LINEAR_API_KEY`
- **`tracker.team_key`**: string, **required** — Linear team key for cycle-scoped dispatch
- **`tracker.project_slug`**: string, **required** — Linear project slug ID for project-scoped dispatch
- **`tracker.require_cycle`**: boolean, default `true` — block dispatch when no active cycle
- `tracker.active_states`: list of strings, default `["Todo", "In Progress"]`
- `tracker.terminal_states`: list of strings, default `["Closed", "Cancelled", "Canceled", "Duplicate", "Done"]`
- `polling.interval_ms`: integer, default `30000`
- `workspace.root`: path, default `<system-temp>/conductor_workspaces`
- `hooks.after_create`: shell script or null
- `hooks.before_run`: shell script or null
- `hooks.after_run`: shell script or null
- `hooks.before_remove`: shell script or null
- `hooks.timeout_ms`: integer, default `60000`
- `agent.max_concurrent_agents`: integer, default `10`
- `agent.max_turns`: integer, default `20`
- `agent.max_retry_backoff_ms`: integer, default `300000` (5m)
- `agent.max_concurrent_agents_by_state`: map of positive integers, default `{}`
- `codex.command`: shell command string, default `codex app-server`
- `codex.approval_policy`: implementation-defined
- `codex.thread_sandbox`: implementation-defined
- `codex.turn_sandbox_policy`: implementation-defined
- `codex.turn_timeout_ms`: integer, default `3600000`
- `codex.read_timeout_ms`: integer, default `5000`
- `codex.stall_timeout_ms`: integer, default `300000`
- `server.port` (extension): integer, optional

## 7. Orchestration State Machine

The orchestrator is the only component that mutates scheduling state.

### 7.1 Issue Orchestration States

Internal claim states (not Linear workflow states):

1. `Unclaimed` — Issue is not running and has no retry scheduled.
2. `Claimed` — Orchestrator has reserved the issue to prevent duplicate dispatch.
3. `Running` — Worker task exists and the issue is tracked in `running` map.
4. `RetryQueued` — Worker is not running, but a retry timer exists.
5. `Released` — Claim removed because issue is terminal, non-active, removed from cycle, moved to a different project, or retry path completed.

Important nuance — cycle transitions:

- A running issue that is **removed from the active cycle** (e.g. moved to backlog or a future cycle) should be treated as no longer eligible. The orchestrator should terminate its run.
- When a **cycle rolls over** (new cycle becomes active), all running issues from the previous cycle whose state is not active in the new cycle should be stopped.

### 7.2 Run Attempt Lifecycle

Phases:

1. `PreparingWorkspace`
2. `BuildingPrompt`
3. `LaunchingAgentProcess`
4. `InitializingSession`
5. `StreamingTurn`
6. `Finishing`
7. `Succeeded`
8. `Failed`
9. `TimedOut`
10. `Stalled`
11. `CanceledByReconciliation`

### 7.3 Transition Triggers

- `Poll Tick`
  - **Resolve the current active cycle.**
  - Reconcile active runs (including cycle and project membership checks).
  - Validate config.
  - Fetch candidate issues **from the active cycle AND the configured project**.
  - Dispatch until slots are exhausted.

- `Worker Exit (normal)`
  - Remove running entry. Update aggregate runtime totals.
  - Schedule continuation retry (attempt `1`).

- `Worker Exit (abnormal)`
  - Remove running entry. Update aggregate runtime totals.
  - Schedule exponential-backoff retry.

- `Codex Update Event`
  - Update live session fields, token counters, and rate limits.

- `Retry Timer Fired`
  - Re-fetch active cycle candidates and attempt re-dispatch, or release claim if no longer eligible.

- `Reconciliation State Refresh`
  - Stop runs whose issue states are terminal or no longer active.
  - **Stop runs whose issues are no longer in the active cycle.**
  - **Stop runs whose issues have been moved to a different project.**

- `Cycle Rollover Detected`
  - Log the cycle transition.
  - Running issues not present in the new active cycle are stopped.
  - Retry entries for issues not in the new cycle are released.

- `Stall Timeout`
  - Kill worker and schedule retry.

### 7.4 Idempotency and Recovery Rules

- The orchestrator serializes state mutations through one authority.
- `claimed` and `running` checks are required before launching any worker.
- Reconciliation runs before dispatch on every tick.
- Restart recovery is tracker-driven and filesystem-driven (no durable orchestrator DB required).
- Startup terminal cleanup removes stale workspaces for issues already in terminal states.

## 8. Polling, Scheduling, and Reconciliation

### 8.1 Poll Loop

At startup, the service validates config, performs startup cleanup, schedules an immediate tick, and then repeats every `polling.interval_ms`.

Tick sequence:

1. **Resolve the active cycle for the configured team.**
2. **If no active cycle and `require_cycle` is `true`, skip dispatch, log warning, continue reconciliation.**
3. **If the active cycle ID has changed since the last tick, handle cycle rollover** (Section 8.6).
4. Reconcile running issues (including cycle and project membership).
5. Run dispatch preflight validation.
6. Fetch candidate issues from the active cycle **filtered by the configured project** using active states.
7. Sort issues by dispatch priority.
8. Dispatch eligible issues while slots remain.
9. Notify observability/status consumers of state changes.

### 8.2 Candidate Selection Rules

An issue is dispatch-eligible only if **all** are true:

- It has `id`, `identifier`, `title`, and `state`.
- Its state is in `active_states` and not in `terminal_states`.
- **It belongs to the configured project** (verified via the project-scoped query filter).
- **It belongs to the current active cycle** (verified via the cycle-scoped query).
- It is not already in `running`.
- It is not already in `claimed`.
- Global concurrency slots are available.
- Per-state concurrency slots are available.
- Blocker rule for `Todo` state passes:
  - If the issue state is `Todo`, do not dispatch when any blocker is non-terminal.

Sorting order (stable intent):

1. `priority` ascending (1..4 are preferred; null/unknown sorts last)
2. `created_at` oldest first
3. `identifier` lexicographic tie-breaker

### 8.3 Concurrency Control

Global limit:

- `available_slots = max(max_concurrent_agents - running_count, 0)`

Per-state limit:

- `max_concurrent_agents_by_state[state]` if present (state key normalized)
- otherwise fallback to global limit

### 8.4 Retry and Backoff

Retry entry creation:

- Cancel any existing retry timer for the same issue.
- Store `attempt`, `identifier`, `cycle_id`, `error`, `due_at_ms`, and new timer handle.

Backoff formula:

- Normal continuation retries: fixed delay of `1000` ms.
- Failure-driven retries: `delay = min(10000 * 2^(attempt - 1), agent.max_retry_backoff_ms)`.

Retry handling behavior:

1. **Resolve the current active cycle.**
2. Fetch candidate issues from the active cycle.
3. Find the specific issue by `issue_id`.
4. If not found (issue no longer in active cycle or removed), release claim.
5. If found and still candidate-eligible:
   - Dispatch if slots are available.
   - Otherwise requeue with error `no available orchestrator slots`.
6. If found but no longer active, release claim.

### 8.5 Active Run Reconciliation

Reconciliation runs every tick and has three parts.

**Part A: Stall detection**

- For each running issue, compute `elapsed_ms` since last event or start.
- If `elapsed_ms > codex.stall_timeout_ms`, terminate the worker and queue a retry.
- If `stall_timeout_ms <= 0`, skip stall detection.

**Part B: Project and cycle membership check**

- For each running issue, verify it still belongs to the configured project AND the current active cycle.
- If the issue has been **moved to a different project**:
  - Terminate the worker immediately.
  - Preserve the workspace (the issue is not terminal, just out of scope).
  - Release the claim.
  - Log a warning: `"issue <identifier> moved to project <new_project>, terminating run"`.
- If the active cycle has changed and the issue is not in the new cycle:
  - Terminate the worker.
  - Clean workspace only if the issue state is terminal; otherwise, preserve it.
  - Release the claim.

**Part C: Tracker state refresh**

- Fetch current issue states for all running issue IDs.
- For each running issue:
  - If tracker state is terminal: terminate worker and clean workspace.
  - If tracker state is still active: update the in-memory issue snapshot.
  - If tracker state is neither active nor terminal: terminate worker without workspace cleanup.
- If state refresh fails, keep workers running and try again next tick.

### 8.6 Cycle Rollover Handling

When the orchestrator detects that the active cycle ID has changed:

1. Log the cycle transition (`previous_cycle_id -> new_cycle_id`).
2. For each running issue:
   - Check whether the issue is present in the new active cycle.
   - If not present, terminate the run and release the claim.
   - If present (issue carried over to the new cycle), continue the run.
3. For each retry entry:
   - If the retry's `cycle_id` does not match the new active cycle, cancel the timer and release the claim.
4. Update `state.current_cycle` to the new cycle entity.

### 8.7 Startup Terminal Workspace Cleanup

When the service starts:

1. Query Linear for issues in terminal states **for the configured project**.
2. For each returned issue identifier, remove the corresponding workspace directory.
3. If the fetch fails, log a warning and continue startup.

## 9. Workspace Management and Safety

### 9.1 Workspace Layout

- Workspace root: `workspace.root` (normalized path).
- Per-issue workspace path: `<workspace.root>/<sanitized_issue_identifier>`
- Workspaces are reused across runs for the same issue.

### 9.2 Workspace Creation and Reuse

1. Sanitize identifier to `workspace_key`.
2. Compute workspace path under workspace root.
3. Ensure the workspace path exists as a directory.
4. Mark `created_now=true` only if the directory was created during this call.
5. If `created_now=true`, run `after_create` hook if configured.

### 9.3 Workspace Hooks

Supported hooks:

- `hooks.after_create` — Runs only on new workspace creation. Failure is fatal.
- `hooks.before_run` — Runs before each agent attempt. Failure is fatal to the attempt.
- `hooks.after_run` — Runs after each agent attempt. Failure is logged and ignored.
- `hooks.before_remove` — Runs before workspace deletion. Failure is logged and ignored.

Execution contract:

- Execute in a local shell context with the workspace directory as `cwd`.
- Hook timeout uses `hooks.timeout_ms`; default: `60000 ms`.

### 9.4 Safety Invariants

**Invariant 1:** Run the coding agent only in the per-issue workspace path.

**Invariant 2:** Workspace path must stay inside workspace root (prefix check after normalization).

**Invariant 3:** Workspace key is sanitized — only `[A-Za-z0-9._-]` allowed.

## 10. Agent Runner Protocol (Coding Agent Integration)

### 10.1 Launch Contract

- Command: `codex.command`
- Invocation: `bash -lc <codex.command>`
- Working directory: workspace path
- Stdout/stderr: separate streams
- Framing: line-delimited protocol messages on stdout (JSON-RPC-like)

### 10.2 Session Startup Handshake

Reference: https://developers.openai.com/codex/app-server/

Messages sent in order:

```json
{"id":1,"method":"initialize","params":{"clientInfo":{"name":"conductor-cycle","version":"1.0"},"capabilities":{}}}
{"method":"initialized","params":{}}
{"id":2,"method":"thread/start","params":{"approvalPolicy":"<implementation-defined>","sandbox":"<implementation-defined>","cwd":"/abs/workspace"}}
{"id":3,"method":"turn/start","params":{"threadId":"<thread-id>","input":[{"type":"text","text":"<rendered prompt>"}],"cwd":"/abs/workspace","title":"ABC-123: Example [checkout-web] (Cycle #5)","approvalPolicy":"<implementation-defined>","sandboxPolicy":{"type":"<implementation-defined>"}}}
```

Note: The `title` field should include both the project slug and cycle context for operator visibility.

Session identifiers:

- `thread_id` from `thread/start` result.
- `turn_id` from `turn/start` result.
- `session_id = "<thread_id>-<turn_id>"`
- Reuse the same `thread_id` for continuation turns.

### 10.3 Streaming Turn Processing

Completion conditions:

- `turn/completed` -> success
- `turn/failed` -> failure
- `turn/cancelled` -> failure
- turn timeout -> failure
- subprocess exit -> failure

Line handling:

- Read protocol messages from stdout only.
- Buffer partial lines until newline.
- Stderr is not part of the protocol stream.

### 10.4 Emitted Runtime Events

Events emitted to the orchestrator callback:

- `session_started`
- `startup_failed`
- `turn_completed`
- `turn_failed`
- `turn_cancelled`
- `turn_ended_with_error`
- `turn_input_required`
- `approval_auto_approved`
- `unsupported_tool_call`
- `notification`
- `other_message`
- `malformed`

### 10.5 Approval, Tool Calls, and User Input Policy

Implementation-defined. Requirements:

- Document the chosen approval/sandbox posture.
- Approval and user-input-required events must not leave a run stalled indefinitely.
- Unsupported dynamic tool calls are rejected without stalling.

Optional `linear_graphql` extension:

- Purpose: execute raw GraphQL against Linear using configured Conductor auth.
- Same contract as the original spec (Section 10.5).

### 10.6 Timeouts and Error Mapping

- `codex.read_timeout_ms`: startup/sync request timeout
- `codex.turn_timeout_ms`: total turn stream timeout
- `codex.stall_timeout_ms`: enforced by orchestrator based on event inactivity

### 10.7 Agent Runner Contract

1. Create/reuse workspace for issue.
2. Build prompt from workflow template (with cycle context).
3. Start app-server session.
4. Forward app-server events to orchestrator.
5. On any error, fail the worker attempt.

## 11. Issue Tracker Integration Contract (Linear Project + Cycle Scoped)

### 11.1 Required Operations

An implementation must support these tracker adapter operations:

1. **`resolve_active_cycle(team_key)`**
   - Return the current active cycle for the given team.
   - Returns `null` if the team has no active cycle.
   - Returns error if the team does not exist.

2. **`fetch_candidate_issues(cycle_id, project_slug, active_states)`**
   - Return issues that are in the given cycle **AND** belong to the given project **AND** are in the specified active states.
   - This is the primary candidate source. Issues not satisfying **all three** criteria are never returned.
   - The project filter is enforced at the query level (not post-fetch) to minimize data transfer and prevent any leakage.

3. `fetch_issue_states_by_ids(issue_ids)`
   - Used for active-run reconciliation.
   - **Must return `project { slugId }` and `cycle { id }` for each issue** so the orchestrator can verify both project and cycle membership.

4. `fetch_issues_by_states(project_slug, state_names)`
   - Used for startup terminal cleanup.
   - **Scoped to the configured project** so that only workspaces for issues in this project are cleaned.

### 11.2 Query Semantics (Linear GraphQL)

**Resolving the active cycle:**

```graphql
query ActiveCycle($teamKey: String!) {
  team(key: $teamKey) {
    id
    activeCycle {
      id
      number
      name
      startsAt
      endsAt
    }
  }
}
```

Variable: `teamKey` maps to `tracker.team_key`.

**Fetching candidate issues (project + cycle intersection):**

This is the core dual-scoped query. It fetches issues from the active cycle and filters them to the configured project at the query level.

```graphql
query CycleProjectIssues(
  $cycleId: String!
  $projectSlug: String!
  $states: [String!]!
  $cursor: String
) {
  cycle(id: $cycleId) {
    issues(
      filter: {
        state: { name: { in: $states } }
        project: { slugId: { eq: $projectSlug } }
      }
      first: 50
      after: $cursor
    ) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        identifier
        title
        description
        priority
        url
        branchName
        createdAt
        updatedAt
        state { name }
        project { id slugId name }
        labels { nodes { name } }
        relations {
          nodes {
            type
            relatedIssue { id identifier state { name } }
          }
        }
        cycle { id number name }
      }
    }
  }
}
```

Variables:
- `cycleId` — resolved from `resolve_active_cycle(tracker.team_key)`.
- `projectSlug` — from `tracker.project_slug`.
- `states` — from `tracker.active_states`.

The `project: { slugId: { eq: $projectSlug } }` filter is **critical** — it ensures that only issues belonging to the configured project are returned, even if other projects' issues exist in the same cycle. This filter is applied at the API level, not post-fetch, to enforce hard project isolation.

**Issue state refresh by ID** (reconciliation):

```graphql
query IssueStates($ids: [ID!]!) {
  issues(filter: { id: { in: $ids } }) {
    nodes {
      id
      identifier
      state { name }
      project { slugId }
      cycle { id }
    }
  }
}
```

Both `project { slugId }` and `cycle { id }` fields in the reconciliation query are **critical** — they allow the orchestrator to detect whether an issue has been moved out of the configured project or the active cycle.

**Startup terminal cleanup:**

```graphql
query TerminalIssues($projectSlug: String!, $states: [String!]!, $cursor: String) {
  issues(
    filter: {
      state: { name: { in: $states } }
      project: { slugId: { eq: $projectSlug } }
    }
    first: 50
    after: $cursor
  ) {
    pageInfo { hasNextPage endCursor }
    nodes { id identifier }
  }
}
```

Terminal cleanup is scoped to the configured project so that workspaces for other projects' issues are never touched.

Pagination required: page size default `50`. Network timeout: `30000 ms`.

### 11.3 Normalization Rules

Same as base spec, with additions:

- `project_id` -> from `issue.project.id`
- `project_slug` -> from `issue.project.slugId`
- `cycle_id` -> from `issue.cycle.id`
- `cycle_name` -> from `issue.cycle.name` or `"Cycle #" + issue.cycle.number`
- `labels` -> lowercase strings
- `blocked_by` -> derived from inverse relations where relation type is `blocks`
- `priority` -> integer only (non-integers become null)

### 11.4 Error Handling Contract

Error categories:

- `unsupported_tracker_kind`
- `missing_tracker_api_key`
- `missing_tracker_team_key`
- `missing_tracker_project_slug`
- `team_not_found` — The configured `team_key` does not match any Linear team.
- `project_not_found` — The configured `project_slug` does not match any Linear project.
- `no_active_cycle` — The team has no current active cycle.
- `linear_api_request` (transport failures)
- `linear_api_status` (non-200 HTTP)
- `linear_graphql_errors`
- `linear_unknown_payload`
- `linear_missing_end_cursor`

Orchestrator behavior on tracker errors:

- Active cycle resolution failure: log and skip dispatch for this tick.
- No active cycle (with `require_cycle: true`): log warning and skip dispatch.
- Candidate fetch failure: log and skip dispatch.
- Running-state refresh failure: keep active workers running.
- Startup terminal cleanup failure: log warning and continue startup.

### 11.5 Tracker Writes (Important Boundary)

Conductor does not require first-class tracker write APIs. Ticket mutations are handled by the coding agent.

## 12. Prompt Construction and Context Assembly

### 12.1 Inputs

- `workflow.prompt_template`
- normalized `issue` object (including `project_id`, `project_slug`, `cycle_id`, `cycle_name`)
- `project` object (the configured project — slug, name)
- `cycle` object (the active cycle entity)
- optional `attempt` integer

### 12.2 Rendering Rules

- Render with strict variable and filter checking.
- Convert issue, project, and cycle object keys to strings for template compatibility.
- Preserve nested arrays/maps.

Example template usage:

```liquid
You are working on issue {{ issue.identifier }}: {{ issue.title }}

**Project:** {{ project.name }} (`{{ project.slug }}`)
**Cycle:** {{ cycle.number }} ({{ cycle.starts_at }} — {{ cycle.ends_at }})

IMPORTANT: You must only work on code and tasks related to the {{ project.name }} project. Do not modify or interact with resources belonging to other projects.

{% if issue.description %}
## Description
{{ issue.description }}
{% endif %}

{% if attempt %}
This is retry attempt #{{ attempt }}. Review prior work in the workspace before proceeding.
{% endif %}
```

### 12.3 Retry/Continuation Semantics

`attempt` is passed to the template so the workflow prompt may provide different instructions for first run vs. continuation vs. retry.

### 12.4 Failure Semantics

If prompt rendering fails, fail the run attempt immediately.

## 13. Logging, Status, and Observability

### 13.1 Logging Conventions

Required context fields for issue-related logs:

- `issue_id`
- `issue_identifier`
- **`project_slug`**
- **`cycle_id`**
- **`cycle_number`**

Required context for coding-agent session lifecycle logs:

- `session_id`

### 13.2 Logging Outputs and Sinks

Operators must be able to see startup/validation/dispatch failures without attaching a debugger. Implementations may write to one or more sinks.

### 13.3 Runtime Snapshot / Monitoring Interface (Optional but Recommended)

If exposed, should return:

- `project` (configured project — slug, name)
- `current_cycle` (active cycle entity — id, number, name, starts_at, ends_at)
- `running` (list of running session rows, each including `project_slug` and `cycle_id`)
- `retrying` (list of retry queue rows)
- `codex_totals` (input_tokens, output_tokens, total_tokens, seconds_running)
- `rate_limits`

### 13.4 Optional Human-Readable Status Surface

If present, it should display the **configured project** and **current active cycle** prominently and draw from orchestrator state only.

### 13.5 Session Metrics and Token Accounting

Same rules as base spec.

### 13.6 Optional HTTP Server Extension

If implemented:

- Enabled via CLI `--port` or `server.port` in front matter.
- Bind loopback by default.

#### 13.6.1 Dashboard (`/`)

Should depict: **configured project**, **current cycle info**, active sessions, retry delays, token consumption, runtime totals, recent events, health/error indicators.

#### 13.6.2 JSON REST API (`/api/v1/*`)

Minimum endpoints:

- `GET /api/v1/state`

  ```json
  {
    "generated_at": "2026-03-20T10:15:30Z",
    "project": {
      "slug": "checkout-web",
      "name": "Checkout Web"
    },
    "current_cycle": {
      "id": "cycle_abc",
      "number": 5,
      "name": "Sprint 5",
      "starts_at": "2026-03-17T00:00:00Z",
      "ends_at": "2026-03-31T00:00:00Z"
    },
    "counts": {
      "running": 2,
      "retrying": 1
    },
    "running": [
      {
        "issue_id": "abc123",
        "issue_identifier": "ENG-649",
        "project_slug": "checkout-web",
        "cycle_id": "cycle_abc",
        "state": "In Progress",
        "session_id": "thread-1-turn-1",
        "turn_count": 7,
        "last_event": "turn_completed",
        "last_message": "",
        "started_at": "2026-03-20T10:10:12Z",
        "last_event_at": "2026-03-20T10:14:59Z",
        "tokens": {
          "input_tokens": 1200,
          "output_tokens": 800,
          "total_tokens": 2000
        }
      }
    ],
    "retrying": [
      {
        "issue_id": "def456",
        "issue_identifier": "ENG-650",
        "cycle_id": "cycle_abc",
        "attempt": 3,
        "due_at": "2026-03-20T10:16:00Z",
        "error": "no available orchestrator slots"
      }
    ],
    "codex_totals": {
      "input_tokens": 5000,
      "output_tokens": 2400,
      "total_tokens": 7400,
      "seconds_running": 1834.2
    },
    "rate_limits": null
  }
  ```

- `GET /api/v1/<issue_identifier>` — Issue-specific runtime/debug details. Returns `404` if unknown.

- `POST /api/v1/refresh` — Queue an immediate poll + reconciliation cycle. Returns `202 Accepted`.

## 14. Failure Model and Recovery Strategy

### 14.1 Failure Classes

1. `Workflow/Config Failures` — Missing/invalid WORKFLOW.md, missing team_key, missing project_slug, missing API key.
2. `Cycle Resolution Failures` — Team not found, project not found, no active cycle, cycle API errors.
3. `Workspace Failures` — Directory creation, population, invalid path, hook timeout.
4. `Agent Session Failures` — Startup handshake, turn failure, timeout, user input request, stall.
5. `Tracker Failures` — API transport, non-200, GraphQL errors, malformed payloads.
6. `Observability Failures` — Snapshot timeout, dashboard render errors.

### 14.2 Recovery Behavior

- Cycle resolution failure: skip dispatch, keep reconciliation active.
- No active cycle: skip dispatch, log warning each tick. Resume automatically when a cycle becomes active.
- Dispatch validation failures: skip new dispatches, keep service alive.
- Worker failures: convert to retries with exponential backoff.
- Tracker candidate-fetch failures: skip this tick, try again next tick.
- Reconciliation state-refresh failures: keep current workers, retry next tick.
- Dashboard/log failures: do not crash the orchestrator.

### 14.3 Partial State Recovery (Restart)

After restart:

- No retry timers restored.
- No running sessions assumed recoverable.
- Recovery via: startup terminal workspace cleanup (project-scoped), fresh active cycle resolution, fresh project + cycle scoped polling, re-dispatching.

### 14.4 Operator Intervention Points

- Editing `WORKFLOW.md` (prompt and runtime settings, including changing `project_slug` or `team_key`).
- Changing issue states in Linear.
- **Moving issues in/out of the active cycle in Linear** — the orchestrator reacts automatically.
- **Moving issues between projects in Linear** — the orchestrator stops runs for issues that leave the configured project.
- Restarting the service for process recovery.

## 15. Security and Operational Safety

### 15.1 Trust Boundary Assumption

Implementation-defined. Implementations should document their trust posture clearly.

### 15.2 Project Isolation Safety

**Project isolation is enforced at multiple levels:**

1. **Query-level filtering**: The candidate issue GraphQL query includes `project: { slugId: { eq: $projectSlug } }`, so issues from other projects are never fetched.
2. **Reconciliation-level verification**: Every reconciliation tick verifies that running issues still belong to the configured project via `project { slugId }` in the state refresh query.
3. **Prompt-level guidance**: The rendered prompt includes the project context, instructing the agent to work only within the project's scope.

These layers ensure that even if a Linear issue is reassigned between projects mid-run, the orchestrator detects and terminates the run.

### 15.3 Filesystem Safety

- Workspace path must remain under configured workspace root.
- Coding-agent cwd must be the per-issue workspace path.
- Sanitized workspace directory names.

### 15.4 Secret Handling

- Support `$VAR` indirection.
- Do not log API tokens.
- Validate presence of secrets without printing them.

### 15.5 Hook Script Safety

Hooks are fully trusted configuration. Timeouts are required.

## 16. Reference Algorithms (Language-Agnostic)

### 16.1 Service Startup

```text
function start_service():
  configure_logging()
  start_observability_outputs()
  start_workflow_watch(on_change=reload_and_reapply_workflow)

  state = {
    poll_interval_ms: get_config_poll_interval_ms(),
    max_concurrent_agents: get_config_max_concurrent_agents(),
    current_cycle: null,
    running: {},
    claimed: set(),
    retry_attempts: {},
    completed: set(),
    codex_totals: {input_tokens: 0, output_tokens: 0, total_tokens: 0, seconds_running: 0},
    codex_rate_limits: null
  }

  validation = validate_dispatch_config()
  if validation is not ok:
    log_validation_error(validation)
    fail_startup(validation)

  startup_terminal_workspace_cleanup()
  schedule_tick(delay_ms=0)

  event_loop(state)
```

### 16.2 Poll-and-Dispatch Tick

```text
on_tick(state):
  // Step 1: Resolve the active cycle
  cycle_result = tracker.resolve_active_cycle(config.tracker.team_key)

  if cycle_result is error:
    log_cycle_resolution_error(cycle_result)
    state = reconcile_running_issues(state)  // still reconcile
    schedule_tick(state.poll_interval_ms)
    return state

  active_cycle = cycle_result.cycle

  if active_cycle is null and config.tracker.require_cycle:
    log_warning("no active cycle for team, skipping dispatch")
    state = reconcile_running_issues(state)
    schedule_tick(state.poll_interval_ms)
    return state

  // Step 2: Detect cycle rollover
  if state.current_cycle is not null
     and active_cycle is not null
     and state.current_cycle.id != active_cycle.id:
    state = handle_cycle_rollover(state, active_cycle)

  state.current_cycle = active_cycle

  // Step 3: Reconcile
  state = reconcile_running_issues(state)

  // Step 4: Validate config
  validation = validate_dispatch_config()
  if validation is not ok:
    log_validation_error(validation)
    notify_observers()
    schedule_tick(state.poll_interval_ms)
    return state

  // Step 5: Fetch candidates from cycle + project intersection
  issues = tracker.fetch_candidate_issues(active_cycle.id, config.tracker.project_slug, config.active_states)
  if issues failed:
    log_tracker_error()
    notify_observers()
    schedule_tick(state.poll_interval_ms)
    return state

  // Step 6: Dispatch
  for issue in sort_for_dispatch(issues):
    if no_available_slots(state):
      break

    if should_dispatch(issue, state):
      state = dispatch_issue(issue, state, attempt=null)

  notify_observers()
  schedule_tick(state.poll_interval_ms)
  return state
```

### 16.3 Cycle Rollover Handling

```text
function handle_cycle_rollover(state, new_cycle):
  log_info("cycle rollover: %old_cycle_id -> %new_cycle_id")

  // Fetch issues in the new cycle to check which running issues carry over
  new_cycle_issue_ids = tracker.fetch_issue_ids_in_cycle(new_cycle.id)

  for issue_id in keys(state.running):
    if issue_id not in new_cycle_issue_ids:
      state = terminate_running_issue(state, issue_id, cleanup_workspace=false)

  for issue_id in keys(state.retry_attempts):
    if issue_id not in new_cycle_issue_ids:
      cancel_retry_timer(state.retry_attempts[issue_id])
      state.retry_attempts.remove(issue_id)
      state.claimed.remove(issue_id)

  return state
```

### 16.4 Reconcile Active Runs

```text
function reconcile_running_issues(state):
  state = reconcile_stalled_runs(state)

  running_ids = keys(state.running)
  if running_ids is empty:
    return state

  refreshed = tracker.fetch_issue_states_by_ids(running_ids)
  if refreshed failed:
    log_debug("keep workers running")
    return state

  for issue in refreshed:
    if issue.state in terminal_states:
      state = terminate_running_issue(state, issue.id, cleanup_workspace=true)
    else if issue.state in active_states:
      // Check project membership — hard boundary
      if issue.project_slug != config.tracker.project_slug:
        log_warning("issue %issue.identifier moved to project %issue.project_slug, terminating")
        state = terminate_running_issue(state, issue.id, cleanup_workspace=false)
      // Check cycle membership
      else if state.current_cycle is not null and issue.cycle_id != state.current_cycle.id:
        state = terminate_running_issue(state, issue.id, cleanup_workspace=false)
      else:
        state.running[issue.id].issue = issue
    else:
      state = terminate_running_issue(state, issue.id, cleanup_workspace=false)

  return state
```

### 16.5 Dispatch One Issue

```text
function dispatch_issue(issue, state, attempt):
  worker = spawn_worker(
    fn -> run_agent_attempt(issue, state.current_cycle, attempt, parent_orchestrator_pid) end
  )

  if worker spawn failed:
    return schedule_retry(state, issue.id, next_attempt(attempt), {
      identifier: issue.identifier,
      cycle_id: state.current_cycle.id,
      error: "failed to spawn agent"
    })

  state.running[issue.id] = {
    worker_handle,
    monitor_handle,
    identifier: issue.identifier,
    issue,
    cycle_id: state.current_cycle.id,
    session_id: null,
    // ... remaining fields same as base spec
    started_at: now_utc()
  }

  state.claimed.add(issue.id)
  state.retry_attempts.remove(issue.id)
  return state
```

### 16.6 Worker Attempt

```text
function run_agent_attempt(issue, cycle, attempt, orchestrator_channel):
  workspace = workspace_manager.create_for_issue(issue.identifier)
  if workspace failed:
    fail_worker("workspace error")

  if run_hook("before_run", workspace.path) failed:
    fail_worker("before_run hook error")

  session = app_server.start_session(workspace=workspace.path)
  if session failed:
    run_hook_best_effort("after_run", workspace.path)
    fail_worker("agent session startup error")

  max_turns = config.agent.max_turns
  turn_number = 1

  while true:
    prompt = build_turn_prompt(workflow_template, issue, cycle, attempt, turn_number, max_turns)
    if prompt failed:
      app_server.stop_session(session)
      run_hook_best_effort("after_run", workspace.path)
      fail_worker("prompt error")

    turn_result = app_server.run_turn(
      session=session,
      prompt=prompt,
      issue=issue,
      on_message=(msg) -> send(orchestrator_channel, {codex_update, issue.id, msg})
    )

    if turn_result failed:
      app_server.stop_session(session)
      run_hook_best_effort("after_run", workspace.path)
      fail_worker("agent turn error")

    refreshed_issue = tracker.fetch_issue_states_by_ids([issue.id])
    if refreshed_issue failed:
      app_server.stop_session(session)
      run_hook_best_effort("after_run", workspace.path)
      fail_worker("issue state refresh error")

    issue = refreshed_issue[0] or issue

    if issue.state is not active:
      break

    // Check project membership — hard boundary
    if issue.project_slug != config.tracker.project_slug:
      break

    // Check if issue is still in the active cycle
    if issue.cycle_id != cycle.id:
      break

    if turn_number >= max_turns:
      break

    turn_number = turn_number + 1

  app_server.stop_session(session)
  run_hook_best_effort("after_run", workspace.path)

  exit_normal()
```

### 16.7 Retry Handling

```text
on_retry_timer(issue_id, state):
  retry_entry = state.retry_attempts.pop(issue_id)
  if missing:
    return state

  // Verify the active cycle still matches
  if state.current_cycle is null or retry_entry.cycle_id != state.current_cycle.id:
    state.claimed.remove(issue_id)
    return state

  candidates = tracker.fetch_candidate_issues(state.current_cycle.id, config.tracker.project_slug, config.active_states)
  if fetch failed:
    return schedule_retry(state, issue_id, retry_entry.attempt + 1, {
      identifier: retry_entry.identifier,
      cycle_id: retry_entry.cycle_id,
      error: "retry poll failed"
    })

  issue = find_by_id(candidates, issue_id)
  if issue is null:
    state.claimed.remove(issue_id)
    return state

  if available_slots(state) == 0:
    return schedule_retry(state, issue_id, retry_entry.attempt + 1, {
      identifier: issue.identifier,
      cycle_id: state.current_cycle.id,
      error: "no available orchestrator slots"
    })

  return dispatch_issue(issue, state, attempt=retry_entry.attempt)
```

## 17. Test and Validation Matrix

### 17.1 Workflow and Config Parsing

- Workflow file path precedence works correctly.
- Dynamic reload works.
- Invalid reload keeps last known good config.
- Missing `WORKFLOW.md` returns typed error.
- Invalid YAML returns typed error.
- Config defaults apply when optional values are missing.
- **`tracker.team_key` validation enforces non-empty string.**
- **`tracker.project_slug` validation enforces non-empty string.**
- **`tracker.require_cycle` defaults to `true`.**
- `tracker.api_key` `$VAR` resolution works.
- Prompt template renders `issue`, `project`, `cycle`, and `attempt`.
- Prompt rendering fails on unknown variables.

### 17.2 Workspace Manager and Safety

Same as base spec.

### 17.3 Issue Tracker Client — Project + Cycle Scoped

- **Active cycle resolution uses `team_key` to query the team.**
- **`resolve_active_cycle` returns null when team has no active cycle.**
- **`resolve_active_cycle` returns error when team does not exist.**
- **Candidate issue fetch queries by both cycle ID AND project slug (dual-scoped).**
- **Candidate issues not in the configured project are never returned, even if in the active cycle.**
- **Candidate issues not in the active cycle are never returned, even if in the configured project.**
- **Candidate issues are filtered by active states within the cycle + project intersection.**
- Pagination preserves order across multiple pages.
- Blockers are normalized from inverse relations.
- Labels are normalized to lowercase.
- **Issue state refresh includes `project { slugId }` and `cycle { id }` for membership verification.**
- Error mapping for request errors, non-200, GraphQL errors.
- **`project_not_found` error when `project_slug` does not match any Linear project.**

### 17.4 Orchestrator — Cycle-Aware Dispatch and Reconciliation

- **Active cycle is resolved on each tick before dispatch.**
- **Dispatch is skipped when no active cycle and `require_cycle` is true.**
- **Cycle rollover terminates runs for issues not in the new cycle.**
- **Cycle rollover cancels retry entries for issues not in the new cycle.**
- **Retry handling releases claims when the cycle has changed and the issue is no longer in it.**
- **Issue moved to a different project mid-run is detected during reconciliation and the run is terminated.**
- **Candidate fetch for a project with no issues in the active cycle returns empty (no dispatch).**
- Dispatch sort order is priority then oldest creation time.
- `Todo` issue with non-terminal blockers is not eligible.
- Active-state issue refresh updates running entry state.
- Terminal state stops running agent and cleans workspace.
- Non-active state stops running agent without workspace cleanup.
- Normal worker exit schedules continuation retry.
- Abnormal worker exit uses exponential backoff.
- Stall detection kills stalled sessions.

### 17.5 Coding-Agent App-Server Client

Same as base spec, with:

- **Turn title includes project and cycle context (e.g. `"ENG-123: Fix bug [checkout-web] (Cycle #5)"`).**

### 17.6 Observability

- **Logs include `project_slug`, `cycle_id`, and `cycle_number`.**
- **Snapshot API includes `project` and `current_cycle` entities.**
- Validation failures are operator-visible.
- Token/rate-limit aggregation is correct.

### 17.7 CLI and Host Lifecycle

Same as base spec.

### 17.8 Real Integration Profile (Recommended)

- **Real tracker smoke test should use a team with active cycles and a project with issues in that cycle.**
- **Test cycle rollover behavior with a team that has upcoming cycles.**
- **Test project isolation: create issues in the same cycle but different projects and verify only the configured project's issues are dispatched.**
- Verify hook execution and workflow path resolution.

## 18. Implementation Checklist (Definition of Done)

### 18.1 Required for Conformance

- Workflow path selection supports explicit runtime path and cwd default.
- `WORKFLOW.md` loader with YAML front matter + prompt body split.
- Typed config layer with defaults and `$` resolution.
- Dynamic `WORKFLOW.md` watch/reload/re-apply.
- **`tracker.team_key` config field — required, used for cycle resolution.**
- **`tracker.project_slug` config field — required, used for project-scoped filtering.**
- **`tracker.require_cycle` config field — default `true`.**
- **Active cycle resolution via Linear GraphQL on each poll tick.**
- **Cycle rollover detection and handling.**
- Polling orchestrator with single-authority mutable state.
- **Dual-scoped candidate issue fetch (project + cycle intersection).**
- Issue tracker client with state refresh + terminal fetch.
- Workspace manager with sanitized per-issue workspaces.
- Workspace lifecycle hooks.
- Coding-agent app-server subprocess client with JSON line protocol.
- Strict prompt rendering with `issue`, `project`, `cycle`, and `attempt` variables.
- Exponential retry queue with continuation retries.
- **Reconciliation that checks both project and cycle membership in addition to tracker state.**
- Workspace cleanup for terminal issues.
- Structured logs with `issue_id`, `issue_identifier`, `project_slug`, `cycle_id`, and `session_id`.

### 18.2 Recommended Extensions

- Optional HTTP server with project and cycle info in dashboard and API.
- Optional `linear_graphql` client-side tool extension.
- TODO: Persist retry queue across restarts.
- TODO: Multi-team support (multiple `team_key` values with independent cycle resolution).
- TODO: Multi-project support (multiple `project_slug` values for cross-project orchestration with per-project isolation).
- TODO: Add pluggable issue tracker adapters beyond Linear.

### 18.3 Operational Validation Before Production

- Run real integration profile with valid credentials, a team with active cycles, and a project with issues in that cycle.
- Verify cycle rollover behavior.
- Verify hook execution on target host OS.

---

## Appendix A. Cycle Behavior Edge Cases

### A.1 No Active Cycle

When `tracker.require_cycle` is `true` (default) and the team has no active cycle:

- Dispatch is blocked.
- Existing runs continue (they were dispatched from a prior cycle).
- Each tick logs a warning: `"no active cycle for team <team_key>, dispatch skipped"`.
- When a new cycle becomes active, dispatch resumes automatically on the next tick.

### A.2 Cycle Rollover During a Run

When a cycle ends and a new one begins while runs are in progress:

- The orchestrator detects the cycle change on the next poll tick.
- Issues that exist in both the old and new cycle (carried over) continue running.
- Issues not in the new cycle are stopped and their claims released.
- Workspaces are preserved (not cleaned) unless the issue is in a terminal state.

### A.3 Issue Removed from Cycle Mid-Run

When an operator or automation removes an issue from the active cycle while it is running:

- The reconciliation state refresh (Part B + project/cycle membership check) detects the change.
- The run is terminated.
- The claim is released.
- The workspace is preserved.

### A.4 Issue Moved to a Different Project Mid-Run

When an operator or automation moves an issue to a different project while it is running:

- The reconciliation state refresh (Part B) detects that `issue.project.slugId` no longer matches `tracker.project_slug`.
- The run is terminated immediately.
- The claim is released.
- The workspace is preserved.
- A warning is logged: `"issue <identifier> moved to project <new_project>, terminating run"`.
- The issue will not be re-dispatched because it no longer satisfies the project filter.

### A.6 Empty Cycle or No Project Issues in Cycle

When the active cycle contains zero issues in active states for the configured project:

- The orchestrator resolves the cycle successfully.
- Candidate fetch returns an empty list (the dual-scoped query finds no matches).
- No dispatch occurs.
- This is a normal operating state, not an error.

### A.7 Project Has Issues in Cycle but None in Active States

When the project has issues in the active cycle but none of them are in active states (e.g. all are `Done` or `In Review`):

- Candidate fetch returns an empty list.
- No dispatch occurs.
- This is a normal operating state.

## Appendix B. Migration from Original Conductor Spec

Teams migrating from the original Conductor spec (which used only `project_slug`) should:

1. **Keep `tracker.project_slug`** in `WORKFLOW.md` — it is still required and still scopes issues by project.
2. **Add `tracker.team_key`** — this is the new required field for cycle resolution.
3. Ensure the Linear team has Cycles enabled.
4. Ensure issues intended for automation are assigned to both the configured project AND the current active cycle.
5. Add `project` and `cycle` template variable usage to prompts if project/cycle context is desired.
6. Test cycle rollover behavior in a staging environment before production deployment.
7. Verify that issues in the same cycle but different projects are **not** dispatched by this instance.

---

## Appendix C. SSH Worker Extension (Optional)

Same as the base spec Appendix A, with the addition that:

- Remote workers receive the `cycle_id` as part of their dispatch context.
- Cycle rollover handling applies equally to remote and local workers.

---

*End of Conductor Service Specification — Linear Project + Cycle Edition*

