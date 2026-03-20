import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseWorkflow, loadWorkflow } from "../workflow-loader.js";

// --------------- parseWorkflow ---------------

describe("parseWorkflow", () => {
  it("returns empty config and full content when no front matter", () => {
    const result = parseWorkflow("Hello world");
    assert.ok(result.ok);
    assert.deepEqual(result.value.config, {});
    assert.equal(result.value.prompt_template, "Hello world");
  });

  it("parses valid YAML front matter and separates body", () => {
    const content = `---\ntracker:\n  kind: linear\n  team_key: ENG\n---\nYou are an agent.`;
    const result = parseWorkflow(content);
    assert.ok(result.ok);
    assert.deepEqual(result.value.config, { tracker: { kind: "linear", team_key: "ENG" } });
    assert.equal(result.value.prompt_template, "You are an agent.");
  });

  it("trims whitespace from prompt_template", () => {
    const content = `---\nkey: val\n---\n\n  Hello  \n`;
    const result = parseWorkflow(content);
    assert.ok(result.ok);
    assert.equal(result.value.prompt_template, "Hello");
  });

  it("handles empty front matter block (no keys)", () => {
    const content = `---\n---\nJust a prompt`;
    const result = parseWorkflow(content);
    assert.ok(result.ok);
    assert.deepEqual(result.value.config, {});
    assert.equal(result.value.prompt_template, "Just a prompt");
  });

  it("handles front matter with no body", () => {
    const content = `---\ntracker:\n  kind: linear\n---\n`;
    const result = parseWorkflow(content);
    assert.ok(result.ok);
    assert.equal(result.value.prompt_template, "");
  });

  it("handles empty string", () => {
    const result = parseWorkflow("");
    assert.ok(result.ok);
    assert.deepEqual(result.value.config, {});
    assert.equal(result.value.prompt_template, "");
  });

  it("treats file starting with --- but no closing --- as plain text", () => {
    const result = parseWorkflow("---\nno closing delimiter");
    assert.ok(result.ok);
    assert.deepEqual(result.value.config, {});
    assert.equal(result.value.prompt_template, "---\nno closing delimiter");
  });

  it("returns workflow_parse_error for invalid YAML", () => {
    const content = `---\ninvalid: {yaml: [\n---\nbody`;
    const result = parseWorkflow(content);
    assert.ok(!result.ok);
    assert.equal(result.error.kind, "workflow_parse_error");
  });

  it("returns workflow_front_matter_not_a_map for array YAML root", () => {
    const content = `---\n- item1\n- item2\n---\nbody`;
    const result = parseWorkflow(content);
    assert.ok(!result.ok);
    assert.equal(result.error.kind, "workflow_front_matter_not_a_map");
  });

  it("returns workflow_front_matter_not_a_map for scalar YAML root", () => {
    const content = `---\njust a string\n---\nbody`;
    const result = parseWorkflow(content);
    assert.ok(!result.ok);
    assert.equal(result.error.kind, "workflow_front_matter_not_a_map");
  });

  it("parses nested config correctly", () => {
    const content = `---\nagent:\n  max_concurrent_agents: 5\n  max_turns: 20\n---\nprompt`;
    const result = parseWorkflow(content);
    assert.ok(result.ok);
    const agent = result.value.config["agent"] as Record<string, unknown>;
    assert.equal(agent["max_concurrent_agents"], 5);
    assert.equal(agent["max_turns"], 20);
  });
});

// --------------- loadWorkflow ---------------

describe("loadWorkflow", () => {
  it("returns missing_workflow_file for non-existent path", async () => {
    const result = await loadWorkflow("/nonexistent/path/WORKFLOW.md");
    assert.ok(!result.ok);
    assert.equal(result.error.kind, "missing_workflow_file");
  });

  it("loads and parses a valid file", async () => {
    const tmpFile = path.join(os.tmpdir(), `conductor-test-${Date.now()}.md`);
    try {
      await fs.writeFile(tmpFile, "---\ntracker:\n  kind: linear\n---\nHello");
      const result = await loadWorkflow(tmpFile);
      assert.ok(result.ok);
      assert.equal(result.value.prompt_template, "Hello");
    } finally {
      await fs.unlink(tmpFile).catch(() => {});
    }
  });

  it("returns error for file with invalid YAML", async () => {
    const tmpFile = path.join(os.tmpdir(), `conductor-test-${Date.now()}.md`);
    try {
      await fs.writeFile(tmpFile, "---\nbad: {yaml\n---\nbody");
      const result = await loadWorkflow(tmpFile);
      assert.ok(!result.ok);
      assert.equal(result.error.kind, "workflow_parse_error");
    } finally {
      await fs.unlink(tmpFile).catch(() => {});
    }
  });
});
