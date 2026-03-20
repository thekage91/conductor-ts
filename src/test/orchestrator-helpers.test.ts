import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sortIssuesForDispatch, computeRetryDelay } from "../orchestrator.js";
import type { Issue } from "../types.js";

// --------------- Helpers ---------------

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "id-1",
    identifier: "ENG-1",
    title: "Test issue",
    description: null,
    priority: null,
    state: "Todo",
    branch_name: null,
    url: null,
    labels: [],
    project_id: "proj1",
    project_slug: "my-project",
    cycle_id: "cycle1",
    cycle_name: null,
    blocked_by: [],
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

// --------------- sortIssuesForDispatch ---------------

describe("sortIssuesForDispatch", () => {
  it("returns empty array unchanged", () => {
    assert.deepEqual(sortIssuesForDispatch([]), []);
  });

  it("returns single-element array unchanged", () => {
    const issue = makeIssue();
    const result = sortIssuesForDispatch([issue]);
    assert.equal(result.length, 1);
    assert.equal(result[0]!.id, issue.id);
  });

  it("sorts by priority ascending", () => {
    const issues = [
      makeIssue({ id: "a", identifier: "A", priority: 3 }),
      makeIssue({ id: "b", identifier: "B", priority: 1 }),
      makeIssue({ id: "c", identifier: "C", priority: 2 }),
    ];
    const sorted = sortIssuesForDispatch(issues);
    assert.equal(sorted[0]!.priority, 1);
    assert.equal(sorted[1]!.priority, 2);
    assert.equal(sorted[2]!.priority, 3);
  });

  it("puts null priority last", () => {
    const issues = [
      makeIssue({ id: "a", identifier: "A", priority: null }),
      makeIssue({ id: "b", identifier: "B", priority: 2 }),
      makeIssue({ id: "c", identifier: "C", priority: null }),
    ];
    const sorted = sortIssuesForDispatch(issues);
    assert.equal(sorted[0]!.priority, 2);
    assert.equal(sorted[1]!.priority, null);
    assert.equal(sorted[2]!.priority, null);
  });

  it("breaks priority tie by oldest created_at first", () => {
    const issues = [
      makeIssue({ id: "a", identifier: "A", priority: 1, created_at: "2026-03-15T00:00:00Z" }),
      makeIssue({ id: "b", identifier: "B", priority: 1, created_at: "2026-03-01T00:00:00Z" }),
      makeIssue({ id: "c", identifier: "C", priority: 1, created_at: "2026-03-10T00:00:00Z" }),
    ];
    const sorted = sortIssuesForDispatch(issues);
    assert.equal(sorted[0]!.id, "b"); // oldest
    assert.equal(sorted[1]!.id, "c");
    assert.equal(sorted[2]!.id, "a"); // newest
  });

  it("puts null created_at last within same priority", () => {
    const issues = [
      makeIssue({ id: "a", identifier: "A", priority: 1, created_at: null }),
      makeIssue({ id: "b", identifier: "B", priority: 1, created_at: "2026-01-01T00:00:00Z" }),
    ];
    const sorted = sortIssuesForDispatch(issues);
    assert.equal(sorted[0]!.id, "b");
    assert.equal(sorted[1]!.id, "a");
  });

  it("breaks priority+created_at tie by identifier lexicographic order", () => {
    const issues = [
      makeIssue({ id: "a", identifier: "ENG-200", priority: 1, created_at: "2026-01-01T00:00:00Z" }),
      makeIssue({ id: "b", identifier: "ENG-100", priority: 1, created_at: "2026-01-01T00:00:00Z" }),
      makeIssue({ id: "c", identifier: "ENG-150", priority: 1, created_at: "2026-01-01T00:00:00Z" }),
    ];
    const sorted = sortIssuesForDispatch(issues);
    assert.equal(sorted[0]!.identifier, "ENG-100");
    assert.equal(sorted[1]!.identifier, "ENG-150");
    assert.equal(sorted[2]!.identifier, "ENG-200");
  });

  it("does not mutate the original array", () => {
    const issues = [
      makeIssue({ id: "a", identifier: "ENG-2", priority: 2 }),
      makeIssue({ id: "b", identifier: "ENG-1", priority: 1 }),
    ];
    const originalFirst = issues[0]!.id;
    sortIssuesForDispatch(issues);
    assert.equal(issues[0]!.id, originalFirst, "original array should not be mutated");
  });

  it("handles mixed priority and null correctly with full sort", () => {
    const issues = [
      makeIssue({ id: "d", identifier: "ENG-4", priority: null, created_at: "2026-01-01T00:00:00Z" }),
      makeIssue({ id: "a", identifier: "ENG-1", priority: 1, created_at: "2026-03-01T00:00:00Z" }),
      makeIssue({ id: "c", identifier: "ENG-3", priority: 2, created_at: "2026-01-01T00:00:00Z" }),
      makeIssue({ id: "b", identifier: "ENG-2", priority: 1, created_at: "2026-01-01T00:00:00Z" }),
    ];
    const sorted = sortIssuesForDispatch(issues);
    // Priority 1 first, oldest first: ENG-2 (Jan) before ENG-1 (Mar)
    assert.equal(sorted[0]!.identifier, "ENG-2");
    assert.equal(sorted[1]!.identifier, "ENG-1");
    // Priority 2 next
    assert.equal(sorted[2]!.identifier, "ENG-3");
    // Null priority last
    assert.equal(sorted[3]!.identifier, "ENG-4");
  });
});

