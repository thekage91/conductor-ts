// ============================================================
// Conductor TypeScript – Workflow Loader
// ============================================================

import fs from "node:fs/promises";
import path from "node:path";
import yaml from "js-yaml";
import chokidar from "chokidar";
import type { WorkflowDefinition, WorkflowError, Result } from "./types.js";
import { ok, err } from "./types.js";

/**
 * Parse a WORKFLOW.md file into a WorkflowDefinition.
 * Returns a typed error on failure.
 */
export async function loadWorkflow(
  filePath: string
): Promise<Result<WorkflowDefinition, WorkflowError>> {
  let content: string;
  try {
    content = await fs.readFile(filePath, "utf-8");
  } catch (cause) {
    return err({
      kind: "missing_workflow_file",
      message: `Cannot read workflow file at ${filePath}`,
      cause,
    });
  }

  return parseWorkflow(content);
}

/**
 * Parse WORKFLOW.md content synchronously (for watcher reloads).
 */
export function parseWorkflow(
  content: string
): Result<WorkflowDefinition, WorkflowError> {
  let config: Record<string, unknown> = {};
  let promptBody = content;

  // Check for YAML front matter (starts with ---)
  if (content.startsWith("---")) {
    const secondDelimiter = content.indexOf("\n---", 3);
    if (secondDelimiter !== -1) {
      const frontMatterRaw = content.slice(3, secondDelimiter).trim();
      promptBody = content.slice(secondDelimiter + 4).trimStart();

      if (frontMatterRaw.length > 0) {
        let parsed: unknown;
        try {
          parsed = yaml.load(frontMatterRaw);
        } catch (cause) {
          return err({
            kind: "workflow_parse_error",
            message: `Failed to parse YAML front matter: ${(cause as Error).message}`,
            cause,
          });
        }

        if (
          parsed === null ||
          typeof parsed !== "object" ||
          Array.isArray(parsed)
        ) {
          return err({
            kind: "workflow_front_matter_not_a_map",
            message: "YAML front matter must be a map/object",
          });
        }

        config = parsed as Record<string, unknown>;
      }
    }
  }

  return ok({
    config,
    prompt_template: promptBody.trim(),
  });
}

/**
 * Watch a workflow file for changes and call onChange when it changes.
 * On invalid reload, the callback is called with the error (not the new definition).
 * Returns a function to stop watching.
 */
export function watchWorkflow(
  filePath: string,
  onChange: (result: Result<WorkflowDefinition, WorkflowError>) => void
): () => void {
  const absolutePath = path.resolve(filePath);

  const watcher = chokidar.watch(absolutePath, {
    persistent: true,
    ignoreInitial: true,
    awaitWriteFinish: {
      stabilityThreshold: 200,
      pollInterval: 100,
    },
  });

  watcher.on("change", async () => {
    const result = await loadWorkflow(absolutePath);
    onChange(result);
  });

  watcher.on("error", (error) => {
    onChange(
      err({
        kind: "missing_workflow_file",
        message: `File watcher error for ${absolutePath}: ${(error as Error).message}`,
        cause: error,
      })
    );
  });

  return () => {
    watcher.close().catch(() => {
      // ignore close errors
    });
  };
}
