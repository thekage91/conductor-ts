---
tracker:
  kind: linear
  endpoint: https://api.linear.app/graphql
  # API key: use $LINEAR_API_KEY to read from environment variable (recommended)
  api_key: $LINEAR_API_KEY
  # team_key: your Linear team key (e.g. "ENG", "PLAT", "ACME")
  team_key: ENG
  # project_slug: the slugId of your Linear project (e.g. "checkout-web")
  project_slug: my-project
  # require_cycle: block dispatch when no active cycle (default: true)
  require_cycle: true
  # active_states: issue states that are eligible for dispatch
  active_states:
    - Todo
    - In Progress
  # terminal_states: issue states that cause workspace cleanup
  terminal_states:
    - Closed
    - Cancelled
    - Canceled
    - Duplicate
    - Done

polling:
  # interval_ms: how often to poll Linear for new work (default: 30000)
  interval_ms: 30000

workspace:
  # root: directory where per-issue workspaces are created
  # Use $VAR_NAME to read from environment variable
  # Default: <system-temp>/conductor_workspaces
  root: $CONDUCTOR_WORKSPACE_ROOT
  # Or specify a literal path:
  # root: /home/user/workspaces/my-project

hooks:
  # after_create: shell script run once when a new workspace is created
  # Failure is fatal (prevents dispatch)
  after_create: |
    #!/bin/bash
    set -e
    echo "Setting up workspace at $PWD"
    git clone git@github.com:my-org/my-repo.git .
    npm install

  # before_run: shell script run before each agent attempt
  # Failure is fatal to the attempt
  before_run: |
    #!/bin/bash
    set -e
    git fetch origin
    git checkout main
    git pull origin main

  # after_run: shell script run after each agent attempt
  # Failure is logged and ignored
  after_run: |
    #!/bin/bash
    echo "Agent attempt finished"

  # before_remove: shell script run before workspace cleanup
  # Failure is logged and ignored
  before_remove: |
    #!/bin/bash
    echo "Removing workspace"

  # timeout_ms: timeout for each hook execution (default: 60000)
  timeout_ms: 60000

agent:
  # max_concurrent_agents: global concurrency limit (default: 10)
  max_concurrent_agents: 3
  # max_turns: maximum turns per agent session (default: 20)
  max_turns: 20
  # max_retry_backoff_ms: maximum backoff for failure retries (default: 300000 = 5m)
  max_retry_backoff_ms: 300000
  # max_concurrent_agents_by_state: per-state concurrency limits
  # State keys are matched case-insensitively
  max_concurrent_agents_by_state:
    todo: 2
    in progress: 3

codex:
  # command: the codex app-server command to run (default: "codex app-server")
  command: codex app-server
  # turn_timeout_ms: max time for a single turn (default: 3600000 = 1h)
  turn_timeout_ms: 3600000
  # read_timeout_ms: timeout for startup handshake (default: 5000)
  read_timeout_ms: 5000
  # stall_timeout_ms: kill agent if no events for this long (default: 300000 = 5m)
  stall_timeout_ms: 300000

server:
  # port: HTTP server port (can also be set with --port CLI flag)
  port: 3000
---

You are an autonomous coding agent working on issue {{ issue.identifier }}: **{{ issue.title }}**

**Project:** {{ project.name }} (`{{ project.slug }}`)
**Cycle:** #{{ cycle.number }}{% if cycle.name %} — {{ cycle.name }}{% endif %} ({{ cycle.starts_at | slice: 0, 10 }} → {{ cycle.ends_at | slice: 0, 10 }})
**Current state:** {{ issue.state }}
**Priority:** {{ issue.priority }}

IMPORTANT: You must only work on code and tasks related to the **{{ project.name }}** project (`{{ project.slug }}`). Do not modify or interact with resources belonging to other projects.

{% if issue.description %}
## Issue Description

{{ issue.description }}
{% endif %}

{% if issue.labels.size > 0 %}
**Labels:** {{ issue.labels | join: ", " }}
{% endif %}

{% if issue.blocked_by.size > 0 %}
**Blocked by:**
{% for blocker in issue.blocked_by %}
- {{ blocker.identifier }} ({{ blocker.state }})
{% endfor %}
{% endif %}

{% if attempt %}
---

**This is retry attempt #{{ attempt }}.**

Please review any prior work in the workspace before proceeding. Check:
- `git log` to see previous commits
- `git status` to see current state
- Any open pull requests or branches

Continue from where the previous attempt left off.
{% endif %}

## Instructions

1. Review the issue description carefully.
2. Make the necessary code changes to resolve the issue.
3. Write or update tests as appropriate.
4. Commit your changes with a descriptive message referencing the issue (e.g., `fixes {{ issue.identifier }}: {{ issue.title }}`).
5. Create or update a pull request if needed.
6. Update the issue state in Linear when complete (e.g., move to "In Review" or "Done").

Work autonomously. Use available tools to read files, make changes, run tests, and interact with git. Do not ask for confirmation unless truly necessary.
