// ============================================================
// Conductor TypeScript – Fastify HTTP Server + SSE
// ============================================================

import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyCors from "@fastify/cors";
import type { Logger } from "pino";
import type { OrchestratorState, ServiceConfig } from "./types.js";
import type { Orchestrator } from "./orchestrator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --------------- Log Buffer for SSE ---------------

interface LogLine {
  level: string;
  time: number;
  msg: string;
  [key: string]: unknown;
}

export class LogBuffer {
  private lines: LogLine[] = [];
  private maxLines: number;
  private listeners: Set<(line: LogLine) => void> = new Set();

  constructor(maxLines = 500) {
    this.maxLines = maxLines;
  }

  push(line: LogLine): void {
    this.lines.push(line);
    if (this.lines.length > this.maxLines) {
      this.lines.shift();
    }
    for (const listener of this.listeners) {
      try {
        listener(line);
      } catch {
        // ignore listener errors
      }
    }
  }

  getRecent(): LogLine[] {
    return [...this.lines];
  }

  subscribe(listener: (line: LogLine) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

// --------------- State Serialization ---------------

function serializeState(state: OrchestratorState, config: ServiceConfig): unknown {
  const running = Array.from(state.running.values()).map((entry) => ({
    issue_id: entry.issue_id,
    issue_identifier: entry.issue_identifier,
    project_slug: entry.issue.project_slug ?? config.tracker.project_slug,
    cycle_id: entry.cycle_id,
    state: entry.issue.state,
    phase: entry.phase,
    session_id: entry.session?.session_id ?? null,
    turn_count: entry.session?.turn_count ?? 0,
    last_event: entry.session?.last_codex_event ?? null,
    last_message: entry.session
      ? JSON.stringify(entry.session.last_codex_message).slice(0, 200)
      : "",
    started_at: entry.started_at,
    last_event_at: entry.session?.last_codex_timestamp ?? null,
    tokens: {
      input_tokens: entry.session?.codex_input_tokens ?? 0,
      output_tokens: entry.session?.codex_output_tokens ?? 0,
      total_tokens: entry.session?.codex_total_tokens ?? 0,
    },
  }));

  const retrying = Array.from(state.retry_attempts.values()).map((retry) => ({
    issue_id: retry.issue_id,
    issue_identifier: retry.identifier,
    cycle_id: retry.cycle_id,
    attempt: retry.attempt,
    due_at: new Date(retry.due_at_ms).toISOString(),
    error: retry.error,
  }));

  return {
    generated_at: new Date().toISOString(),
    project: {
      slug: config.tracker.project_slug,
      name: config.tracker.project_slug,
    },
    current_cycle: state.current_cycle,
    counts: {
      running: state.running.size,
      retrying: state.retry_attempts.size,
    },
    running,
    retrying,
    codex_totals: state.codex_totals,
    rate_limits: state.codex_rate_limits,
  };
}

// --------------- Server ---------------

export async function createServer(
  orchestrator: Orchestrator,
  config: ServiceConfig,
  logger: Logger,
  logBuffer: LogBuffer,
  port: number,
  devMode = false
): Promise<{ start: () => Promise<void>; stop: () => Promise<void> }> {
  const fastify = Fastify({
    logger: false, // We use our own pino logger
    trustProxy: true,
  });

  await fastify.register(fastifyCors, {
    origin: true,
  });

  // --------------- SSE helper ---------------

  type SSEReply = typeof fastify.server extends infer S
    ? S extends { on: (...args: unknown[]) => unknown }
      ? unknown
      : never
    : never;

  // --------------- API Routes ---------------

  // GET /api/v1/state
  fastify.get("/api/v1/state", async (_req, reply) => {
    const state = orchestrator.getState();
    const body = serializeState(state, config);
    reply.header("Content-Type", "application/json");
    return body;
  });

  // GET /api/v1/:issueIdentifier
  fastify.get<{ Params: { issueIdentifier: string } }>(
    "/api/v1/:issueIdentifier",
    async (req, reply) => {
      const { issueIdentifier } = req.params;
      const state = orchestrator.getState();

      // Search by identifier
      for (const entry of state.running.values()) {
        if (
          entry.issue_identifier.toLowerCase() ===
          issueIdentifier.toLowerCase()
        ) {
          return {
            issue_id: entry.issue_id,
            issue_identifier: entry.issue_identifier,
            project_slug: entry.issue.project_slug ?? config.tracker.project_slug,
            cycle_id: entry.cycle_id,
            state: entry.issue.state,
            phase: entry.phase,
            attempt: entry.attempt,
            started_at: entry.started_at,
            session: entry.session,
            workspace_path: entry.workspace_path,
          };
        }
      }

      for (const retry of state.retry_attempts.values()) {
        if (
          retry.identifier.toLowerCase() === issueIdentifier.toLowerCase()
        ) {
          return {
            issue_id: retry.issue_id,
            issue_identifier: retry.identifier,
            status: "retrying",
            attempt: retry.attempt,
            due_at: new Date(retry.due_at_ms).toISOString(),
            error: retry.error,
          };
        }
      }

      reply.status(404);
      return { error: "Issue not found", identifier: issueIdentifier };
    }
  );

  // POST /api/v1/refresh
  fastify.post("/api/v1/refresh", async (_req, reply) => {
    orchestrator.queueImmediateTick();
    reply.status(202);
    return { status: "accepted" };
  });

  // GET /api/v1/events – SSE stream for state snapshots
  fastify.get("/api/v1/events", async (req, reply) => {
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const send = (data: unknown) => {
      try {
        reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
      } catch {
        // Client disconnected
      }
    };

    // Send initial state
    send(serializeState(orchestrator.getState(), config));

    // Subscribe to state changes
    const onStateChanged = (state: OrchestratorState) => {
      send(serializeState(state, config));
    };
    orchestrator.on("stateChanged", onStateChanged);

    // Also emit on 2s interval for heartbeat
    const interval = setInterval(() => {
      send(serializeState(orchestrator.getState(), config));
    }, 2000);

    // Cleanup on close
    req.raw.on("close", () => {
      clearInterval(interval);
      orchestrator.removeListener("stateChanged", onStateChanged);
    });

    // Keep connection open
    await new Promise<void>((resolve) => {
      req.raw.on("close", resolve);
    });
  });

  // GET /api/v1/logs – SSE stream for log lines
  fastify.get("/api/v1/logs", async (req, reply) => {
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const send = (line: LogLine) => {
      try {
        reply.raw.write(`data: ${JSON.stringify(line)}\n\n`);
      } catch {
        // Client disconnected
      }
    };

    // Send recent logs
    for (const line of logBuffer.getRecent()) {
      send(line);
    }

    // Subscribe to new logs
    const unsub = logBuffer.subscribe(send);

    req.raw.on("close", () => {
      unsub();
    });

    await new Promise<void>((resolve) => {
      req.raw.on("close", resolve);
    });
  });

  // --------------- Static Dashboard ---------------

  // Serve built dashboard from dist/dashboard (production)
  const dashboardDistPath = path.resolve(__dirname, "..", "dist", "dashboard");
  const dashboardSrcPath = path.resolve(__dirname, "..", "dashboard", "dist");

  // Try both possible locations for the built dashboard
  let dashboardPath = dashboardDistPath;
  try {
    const fs = await import("node:fs");
    if (fs.existsSync(dashboardSrcPath)) {
      dashboardPath = dashboardSrcPath;
    }
  } catch {
    // Use default
  }

  if (!devMode) {
    try {
      await fastify.register(fastifyStatic, {
        root: dashboardPath,
        prefix: "/",
        decorateReply: false,
      });

      // SPA fallback for all non-API routes
      fastify.setNotFoundHandler(async (_req, reply) => {
        reply.sendFile("index.html");
      });
    } catch {
      // Dashboard not built yet, serve a simple placeholder
      fastify.get("/", async (_req, reply) => {
        reply.header("Content-Type", "text/html");
        return `<!DOCTYPE html>
<html>
<head><title>Conductor</title></head>
<body>
<h1>Conductor Service</h1>
<p>Dashboard not built. Run <code>npm run build</code> to build the dashboard.</p>
<p><a href="/api/v1/state">View API State</a></p>
</body>
</html>`;
      });
    }
  }

  const start = async () => {
    try {
      await fastify.listen({ port, host: "127.0.0.1" });
      logger.info({ port }, `Server listening on port ${port}`);
    } catch (error) {
      logger.error({ error }, "Failed to start server");
      throw error;
    }
  };

  const stop = async () => {
    await fastify.close();
  };

  return { start, stop };
}
