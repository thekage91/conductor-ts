import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { parseConfig, validateStartupConfig, validatePerTickConfig } from "../config.js";
import type { WorkflowDefinition, ServiceConfig } from "../types.js";

function makeWorkflow(config: Record<string, unknown> = {}, prompt = ""): WorkflowDefinition {
  return { config, prompt_template: prompt };
}

function makeValidConfig(): ServiceConfig {
  return parseConfig(
    makeWorkflow({
      tracker: {
        kind: "linear",
        api_key: "lin_test_abc",
        team_key: "ENG",
        project_slug: "my-project",
      },
      codex: { command: "codex app-server" },
    })
  );
}

// --------------- parseConfig: defaults ---------------

describe("parseConfig defaults", () => {
  it("sets default active_states", () => {
    const config = parseConfig(makeWorkflow());
    assert.deepEqual(config.tracker.active_states, ["Todo", "In Progress"]);
  });

  it("sets default terminal_states including Done and Cancelled", () => {
    const config = parseConfig(makeWorkflow());
    assert.ok(config.tracker.terminal_states.includes("Done"));
    assert.ok(config.tracker.terminal_states.includes("Cancelled"));
    assert.ok(config.tracker.terminal_states.includes("Closed"));
    assert.ok(config.tracker.terminal_states.includes("Duplicate"));
  });

  it("sets default poll interval 30000ms", () => {
    const config = parseConfig(makeWorkflow());
    assert.equal(config.polling.interval_ms, 30000);
  });

  it("sets default max_concurrent_agents 10", () => {
    const config = parseConfig(makeWorkflow());
    assert.equal(config.agent.max_concurrent_agents, 10);
  });

  it("sets default max_turns 20", () => {
    const config = parseConfig(makeWorkflow());
    assert.equal(config.agent.max_turns, 20);
  });

  it("sets default max_retry_backoff_ms 300000", () => {
    const config = parseConfig(makeWorkflow());
    assert.equal(config.agent.max_retry_backoff_ms, 300000);
  });

  it("sets default codex command", () => {
    const config = parseConfig(makeWorkflow());
    assert.equal(config.codex.command, "codex app-server");
  });

  it("sets default require_cycle true", () => {
    const config = parseConfig(makeWorkflow());
    assert.equal(config.tracker.require_cycle, true);
  });

  it("sets default hooks timeout 60000ms", () => {
    const config = parseConfig(makeWorkflow());
    assert.equal(config.hooks.timeout_ms, 60000);
  });

  it("sets default stall_timeout_ms 300000", () => {
    const config = parseConfig(makeWorkflow());
    assert.equal(config.codex.stall_timeout_ms, 300000);
  });

  it("sets default server port null", () => {
    const config = parseConfig(makeWorkflow());
    assert.equal(config.server.port, null);
  });

  it("sets workspace root under system temp", () => {
    const config = parseConfig(makeWorkflow());
    assert.ok(config.workspace.root.startsWith(os.tmpdir()));
    assert.ok(config.workspace.root.includes("conductor_workspaces"));
  });

  it("sets default endpoint to linear.app", () => {
    const config = parseConfig(makeWorkflow());
    assert.equal(config.tracker.endpoint, "https://api.linear.app/graphql");
  });

  it("sets empty max_concurrent_agents_by_state by default", () => {
    const config = parseConfig(makeWorkflow());
    assert.deepEqual(config.agent.max_concurrent_agents_by_state, {});
  });
});

// --------------- parseConfig: explicit values ---------------

