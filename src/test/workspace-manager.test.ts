import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  sanitizeWorkspaceKey,
  computeWorkspacePath,
  WorkspaceManager,
} from "../workspace-manager.js";
import type { Logger } from "pino";

// Minimal stub logger that satisfies the Logger interface
const mockLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => mockLogger,
} as unknown as Logger;

// --------------- sanitizeWorkspaceKey ---------------

describe("sanitizeWorkspaceKey", () => {
  it("keeps alphanumeric, dots, dashes, underscores unchanged", () => {
    assert.equal(sanitizeWorkspaceKey("ABC-123"), "ABC-123");
    assert.equal(sanitizeWorkspaceKey("my.project_v2"), "my.project_v2");
    assert.equal(sanitizeWorkspaceKey("ENG-001"), "ENG-001");
  });

  it("replaces slash with underscore", () => {
    assert.equal(sanitizeWorkspaceKey("ABC/123"), "ABC_123");
  });

  it("replaces space with underscore", () => {
    assert.equal(sanitizeWorkspaceKey("ABC 123"), "ABC_123");
  });

  it("replaces multiple special chars", () => {
    assert.equal(sanitizeWorkspaceKey("ABC@123#456"), "ABC_123_456");
  });

  it("handles empty string", () => {
    assert.equal(sanitizeWorkspaceKey(""), "");
  });

  it("handles all-special chars string", () => {
    assert.equal(sanitizeWorkspaceKey("@#$%"), "____");
  });
});

// --------------- computeWorkspacePath ---------------

describe("computeWorkspacePath", () => {
  it("returns path under root for normal identifier", () => {
    const result = computeWorkspacePath("/workspaces", "ABC-123");
    assert.equal(result, path.resolve("/workspaces/ABC-123"));
  });

  it("sanitizes identifier before computing path", () => {
    const result = computeWorkspacePath("/workspaces", "ABC 123");
    assert.equal(result, path.resolve("/workspaces/ABC_123"));
  });

  it("throws on path traversal attempt with bare ..", () => {
    // ".." is kept by sanitizeWorkspaceKey (dots are allowed) → resolves outside root
    assert.throws(
      () => computeWorkspacePath("/workspaces", ".."),
      /escapes workspace root/
    );
  });

  it("result is always under the root", () => {
    const root = "/my/workspace/root";
    const result = computeWorkspacePath(root, "ENG-999");
    assert.ok(result.startsWith(path.resolve(root)));
  });
});

// --------------- WorkspaceManager ---------------

describe("WorkspaceManager", () => {
  let tmpRoot: string;

  after(async () => {
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("creates workspace directory (created_now = true)", async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "conductor-test-"));
    const manager = new WorkspaceManager(tmpRoot, 5000, mockLogger);
    const ws = await manager.ensureWorkspace("TEST-001");
    assert.ok(ws.created_now, "should report created_now=true for new workspace");
    assert.ok(ws.path.startsWith(tmpRoot));
    const stat = await fs.stat(ws.path);
    assert.ok(stat.isDirectory());
  });

  it("returns created_now=false for an existing workspace", async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "conductor-test-"));
    const manager = new WorkspaceManager(tmpRoot, 5000, mockLogger);
    await manager.ensureWorkspace("TEST-002");          // first call
    const ws = await manager.ensureWorkspace("TEST-002"); // second call
    assert.equal(ws.created_now, false, "should report created_now=false for pre-existing workspace");
  });

  it("returns correct workspace_key (sanitized identifier)", async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "conductor-test-"));
    const manager = new WorkspaceManager(tmpRoot, 5000, mockLogger);
    const ws = await manager.ensureWorkspace("MY ISSUE 123");
    assert.equal(ws.workspace_key, "MY_ISSUE_123");
  });

  it("getWorkspacePath returns deterministic sanitized path", () => {
    const manager = new WorkspaceManager("/workspaces", 5000, mockLogger);
    const p = manager.getWorkspacePath("ENG-42");
    assert.ok(p.includes("ENG-42"));
    assert.ok(p.startsWith(path.resolve("/workspaces")));
  });

  it("cleanWorkspace removes the directory", async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "conductor-test-"));
    const manager = new WorkspaceManager(tmpRoot, 5000, mockLogger);
    await manager.ensureWorkspace("TEST-003");
    await manager.cleanWorkspace("TEST-003", null);
    const wsPath = manager.getWorkspacePath("TEST-003");
    const exists = await fs.access(wsPath).then(() => true).catch(() => false);
    assert.equal(exists, false, "workspace directory should not exist after cleanup");
  });

  it("cleanupTerminalWorkspaces removes matching directories and skips missing", async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "conductor-test-"));
    const manager = new WorkspaceManager(tmpRoot, 5000, mockLogger);
    await manager.ensureWorkspace("DONE-001");
    await manager.ensureWorkspace("DONE-002");

    // Only clean DONE-001 and a non-existent one (should not throw)
    await manager.cleanupTerminalWorkspaces(["DONE-001", "NONEXISTENT-999"], null);

    const path1 = manager.getWorkspacePath("DONE-001");
    const path2 = manager.getWorkspacePath("DONE-002");
    const exists1 = await fs.access(path1).then(() => true).catch(() => false);
    const exists2 = await fs.access(path2).then(() => true).catch(() => false);
    assert.equal(exists1, false, "DONE-001 should be removed");
    assert.equal(exists2, true, "DONE-002 should still exist");
  });

  it("runHook executes a shell command in the workspace directory", async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "conductor-test-"));
    const manager = new WorkspaceManager(tmpRoot, 5000, mockLogger);
    const ws = await manager.ensureWorkspace("HOOK-001");
    // Create a file via hook
    await manager.runHook(`touch marker.txt`, ws.path);
    const exists = await fs.access(path.join(ws.path, "marker.txt")).then(() => true).catch(() => false);
    assert.ok(exists, "hook should have created marker.txt");
  });

  it("runHook throws on failing command", async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "conductor-test-"));
    const manager = new WorkspaceManager(tmpRoot, 5000, mockLogger);
    const ws = await manager.ensureWorkspace("HOOK-002");
    await assert.rejects(
      () => manager.runHook("exit 1", ws.path),
      /Hook failed/
    );
  });
});
