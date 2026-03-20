import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { LinearClient } from "../linear-client.js";

// --------------- Fetch mocking ---------------

type FetchFn = (url: string | URL, options?: RequestInit) => Promise<Response>;

let mockFetchImpl: FetchFn | null = null;
const originalFetch = globalThis.fetch;

before(() => {
  globalThis.fetch = ((...args: Parameters<FetchFn>) => {
    if (!mockFetchImpl) throw new Error("No fetch mock configured");
    return mockFetchImpl(...args);
  }) as typeof fetch;
});

after(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  mockFetchImpl = null;
});

function mockSuccess(data: unknown): void {
  mockFetchImpl = async () =>
    new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
}

function mockGraphQLErrors(messages: string[]): void {
  mockFetchImpl = async () =>
    new Response(JSON.stringify({ errors: messages.map((m) => ({ message: m })) }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
}

function mockHttpError(status: number): void {
  mockFetchImpl = async () =>
    new Response("Error", { status, headers: { "Content-Type": "text/plain" } });
}

function mockNetworkError(message: string): void {
  mockFetchImpl = async () => {
    throw new Error(message);
  };
}

const client = new LinearClient("https://api.linear.app/graphql", "lin_test");

// --------------- resolveActiveCycle ---------------

describe("resolveActiveCycle", () => {
  it("returns active cycle when present", async () => {
    mockSuccess({
      team: {
        id: "team1",
        activeCycle: {
          id: "cycle1",
          number: 5,
          name: "Sprint 5",
          startsAt: "2026-03-17T00:00:00Z",
          endsAt: "2026-03-31T00:00:00Z",
        },
      },
    });
    const result = await client.resolveActiveCycle("ENG");
    assert.ok(result.ok);
    assert.ok(result.value !== null);
    assert.equal(result.value!.id, "cycle1");
    assert.equal(result.value!.number, 5);
    assert.equal(result.value!.name, "Sprint 5");
    assert.equal(result.value!.is_active, true);
  });

  it("returns null when team has no active cycle", async () => {
    mockSuccess({ team: { id: "team1", activeCycle: null } });
    const result = await client.resolveActiveCycle("ENG");
    assert.ok(result.ok);
    assert.equal(result.value, null);
  });

  it("returns team_not_found when team is null", async () => {
    mockSuccess({ team: null });
    const result = await client.resolveActiveCycle("MISSING");
    assert.ok(!result.ok);
    assert.equal(result.error.kind, "team_not_found");
  });

  it("returns linear_api_request on network error", async () => {
    mockNetworkError("ECONNREFUSED");
    const result = await client.resolveActiveCycle("ENG");
    assert.ok(!result.ok);
    assert.equal(result.error.kind, "linear_api_request");
  });

  it("returns linear_api_status on HTTP 401", async () => {
    mockHttpError(401);
    const result = await client.resolveActiveCycle("ENG");
    assert.ok(!result.ok);
    assert.equal(result.error.kind, "linear_api_status");
  });

  it("returns linear_graphql_errors on GraphQL errors", async () => {
    mockGraphQLErrors(["Authentication required"]);
    const result = await client.resolveActiveCycle("ENG");
    assert.ok(!result.ok);
    assert.equal(result.error.kind, "linear_graphql_errors");
  });

  it("includes all messages in linear_graphql_errors", async () => {
    mockGraphQLErrors(["Error A", "Error B"]);
    const result = await client.resolveActiveCycle("ENG");
    assert.ok(!result.ok);
    assert.ok(result.error.message.includes("Error A"));
    assert.ok(result.error.message.includes("Error B"));
  });
});

// --------------- fetchCandidateIssues ---------------

function makeIssueNode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "issue1",
    identifier: "ENG-123",
    title: "Fix the bug",
    description: "Something is broken",
    priority: 2,
    url: "https://linear.app/eng-123",
    branchName: "eng-123-fix-bug",
    createdAt: "2026-03-01T00:00:00Z",
    updatedAt: "2026-03-15T00:00:00Z",
    state: { name: "In Progress" },
    project: { id: "proj1", slugId: "my-project", name: "My Project" },
    labels: { nodes: [{ name: "Bug" }, { name: "URGENT" }] },
    relations: { nodes: [] },
    cycle: { id: "cycle1", number: 5, name: "Sprint 5" },
    ...overrides,
  };
}

