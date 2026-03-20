// ============================================================
// Conductor TypeScript – Workspace Manager
// ============================================================

import fs from "node:fs/promises";
import path from "node:path";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import type { Workspace } from "./types.js";
import type { Logger } from "pino";

const execAsync = promisify(exec);

/**
 * Sanitize an issue identifier into a safe workspace key.
 * Replace any character NOT in [A-Za-z0-9._-] with _.
 */
export function sanitizeWorkspaceKey(identifier: string): string {
  return identifier.replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * Compute the workspace path for a given identifier under a root.
 * Validates that the result stays under the root (path traversal prevention).
 */
export function computeWorkspacePath(
  root: string,
  identifier: string
): string {
  const key = sanitizeWorkspaceKey(identifier);
  const resolved = path.resolve(root, key);

  // Safety invariant: path must remain under workspace root
  const normalizedRoot = path.resolve(root);
  if (!resolved.startsWith(normalizedRoot + path.sep) && resolved !== normalizedRoot) {
    throw new Error(
      `Workspace path '${resolved}' escapes workspace root '${normalizedRoot}'`
    );
  }

  return resolved;
}

export class WorkspaceManager {
  private root: string;
  private hookTimeoutMs: number;
  private logger: Logger;

  constructor(root: string, hookTimeoutMs: number, logger: Logger) {
    this.root = path.resolve(root);
    this.hookTimeoutMs = hookTimeoutMs;
    this.logger = logger;
  }

  /**
   * Ensure the workspace directory for an issue exists.
   * Returns created_now=true if the directory was created.
   * Runs after_create hook if the directory is new.
   */
  async createForIssue(
    identifier: string,
    afterCreateHook: string | null
  ): Promise<Workspace> {
    const key = sanitizeWorkspaceKey(identifier);
    const wsPath = computeWorkspacePath(this.root, identifier);

    let created_now = false;
    try {
      await fs.mkdir(wsPath, { recursive: true });
      // Check if we actually created it by trying to detect if it existed before
      // We use a stat to check if directory exists before, but since mkdir with
      // recursive won't tell us, we check via the stat after
      const stat = await fs.stat(wsPath);
      if (!stat.isDirectory()) {
        throw new Error(`Workspace path ${wsPath} is not a directory`);
      }
      // Consider created if it just appeared (best effort: check mtime within a second)
      const now = Date.now();
      created_now = now - stat.birthtimeMs < 2000;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      created_now = false;
    }

    if (created_now && afterCreateHook) {
      this.logger.info(
        { workspace_path: wsPath, identifier },
        "Running after_create hook"
      );
      try {
        await this.runHook(afterCreateHook, wsPath);
      } catch (error) {
        this.logger.error(
          { workspace_path: wsPath, identifier, error },
          "after_create hook failed (fatal)"
        );
        throw error;
      }
    }

    return { path: wsPath, workspace_key: key, created_now };
  }

  /**
   * Create workspace ensuring directory exists, using explicit created_now detection.
   */
  async ensureWorkspace(identifier: string): Promise<Workspace> {
    const key = sanitizeWorkspaceKey(identifier);
    const wsPath = computeWorkspacePath(this.root, identifier);

    let existed = true;
    try {
      await fs.access(wsPath);
    } catch {
      existed = false;
    }

    await fs.mkdir(wsPath, { recursive: true });

    return { path: wsPath, workspace_key: key, created_now: !existed };
  }

  /**
   * Run a shell hook script in the given working directory.
   * Returns true on success, throws on failure (or timeout).
   */
  async runHook(hookScript: string, workspacePath: string): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.hookTimeoutMs
    );

    try {
      await execAsync(`bash -c ${JSON.stringify(hookScript)}`, {
        cwd: workspacePath,
        timeout: this.hookTimeoutMs,
        signal: controller.signal,
      });
    } catch (error) {
      const msg = `Hook failed in ${workspacePath}: ${(error as Error).message}`;
      throw new Error(msg);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Run before_run hook. Failure is fatal to the attempt.
   */
  async runBeforeRunHook(
    hook: string | null,
    workspacePath: string
  ): Promise<void> {
    if (!hook) return;
    this.logger.info({ workspace_path: workspacePath }, "Running before_run hook");
    await this.runHook(hook, workspacePath);
  }

  /**
   * Run after_run hook. Failure is logged and ignored.
   */
  async runAfterRunHook(
    hook: string | null,
    workspacePath: string,
    logger: Logger
  ): Promise<void> {
    if (!hook) return;
    try {
      await this.runHook(hook, workspacePath);
    } catch (error) {
      logger.warn(
        { workspace_path: workspacePath, error: (error as Error).message },
        "after_run hook failed (ignored)"
      );
    }
  }

  /**
   * Run before_remove hook. Failure is logged and ignored.
   */
  private async runBeforeRemoveHook(
    hook: string | null,
    workspacePath: string
  ): Promise<void> {
    if (!hook) return;
    try {
      await this.runHook(hook, workspacePath);
    } catch (error) {
      this.logger.warn(
        { workspace_path: workspacePath, error: (error as Error).message },
        "before_remove hook failed (ignored)"
      );
    }
  }

  /**
   * Clean workspace: run before_remove hook then remove the directory.
   */
  async cleanWorkspace(
    identifier: string,
    beforeRemoveHook: string | null
  ): Promise<void> {
    const wsPath = computeWorkspacePath(this.root, identifier);

    await this.runBeforeRemoveHook(beforeRemoveHook, wsPath);

    try {
      await fs.rm(wsPath, { recursive: true, force: true });
      this.logger.info(
        { workspace_path: wsPath, identifier },
        "Workspace cleaned"
      );
    } catch (error) {
      this.logger.warn(
        { workspace_path: wsPath, error: (error as Error).message },
        "Failed to remove workspace directory"
      );
    }
  }

  /**
   * Startup terminal cleanup: remove workspace directories for given identifiers.
   */
  async cleanupTerminalWorkspaces(
    identifiers: string[],
    beforeRemoveHook: string | null
  ): Promise<void> {
    for (const identifier of identifiers) {
      const wsPath = computeWorkspacePath(this.root, identifier);
      try {
        await fs.access(wsPath);
      } catch {
        // Workspace doesn't exist, skip
        continue;
      }

      this.logger.info(
        { identifier, workspace_path: wsPath },
        "Cleaning terminal workspace on startup"
      );
      await this.cleanWorkspace(identifier, beforeRemoveHook);
    }
  }

  getWorkspacePath(identifier: string): string {
    return computeWorkspacePath(this.root, identifier);
  }
}
