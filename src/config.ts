// ============================================================
// Conductor TypeScript – Config Layer
// ============================================================

import os from "node:os";
import path from "node:path";
import type {
  WorkflowDefinition,
  ServiceConfig,
  ConfigValidationError,
} from "./types.js";

// --------------- Environment variable resolution ---------------

/**
 * Resolve a value that may be a `$VAR_NAME` env var reference.
 * If it starts with $, look up the env var. Return empty string if missing.
 */
function resolveEnvVar(value: unknown): string {
  if (typeof value !== "string") return "";
  if (value.startsWith("$")) {
    const varName = value.slice(1);
    return process.env[varName] ?? "";
  }
  return value;
}

function resolveEnvPath(value: unknown): string {
  const resolved = resolveEnvVar(value);
  if (!resolved) return "";
  // Expand ~ to home directory
  if (resolved.startsWith("~/") || resolved === "~") {
    return path.join(os.homedir(), resolved.slice(1));
  }
  return path.resolve(resolved);
}

function toInteger(value: unknown, fallback: number): number {
  if (value === null || value === undefined) return fallback;
  const n = Number(value);
  if (Number.isInteger(n) && n > 0) return n;
  return fallback;
}

function toBoolean(value: unknown, fallback: boolean): boolean {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return fallback;
}

function toStringArray(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return fallback;
  return value.filter((v) => typeof v === "string") as string[];
}

function toStringMap(value: unknown): Record<string, number> {
  if (value === null || value === undefined || typeof value !== "object")
    return {};
  const result: Record<string, number> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const n = Number(v);
    if (typeof k === "string" && Number.isInteger(n) && n > 0) {
      result[k.toLowerCase()] = n;
    }
  }
  return result;
}

function getString(
  obj: Record<string, unknown>,
  key: string,
  fallback: string
): string {
  const v = obj[key];
  if (typeof v === "string" && v.length > 0) return v;
  return fallback;
}

// --------------- Config parsing ---------------

const DEFAULT_ACTIVE_STATES = ["Todo", "In Progress"];
const DEFAULT_TERMINAL_STATES = [
  "Closed",
  "Cancelled",
  "Canceled",
  "Duplicate",
  "Done",
];
const DEFAULT_WORKSPACE_ROOT = path.join(
  os.tmpdir(),
  "conductor_workspaces"
);