describe("fetchCandidateIssues", () => {
  it("returns empty array when cycle not found", async () => {
    mockSuccess({ cycle: null });
    const result = await client.fetchCandidateIssues("cycle1", "my-project", ["In Progress"]);
    assert.ok(result.ok);
    assert.deepEqual(result.value, []);
  });

  it("returns normalized issues from a single page", async () => {
    mockSuccess({
      cycle: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [makeIssueNode()],
        },
      },
    });
    const result = await client.fetchCandidateIssues("cycle1", "my-project", ["In Progress"]);
    assert.ok(result.ok);
    assert.equal(result.value.length, 1);
    const issue = result.value[0]!;
    assert.equal(issue.id, "issue1");
    assert.equal(issue.identifier, "ENG-123");
    assert.equal(issue.title, "Fix the bug");
    assert.equal(issue.state, "In Progress");
    assert.equal(issue.project_slug, "my-project");
    assert.equal(issue.cycle_id, "cycle1");
    assert.equal(issue.priority, 2);
  });

  it("normalizes labels to lowercase", async () => {
    mockSuccess({
      cycle: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [makeIssueNode({ labels: { nodes: [{ name: "Bug" }, { name: "URGENT" }, { name: "needs-review" }] } })],
        },
      },
    });
    const result = await client.fetchCandidateIssues("cycle1", "my-project", ["In Progress"]);
    assert.ok(result.ok);
    assert.deepEqual(result.value[0]!.labels, ["bug", "urgent", "needs-review"]);
  });

  it("extracts blocked_by from relations with type 'blocks'", async () => {
    mockSuccess({
      cycle: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            makeIssueNode({
              relations: {
                nodes: [
                  {
                    type: "blocks",
                    relatedIssue: {
                      id: "blocker1",
                      identifier: "ENG-100",
                      state: { name: "In Progress" },
                    },
                  },
                  {
                    type: "duplicate",
                    relatedIssue: {
                      id: "dup1",
                      identifier: "ENG-101",
                      state: { name: "Done" },
                    },
                  },
                ],
              },
            }),
          ],
        },
      },
    });
    const result = await client.fetchCandidateIssues("cycle1", "my-project", ["Todo"]);
    assert.ok(result.ok);
    const issue = result.value[0]!;
    // Only "blocks" type should be in blocked_by
    assert.equal(issue.blocked_by.length, 1);
    assert.equal(issue.blocked_by[0]!.identifier, "ENG-100");
    assert.equal(issue.blocked_by[0]!.state, "In Progress");
  });

  it("sets cycle_name from cycle.name if present", async () => {
    mockSuccess({
      cycle: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [makeIssueNode({ cycle: { id: "cycle1", number: 5, name: "Sprint Five" } })],
        },
      },
    });
    const result = await client.fetchCandidateIssues("cycle1", "my-project", ["In Progress"]);
    assert.ok(result.ok);
    assert.equal(result.value[0]!.cycle_name, "Sprint Five");
  });

  it("sets cycle_name from cycle.number when name is null", async () => {
    mockSuccess({
      cycle: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [makeIssueNode({ cycle: { id: "cycle1", number: 7, name: null } })],
        },
      },
    });
    const result = await client.fetchCandidateIssues("cycle1", "my-project", ["In Progress"]);
    assert.ok(result.ok);
    assert.equal(result.value[0]!.cycle_name, "Cycle #7");
  });

  it("normalizes non-integer priority to null", async () => {
    mockSuccess({
      cycle: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [makeIssueNode({ priority: "high" })],
        },
      },
    });
    const result = await client.fetchCandidateIssues("cycle1", "my-project", ["In Progress"]);
    assert.ok(result.ok);
    assert.equal(result.value[0]!.priority, null);
  });

  it("paginates across multiple pages", async () => {
    let callCount = 0;
    mockFetchImpl = async (_url, options) => {
      callCount++;
      const body = JSON.parse((options?.body ?? "{}") as string) as {
        variables?: { cursor?: string };
      };
      const cursor = body.variables?.cursor;

      if (!cursor) {
        return new Response(
          JSON.stringify({
            data: {
              cycle: {
                issues: {
                  pageInfo: { hasNextPage: true, endCursor: "cursor_page2" },
                  nodes: [makeIssueNode({ id: "i1", identifier: "ENG-1" })],
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      } else {
        return new Response(
          JSON.stringify({
            data: {
              cycle: {
                issues: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [makeIssueNode({ id: "i2", identifier: "ENG-2" })],
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    };

    const result = await client.fetchCandidateIssues("cycle1", "my-project", ["In Progress"]);
    assert.ok(result.ok);
    assert.equal(result.value.length, 2, "should return issues from both pages");
    assert.equal(callCount, 2);
    assert.equal(result.value[0]!.identifier, "ENG-1");
    assert.equal(result.value[1]!.identifier, "ENG-2");
  });

  it("returns linear_missing_end_cursor when hasNextPage=true but endCursor absent", async () => {
    mockSuccess({
      cycle: {
        issues: {
          pageInfo: { hasNextPage: true, endCursor: null },
          nodes: [makeIssueNode()],
        },
      },
    });
    const result = await client.fetchCandidateIssues("cycle1", "my-project", ["In Progress"]);
    assert.ok(!result.ok);
    assert.equal(result.error.kind, "linear_missing_end_cursor");
  });
});

// --------------- fetchIssueStatesByIds ---------------

describe("fetchIssueStatesByIds", () => {
  it("returns empty array without calling fetch for empty input", async () => {
    let fetchCalled = false;
    mockFetchImpl = async () => {
      fetchCalled = true;
      return new Response("{}", { status: 200 });
    };
    const result = await client.fetchIssueStatesByIds([]);
    assert.ok(result.ok);
    assert.deepEqual(result.value, []);
    assert.equal(fetchCalled, false, "fetch should not be called for empty input");
  });

  it("returns issue states with project_slug and cycle_id", async () => {
    mockSuccess({
      issues: {
        nodes: [
          {
            id: "issue1",
            identifier: "ENG-123",
            state: { name: "In Progress" },
            project: { slugId: "my-project" },
            cycle: { id: "cycle1" },
          },
          {
            id: "issue2",
            identifier: "ENG-124",
            state: { name: "Done" },
            project: { slugId: "other-project" },
            cycle: { id: "cycle2" },
          },
        ],
      },
    });
    const result = await client.fetchIssueStatesByIds(["issue1", "issue2"]);
    assert.ok(result.ok);
    assert.equal(result.value.length, 2);

    const i1 = result.value[0]!;
    assert.equal(i1.id, "issue1");
    assert.equal(i1.state, "In Progress");
    assert.equal(i1.project_slug, "my-project");
    assert.equal(i1.cycle_id, "cycle1");

    const i2 = result.value[1]!;
    assert.equal(i2.project_slug, "other-project");
    assert.equal(i2.cycle_id, "cycle2");
  });

  it("handles null project gracefully", async () => {
    mockSuccess({
      issues: {
        nodes: [
          {
            id: "issue1",
            identifier: "ENG-123",
            state: { name: "Todo" },
            project: null,
            cycle: { id: "cycle1" },
          },
        ],
      },
    });
    const result = await client.fetchIssueStatesByIds(["issue1"]);
    assert.ok(result.ok);
    assert.equal(result.value[0]!.project_slug, null);
  });

  it("handles null cycle gracefully", async () => {
    mockSuccess({
      issues: {
        nodes: [
          {
            id: "issue1",
            identifier: "ENG-123",
            state: { name: "Todo" },
            project: { slugId: "my-project" },
            cycle: null,
          },
        ],
      },
    });
    const result = await client.fetchIssueStatesByIds(["issue1"]);
    assert.ok(result.ok);
    assert.equal(result.value[0]!.cycle_id, "");
  });

  it("returns linear_api_request on network error", async () => {
    mockNetworkError("Connection refused");
    const result = await client.fetchIssueStatesByIds(["issue1"]);
    assert.ok(!result.ok);
    assert.equal(result.error.kind, "linear_api_request");
  });
});

// --------------- fetchIssuesByStates ---------------

describe("fetchIssuesByStates", () => {
  it("returns issues matching terminal states", async () => {
    mockSuccess({
      issues: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          { id: "i1", identifier: "ENG-10" },
          { id: "i2", identifier: "ENG-11" },
        ],
      },
    });
    const result = await client.fetchIssuesByStates("my-project", ["Done", "Cancelled"]);
    assert.ok(result.ok);
    assert.equal(result.value.length, 2);
    assert.equal(result.value[0]!.identifier, "ENG-10");
    assert.equal(result.value[1]!.identifier, "ENG-11");
  });

  it("sets project_slug on returned issues", async () => {
    mockSuccess({
      issues: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{ id: "i1", identifier: "ENG-10" }],
      },
    });
    const result = await client.fetchIssuesByStates("checkout-web", ["Done"]);
    assert.ok(result.ok);
    assert.equal(result.value[0]!.project_slug, "checkout-web");
  });

  it("paginates correctly", async () => {
    let page = 0;
    mockFetchImpl = async () => {
      page++;
      if (page === 1) {
        return new Response(
          JSON.stringify({
            data: {
              issues: {
                pageInfo: { hasNextPage: true, endCursor: "cur2" },
                nodes: [{ id: "i1", identifier: "ENG-10" }],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          data: {
            issues: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ id: "i2", identifier: "ENG-11" }],
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };
    const result = await client.fetchIssuesByStates("my-project", ["Done"]);
    assert.ok(result.ok);
    assert.equal(result.value.length, 2);
  });
});
