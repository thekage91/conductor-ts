// ============================================================
// Conductor TypeScript – CLI Entry Point
// ============================================================

import path from "node:path";
import pino from "pino";
import { loadWorkflow, watchWorkflow } from "./workflow-loader.js";
import { parseConfig, validateStartupConfig } from "./config.js";
import { Orchestrator } from "./orchestrator.js";
import { createServer, LogBuffer } from "./server.js";

// --------------- CLI arg parsing ---------------

function parseArgs(argv: string[]): {
  workflow: string;
  port: number | null;
  logLevel: string;
} {
  const args = argv.slice(2);
  let workflow = path.join(process.cwd(), "WORKFLOW.md");
  let port: number | null = null;
  let logLevel = "info";

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--workflow" && args[i + 1]) {
      workflow = path.resolve(args[++i]);
    } else if (args[i] === "--port" && args[i + 1]) {
      port = parseInt(args[++i], 10);
    } else if (args[i] === "--log-level" && args[i + 1]) {
      logLevel = args[++i];
    }
  }

  return { workflow, port, logLevel };
}

// --------------- Log buffer transport ---------------

class LogBufferTransport {
  private logBuffer: LogBuffer;

  constructor(logBuffer: LogBuffer) {
    this.logBuffer = logBuffer;
  }

  write(line: string): void {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const levelNum = (parsed["level"] as number) ?? 30;

      // Convert pino level numbers to strings
      const levelMap: Record<number, string> = {
        10: "trace",
        20: "debug",
        30: "info",
        40: "warn",
        50: "error",
        60: "fatal",
      };

      this.logBuffer.push({
        level: levelMap[levelNum] ?? "info",
        time: (parsed["time"] as number) ?? Date.now(),
        msg: (parsed["msg"] as string) ?? "",
        ...parsed,
      });
    } catch {
      // ignore malformed log lines
    }
  }
}

// --------------- Main ---------------

async function main(): Promise<void> {
  const { workflow: workflowPath, port: cliPort, logLevel } = parseArgs(
    process.argv
  );

  // Create log buffer for SSE
  const logBuffer = new LogBuffer(500);

  // Create a writable stream that feeds into the log buffer
  const logStream = {
    write(chunk: string | Buffer) {
      const lines = chunk.toString().split("\n");
      for (const line of lines) {
        if (line.trim()) {
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            const levelNum = (parsed["level"] as number) ?? 30;
            const levelMap: Record<number, string> = {
              10: "trace",
              20: "debug",
              30: "info",
              40: "warn",
              50: "error",
              60: "fatal",
            };
            logBuffer.push({
              level: levelMap[levelNum] ?? "info",
              time: (parsed["time"] as number) ?? Date.now(),
              msg: (parsed["msg"] as string) ?? "",
              ...parsed,
            });
          } catch {
            // ignore
          }
        }
      }
    },
  };

  // Create pino logger with multi-stream (stdout + buffer)
  const logger = pino(
    {
      level: logLevel,
      formatters: {
        level: (label) => ({ level: label }),
      },
    },
    pino.multistream([
      { stream: process.stdout, level: logLevel as pino.Level },
      { stream: logStream as unknown as NodeJS.WritableStream, level: logLevel as pino.Level },
    ])
  );

  logger.info({ workflow_path: workflowPath }, "Conductor starting");

  // --------------- Load workflow ---------------

  const workflowResult = await loadWorkflow(workflowPath);
  if (!workflowResult.ok) {
    logger.fatal(
      { error: workflowResult.error },
      "Failed to load workflow file"
    );
    process.exit(1);
  }

  let workflow = workflowResult.value;
  let config = parseConfig(workflow);

  // --------------- Startup validation ---------------

  const validationErrors = validateStartupConfig(config);
  if (validationErrors.length > 0) {
    for (const err of validationErrors) {
      logger.fatal({ field: err.field }, err.message);
    }
    process.exit(1);
  }

  logger.info(
    {
      team_key: config.tracker.team_key,
      project_slug: config.tracker.project_slug,
      workspace_root: config.workspace.root,
      poll_interval_ms: config.polling.interval_ms,
    },
    "Config loaded"
  );

  // --------------- Create orchestrator ---------------

  const orchestrator = new Orchestrator(config, workflow.prompt_template, logger);

  // --------------- Watch workflow for changes ---------------

  const stopWatch = watchWorkflow(workflowPath, (result) => {
    if (!result.ok) {
      logger.error(
        { error: result.error },
        "Workflow reload failed, keeping last good config"
      );
      return;
    }
    logger.info("Workflow reloaded successfully");
    workflow = result.value;
    config = parseConfig(workflow);
    orchestrator.updateConfig(config, workflow.prompt_template);
  });

  // --------------- Determine port ---------------

  const serverPort = cliPort ?? config.server.port ?? 3000;

  // --------------- Start server ---------------

  const server = await createServer(
    orchestrator,
    config,
    logger,
    logBuffer,
    serverPort,
    false
  );

  await server.start();

  // --------------- Start orchestrator ---------------

  await orchestrator.start();

  // --------------- Graceful shutdown ---------------

  let shutdownInProgress = false;

  const shutdown = async (signal: string) => {
    if (shutdownInProgress) return;
    shutdownInProgress = true;

    logger.info({ signal }, "Shutting down");

    stopWatch();
    await orchestrator.stop();
    await server.stop();

    logger.info("Shutdown complete");
    process.exit(0);
  };

  process.on("SIGINT", () => {
    shutdown("SIGINT").catch((err) => {
      logger.error({ err }, "Error during shutdown");
      process.exit(1);
    });
  });

  process.on("SIGTERM", () => {
    shutdown("SIGTERM").catch((err) => {
      logger.error({ err }, "Error during shutdown");
      process.exit(1);
    });
  });

  process.on("uncaughtException", (err) => {
    logger.fatal({ err }, "Uncaught exception");
    shutdown("uncaughtException").catch(() => process.exit(1));
  });

  process.on("unhandledRejection", (reason) => {
    logger.error({ reason }, "Unhandled rejection");
  });
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