export function parseConfig(workflow: WorkflowDefinition): ServiceConfig {
  const raw = workflow.config;

  // tracker section
  const trackerRaw =
    raw["tracker"] && typeof raw["tracker"] === "object"
      ? (raw["tracker"] as Record<string, unknown>)
      : {};

  const apiKeyRaw = trackerRaw["api_key"] ?? process.env["LINEAR_API_KEY"] ?? "";
  const apiKey = resolveEnvVar(apiKeyRaw) || resolveEnvVar("$LINEAR_API_KEY");

  // workspace section
  const workspaceRaw =
    raw["workspace"] && typeof raw["workspace"] === "object"
      ? (raw["workspace"] as Record<string, unknown>)
      : {};

  const workspaceRootRaw = workspaceRaw["root"];
  let workspaceRoot: string;
  if (workspaceRootRaw) {
    workspaceRoot = resolveEnvPath(workspaceRootRaw) || DEFAULT_WORKSPACE_ROOT;
  } else {
    workspaceRoot = DEFAULT_WORKSPACE_ROOT;
  }

  // polling section
  const pollingRaw =
    raw["polling"] && typeof raw["polling"] === "object"
      ? (raw["polling"] as Record<string, unknown>)
      : {};

  // hooks section
  const hooksRaw =
    raw["hooks"] && typeof raw["hooks"] === "object"
      ? (raw["hooks"] as Record<string, unknown>)
      : {};

  // agent section
  const agentRaw =
    raw["agent"] && typeof raw["agent"] === "object"
      ? (raw["agent"] as Record<string, unknown>)
      : {};

  // codex section
  const codexRaw =
    raw["codex"] && typeof raw["codex"] === "object"
      ? (raw["codex"] as Record<string, unknown>)
      : {};

  // server section
  const serverRaw =
    raw["server"] && typeof raw["server"] === "object"
      ? (raw["server"] as Record<string, unknown>)
      : {};

  const serverPort = serverRaw["port"]
    ? toInteger(serverRaw["port"], -1)
    : null;

  return {
    tracker: {
      kind: getString(trackerRaw, "kind", ""),
      endpoint: getString(
        trackerRaw,
        "endpoint",
        "https://api.linear.app/graphql"
      ),
      api_key:
        apiKey ||
        (typeof trackerRaw["api_key"] === "string" &&
        trackerRaw["api_key"].startsWith("$")
          ? ""
          : typeof trackerRaw["api_key"] === "string"
          ? trackerRaw["api_key"]
          : ""),
      team_key: getString(trackerRaw, "team_key", ""),
      project_slug: getString(trackerRaw, "project_slug", ""),
      require_cycle: toBoolean(trackerRaw["require_cycle"], true),
      active_states: toStringArray(
        trackerRaw["active_states"],
        DEFAULT_ACTIVE_STATES
      ),
      terminal_states: toStringArray(
        trackerRaw["terminal_states"],
        DEFAULT_TERMINAL_STATES
      ),
    },
    polling: {
      interval_ms: toInteger(pollingRaw["interval_ms"], 30000),
    },
    workspace: {
      root: workspaceRoot,
    },
    hooks: {
      after_create:
        typeof hooksRaw["after_create"] === "string"
          ? hooksRaw["after_create"]
          : null,
      before_run:
        typeof hooksRaw["before_run"] === "string"
          ? hooksRaw["before_run"]
          : null,
      after_run:
        typeof hooksRaw["after_run"] === "string"
          ? hooksRaw["after_run"]
          : null,
      before_remove:
        typeof hooksRaw["before_remove"] === "string"
          ? hooksRaw["before_remove"]
          : null,
      timeout_ms: toInteger(hooksRaw["timeout_ms"], 60000),
    },
    agent: {
      max_concurrent_agents: toInteger(agentRaw["max_concurrent_agents"], 10),
      max_turns: toInteger(agentRaw["max_turns"], 20),
      max_retry_backoff_ms: toInteger(
        agentRaw["max_retry_backoff_ms"],
        300000
      ),
      max_concurrent_agents_by_state: toStringMap(
        agentRaw["max_concurrent_agents_by_state"]
      ),
    },
    codex: {
      command: getString(codexRaw, "command", "codex app-server"),
      approval_policy: getString(codexRaw, "approval_policy", "auto"),
      thread_sandbox: getString(codexRaw, "thread_sandbox", "none"),
      turn_sandbox_policy: getString(
        codexRaw,
        "turn_sandbox_policy",
        "none"
      ),
      turn_timeout_ms: toInteger(codexRaw["turn_timeout_ms"], 3600000),
      read_timeout_ms: toInteger(codexRaw["read_timeout_ms"], 5000),
      stall_timeout_ms: toInteger(codexRaw["stall_timeout_ms"], 300000),
    },
    server: {
      port: serverPort && serverPort > 0 ? serverPort : null,
    },
  };
}

// --------------- Startup Validation ---------------

export function validateStartupConfig(
  config: ServiceConfig
): ConfigValidationError[] {
  const errors: ConfigValidationError[] = [];

  if (!config.tracker.kind) {
    errors.push({
      field: "tracker.kind",
      message: "tracker.kind is required (supported: linear)",
    });
  } else if (config.tracker.kind !== "linear") {
    errors.push({
      field: "tracker.kind",
      message: `Unsupported tracker kind: ${config.tracker.kind}. Only 'linear' is supported.`,
    });
  }

  if (!config.tracker.api_key) {
    errors.push({
      field: "tracker.api_key",
      message:
        "tracker.api_key is required (set directly or via $LINEAR_API_KEY)",
    });
  }

  if (!config.tracker.team_key) {
    errors.push({
      field: "tracker.team_key",
      message: "tracker.team_key is required for cycle resolution",
    });
  }

  if (!config.tracker.project_slug) {
    errors.push({
      field: "tracker.project_slug",
      message: "tracker.project_slug is required for project-scoped dispatch",
    });
  }

  if (!config.codex.command) {
    errors.push({
      field: "codex.command",
      message: "codex.command is required",
    });
  }

  return errors;
}

// --------------- Per-tick Validation ---------------

export function validatePerTickConfig(
  config: ServiceConfig
): ConfigValidationError[] {
  const errors: ConfigValidationError[] = [];

  if (!config.tracker.api_key) {
    errors.push({
      field: "tracker.api_key",
      message: "tracker.api_key is missing",
    });
  }

  if (!config.tracker.team_key) {
    errors.push({
      field: "tracker.team_key",
      message: "tracker.team_key is missing",
    });
  }

  if (!config.tracker.project_slug) {
    errors.push({
      field: "tracker.project_slug",
      message: "tracker.project_slug is missing",
    });
  }

  return errors;
}