describe("parseConfig with explicit values", () => {
  it("reads tracker fields", () => {
    const config = parseConfig(
      makeWorkflow({
        tracker: {
          kind: "linear",
          team_key: "PLAT",
          project_slug: "checkout-web",
          api_key: "lin_abc123",
          endpoint: "https://custom.endpoint/graphql",
        },
      })
    );
    assert.equal(config.tracker.kind, "linear");
    assert.equal(config.tracker.team_key, "PLAT");
    assert.equal(config.tracker.project_slug, "checkout-web");
    assert.equal(config.tracker.api_key, "lin_abc123");
    assert.equal(config.tracker.endpoint, "https://custom.endpoint/graphql");
  });

  it("resolves $VAR_NAME api_key from environment", () => {
    process.env["CONDUCTOR_TEST_API_KEY"] = "lin_from_env";
    try {
      const config = parseConfig(makeWorkflow({ tracker: { api_key: "$CONDUCTOR_TEST_API_KEY" } }));
      assert.equal(config.tracker.api_key, "lin_from_env");
    } finally {
      delete process.env["CONDUCTOR_TEST_API_KEY"];
    }
  });

  it("treats missing $VAR as empty string", () => {
    delete process.env["CONDUCTOR_NONEXISTENT_XYZ"];
    const config = parseConfig(makeWorkflow({ tracker: { api_key: "$CONDUCTOR_NONEXISTENT_XYZ" } }));
    assert.equal(config.tracker.api_key, "");
  });

  it("reads custom poll interval", () => {
    const config = parseConfig(makeWorkflow({ polling: { interval_ms: 60000 } }));
    assert.equal(config.polling.interval_ms, 60000);
  });

  it("falls back to default for non-integer poll interval", () => {
    const config = parseConfig(makeWorkflow({ polling: { interval_ms: "not-a-number" } }));
    assert.equal(config.polling.interval_ms, 30000);
  });

  it("reads require_cycle false", () => {
    const config = parseConfig(makeWorkflow({ tracker: { require_cycle: false } }));
    assert.equal(config.tracker.require_cycle, false);
  });

  it("reads custom active_states", () => {
    const config = parseConfig(
      makeWorkflow({ tracker: { active_states: ["In Progress", "In Review"] } })
    );
    assert.deepEqual(config.tracker.active_states, ["In Progress", "In Review"]);
  });

  it("reads max_concurrent_agents_by_state with lowercased keys", () => {
    const config = parseConfig(
      makeWorkflow({
        agent: { max_concurrent_agents_by_state: { Todo: 2, "In Progress": 3 } },
      })
    );
    assert.equal(config.agent.max_concurrent_agents_by_state["todo"], 2);
    assert.equal(config.agent.max_concurrent_agents_by_state["in progress"], 3);
  });

  it("ignores non-positive-integer values in max_concurrent_agents_by_state", () => {
    const config = parseConfig(
      makeWorkflow({
        agent: { max_concurrent_agents_by_state: { todo: 0, inprogress: "abc", done: 5 } },
      })
    );
    assert.equal(config.agent.max_concurrent_agents_by_state["todo"], undefined);
    assert.equal(config.agent.max_concurrent_agents_by_state["inprogress"], undefined);
    assert.equal(config.agent.max_concurrent_agents_by_state["done"], 5);
  });

  it("reads server port", () => {
    const config = parseConfig(makeWorkflow({ server: { port: 8080 } }));
    assert.equal(config.server.port, 8080);
  });

  it("expands ~ in workspace root", () => {
    const config = parseConfig(makeWorkflow({ workspace: { root: "~/workspaces/test" } }));
    assert.ok(config.workspace.root.startsWith(os.homedir()));
    assert.ok(config.workspace.root.endsWith("workspaces/test"));
  });

  it("resolves absolute workspace root path", () => {
    const config = parseConfig(makeWorkflow({ workspace: { root: "/abs/path/workspaces" } }));
    assert.equal(config.workspace.root, path.resolve("/abs/path/workspaces"));
  });

  it("reads hooks scripts", () => {
    const config = parseConfig(
      makeWorkflow({ hooks: { after_create: "echo hello", before_run: "git pull" } })
    );
    assert.equal(config.hooks.after_create, "echo hello");
    assert.equal(config.hooks.before_run, "git pull");
    assert.equal(config.hooks.after_run, null);
  });

  it("reads custom turn_timeout_ms", () => {
    const config = parseConfig(makeWorkflow({ codex: { turn_timeout_ms: 7200000 } }));
    assert.equal(config.codex.turn_timeout_ms, 7200000);
  });
});

// --------------- validateStartupConfig ---------------

describe("validateStartupConfig", () => {
  it("returns no errors for valid config", () => {
    const errors = validateStartupConfig(makeValidConfig());
    assert.equal(errors.length, 0);
  });

  it("returns error when tracker.kind is missing", () => {
    const config = makeValidConfig();
    config.tracker.kind = "";
    const errors = validateStartupConfig(config);
    assert.ok(errors.some((e) => e.field === "tracker.kind"));
  });

  it("returns error when tracker.kind is unsupported", () => {
    const config = makeValidConfig();
    config.tracker.kind = "github";
    const errors = validateStartupConfig(config);
    assert.ok(errors.some((e) => e.field === "tracker.kind"));
  });

  it("returns error when tracker.api_key is missing", () => {
    const config = makeValidConfig();
    config.tracker.api_key = "";
    const errors = validateStartupConfig(config);
    assert.ok(errors.some((e) => e.field === "tracker.api_key"));
  });

  it("returns error when tracker.team_key is missing", () => {
    const config = makeValidConfig();
    config.tracker.team_key = "";
    const errors = validateStartupConfig(config);
    assert.ok(errors.some((e) => e.field === "tracker.team_key"));
  });

  it("returns error when tracker.project_slug is missing", () => {
    const config = makeValidConfig();
    config.tracker.project_slug = "";
    const errors = validateStartupConfig(config);
    assert.ok(errors.some((e) => e.field === "tracker.project_slug"));
  });

  it("returns error when codex.command is missing", () => {
    const config = makeValidConfig();
    config.codex.command = "";
    const errors = validateStartupConfig(config);
    assert.ok(errors.some((e) => e.field === "codex.command"));
  });

  it("returns all errors when multiple fields are missing", () => {
    const config = makeValidConfig();
    config.tracker.api_key = "";
    config.tracker.team_key = "";
    config.tracker.project_slug = "";
    const errors = validateStartupConfig(config);
    assert.ok(errors.length >= 3);
  });
});

// --------------- validatePerTickConfig ---------------

describe("validatePerTickConfig", () => {
  it("returns no errors for valid config", () => {
    const errors = validatePerTickConfig(makeValidConfig());
    assert.equal(errors.length, 0);
  });

  it("returns error for missing api_key", () => {
    const config = makeValidConfig();
    config.tracker.api_key = "";
    const errors = validatePerTickConfig(config);
    assert.ok(errors.some((e) => e.field === "tracker.api_key"));
  });

  it("returns error for missing team_key", () => {
    const config = makeValidConfig();
    config.tracker.team_key = "";
    const errors = validatePerTickConfig(config);
    assert.ok(errors.some((e) => e.field === "tracker.team_key"));
  });

  it("returns error for missing project_slug", () => {
    const config = makeValidConfig();
    config.tracker.project_slug = "";
    const errors = validatePerTickConfig(config);
    assert.ok(errors.some((e) => e.field === "tracker.project_slug"));
  });
});