// --------------- computeRetryDelay ---------------

describe("computeRetryDelay", () => {
  const MAX_BACKOFF = 300_000; // 5 minutes

  it("returns 1000ms for attempt 0 (first-run continuation)", () => {
    assert.equal(computeRetryDelay(0, MAX_BACKOFF), 1000);
  });

  it("returns 1000ms for attempt 1 (continuation)", () => {
    assert.equal(computeRetryDelay(1, MAX_BACKOFF), 1000);
  });

  it("returns 20000ms for attempt 2 (10000 * 2^1)", () => {
    assert.equal(computeRetryDelay(2, MAX_BACKOFF), 20_000);
  });

  it("returns 40000ms for attempt 3 (10000 * 2^2)", () => {
    assert.equal(computeRetryDelay(3, MAX_BACKOFF), 40_000);
  });

  it("returns 80000ms for attempt 4 (10000 * 2^3)", () => {
    assert.equal(computeRetryDelay(4, MAX_BACKOFF), 80_000);
  });

  it("caps delay at maxBackoffMs", () => {
    // attempt 10: 10000 * 2^9 = 5_120_000 >> 300_000
    const delay = computeRetryDelay(10, MAX_BACKOFF);
    assert.equal(delay, MAX_BACKOFF);
  });

  it("respects a custom (small) maxBackoffMs cap", () => {
    const smallMax = 5_000;
    const delay = computeRetryDelay(2, smallMax); // 20000 capped to 5000
    assert.equal(delay, smallMax);
  });

  it("delay is always a non-negative number", () => {
    for (let attempt = 0; attempt <= 20; attempt++) {
      const delay = computeRetryDelay(attempt, MAX_BACKOFF);
      assert.ok(delay >= 0, `delay should be >= 0 for attempt ${attempt}`);
    }
  });

  it("delay for attempt > 1 is always >= 10000 (exponential base)", () => {
    for (let attempt = 2; attempt <= 10; attempt++) {
      const delay = computeRetryDelay(attempt, MAX_BACKOFF);
      assert.ok(delay >= 10_000, `delay should be >= 10000 for attempt ${attempt}`);
    }
  });

  it("delay is monotonically non-decreasing as attempt increases (before capping)", () => {
    const uncappedMax = Number.MAX_SAFE_INTEGER;
    let prev = 0;
    for (let attempt = 1; attempt <= 15; attempt++) {
      const delay = computeRetryDelay(attempt, uncappedMax);
      assert.ok(delay >= prev, `delay at attempt ${attempt} (${delay}) should be >= prev (${prev})`);
      prev = delay;
    }
  });
});
