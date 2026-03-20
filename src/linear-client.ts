// ============================================================
// Conductor TypeScript – Linear GraphQL Client
// ============================================================

import type { Issue, Cycle, TrackerError, Result } from "./types.js";
import { ok, err } from "./types.js";

const DEFAULT_ENDPOINT = "https://api.linear.app/graphql";
const NETWORK_TIMEOUT_MS = 30000;

// --------------- GraphQL queries ---------------

const ACTIVE_CYCLE_QUERY = `
query ActiveCycle($teamKey: String!) {
  team(key: $teamKey) {
    id
    activeCycle {
      id
      number
      name
      startsAt
      endsAt
    }
  }
}
`;

const CYCLE_PROJECT_ISSUES_QUERY = `
query CycleProjectIssues(
  $cycleId: String!
  $projectSlug: String!
  $states: [String!]!
  $cursor: String
) {
  cycle(id: $cycleId) {
    issues(
      filter: {
        state: { name: { in: $states } }
        project: { slugId: { eq: $projectSlug } }
      }
      first: 50
      after: $cursor
    ) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        identifier
        title
        description
        priority
        url
        branchName
        createdAt
        updatedAt
        state { name }
        project { id slugId name }
        labels { nodes { name } }
        relations {
          nodes {
            type
            relatedIssue { id identifier state { name } }
          }
        }
        cycle { id number name }
      }
    }
  }
}
`;

const ISSUE_STATES_QUERY = `
query IssueStates($ids: [ID!]!) {
  issues(filter: { id: { in: $ids } }) {
    nodes {
      id
      identifier
      state { name }
      project { slugId }
      cycle { id }
    }
  }
}
`;

const TERMINAL_ISSUES_QUERY = `
query TerminalIssues($projectSlug: String!, $states: [String!]!, $cursor: String) {
  issues(
    filter: {
      state: { name: { in: $states } }
      project: { slugId: { eq: $projectSlug } }
    }
    first: 50
    after: $cursor
  ) {
    pageInfo { hasNextPage endCursor }
    nodes { id identifier }
  }
}
`;

// --------------- HTTP helper ---------------

interface GraphQLResponse {
  data?: unknown;
  errors?: Array<{ message: string }>;
}

async function gql(
  endpoint: string,
  apiKey: string,
  query: string,
  variables: Record<string, unknown>
): Promise<Result<unknown, TrackerError>> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), NETWORK_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: apiKey,
      },
      body: JSON.stringify({ query, variables }),
      signal: ac.signal,
    });
  } catch (cause) {
    clearTimeout(timer);
    return err({
      kind: "linear_api_request",
      message: `Network error: ${(cause as Error).message}`,
      cause,
    });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    return err({
      kind: "linear_api_status",
      message: `HTTP ${res.status} from Linear API`,
    });
  }

  let body: GraphQLResponse;
  try {
    body = (await res.json()) as GraphQLResponse;
  } catch (cause) {
    return err({
      kind: "linear_unknown_payload",
      message: "Failed to parse JSON response from Linear",
      cause,
    });
  }

  if (body.errors && body.errors.length > 0) {
    return err({
      kind: "linear_graphql_errors",
      message: body.errors.map((e) => e.message).join("; "),
    });
  }

  if (body.data === undefined) {
    return err({
      kind: "linear_unknown_payload",
      message: "Linear response missing data field",
    });
  }

  return ok(body.data);
}

// --------------- Normalization ---------------

function normalizeIssue(node: Record<string, unknown>): Issue {
  const state =
    node["state"] &&
    typeof (node["state"] as Record<string, unknown>)["name"] === "string"
      ? ((node["state"] as Record<string, unknown>)["name"] as string)
      : "";

  const project = node["project"] as Record<string, unknown> | null | undefined;
  const project_id = project?.["id"] as string | null ?? null;
  const project_slug = project?.["slugId"] as string | null ?? null;

  const cycle = node["cycle"] as Record<string, unknown> | null | undefined;
  const cycle_id = (cycle?.["id"] as string | null) ?? "";
  const cycle_number = cycle?.["number"] as number | null | undefined;
  const cycle_name_raw = cycle?.["name"] as string | null | undefined;
  const cycle_name = cycle_name_raw
    ? cycle_name_raw
    : cycle_number != null
    ? `Cycle #${cycle_number}`
    : null;

  const labelsObj = node["labels"] as
    | { nodes: Array<Record<string, unknown>> }
    | null
    | undefined;
  const labels: string[] = labelsObj?.nodes
    ? labelsObj.nodes
        .map((l) => (typeof l["name"] === "string" ? l["name"].toLowerCase() : null))
        .filter((l): l is string => l !== null)
    : [];

  const relationsObj = node["relations"] as
    | { nodes: Array<Record<string, unknown>> }
    | null
    | undefined;
  const blocked_by =
    relationsObj?.nodes
      ?.filter((r) => r["type"] === "blocks")
      .map((r) => {
        const related = r["relatedIssue"] as
          | Record<string, unknown>
          | null
          | undefined;
        return {
          id: (related?.["id"] as string | null) ?? null,
          identifier: (related?.["identifier"] as string | null) ?? null,
          state:
            related?.["state"] &&
            typeof (related["state"] as Record<string, unknown>)["name"] === "string"
              ? ((related["state"] as Record<string, unknown>)["name"] as string)
              : null,
        };
      }) ?? [];

  const priorityRaw = node["priority"];
  const priority =
    typeof priorityRaw === "number" && Number.isInteger(priorityRaw)
      ? priorityRaw
      : null;

  return {
    id: node["id"] as string,
    identifier: node["identifier"] as string,
    title: (node["title"] as string) ?? "",
    description:
      typeof node["description"] === "string" ? node["description"] : null,
    priority,
    state,
    branch_name:
      typeof node["branchName"] === "string" ? node["branchName"] : null,
    url: typeof node["url"] === "string" ? node["url"] : null,
    labels,
    project_id,
    project_slug,
    cycle_id,
    cycle_name,
    blocked_by,
    created_at:
      typeof node["createdAt"] === "string" ? node["createdAt"] : null,
    updated_at:
      typeof node["updatedAt"] === "string" ? node["updatedAt"] : null,
  };
}

// --------------- Linear Client Class ---------------

export class LinearClient {
  private endpoint: string;
  private apiKey: string;

  constructor(endpoint: string, apiKey: string) {
    this.endpoint = endpoint;
    this.apiKey = apiKey;
  }

  /**
   * Resolve the active cycle for a team.
   * Returns null if no active cycle.
   * Returns error if team not found.
   */
  async resolveActiveCycle(
    teamKey: string
  ): Promise<Result<Cycle | null, TrackerError>> {
    const result = await gql(this.endpoint, this.apiKey, ACTIVE_CYCLE_QUERY, {
      teamKey,
    });

    if (!result.ok) return result;

    const data = result.value as Record<string, unknown>;
    const team = data["team"] as Record<string, unknown> | null | undefined;

    if (!team) {
      return err({
        kind: "team_not_found",
        message: `Team with key '${teamKey}' not found`,
      });
    }

    const activeCycle = team["activeCycle"] as
      | Record<string, unknown>
      | null
      | undefined;

    if (!activeCycle) {
      return ok(null);
    }

    const cycle: Cycle = {
      id: activeCycle["id"] as string,
      number: activeCycle["number"] as number,
      name:
        typeof activeCycle["name"] === "string" ? activeCycle["name"] : null,
      starts_at: activeCycle["startsAt"] as string,
      ends_at: activeCycle["endsAt"] as string,
      is_active: true,
    };

    return ok(cycle);
  }

  /**
   * Fetch candidate issues in the active cycle filtered by project slug and states.
   * Paginated with page size 50.
   */
  async fetchCandidateIssues(
    cycleId: string,
    projectSlug: string,
    activeStates: string[]
  ): Promise<Result<Issue[], TrackerError>> {
    const issues: Issue[] = [];
    let cursor: string | null = null;

    while (true) {
      const variables: Record<string, unknown> = {
        cycleId,
        projectSlug,
        states: activeStates,
      };
      if (cursor) variables["cursor"] = cursor;

      const result = await gql(
        this.endpoint,
        this.apiKey,
        CYCLE_PROJECT_ISSUES_QUERY,
        variables
      );

      if (!result.ok) return result;

      const data = result.value as Record<string, unknown>;
      const cycle = data["cycle"] as Record<string, unknown> | null | undefined;

      if (!cycle) {
        // Cycle not found – return empty (no issues)
        return ok([]);
      }

      const issuesConn = cycle["issues"] as
        | {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: Array<Record<string, unknown>>;
          }
        | null
        | undefined;

      if (!issuesConn) {
        return err({
          kind: "linear_unknown_payload",
          message: "Unexpected payload structure for CycleProjectIssues",
        });
      }

      for (const node of issuesConn.nodes) {
        issues.push(normalizeIssue(node));
      }

      if (!issuesConn.pageInfo.hasNextPage) break;

      if (!issuesConn.pageInfo.endCursor) {
        return err({
          kind: "linear_missing_end_cursor",
          message: "hasNextPage is true but endCursor is missing",
        });
      }

      cursor = issuesConn.pageInfo.endCursor;
    }

    return ok(issues);
  }

  /**
   * Fetch current states for specific issue IDs (reconciliation).
   * Includes project { slugId } and cycle { id } for membership verification.
   */
  async fetchIssueStatesByIds(
    issueIds: string[]
  ): Promise<Result<Issue[], TrackerError>> {
    if (issueIds.length === 0) return ok([]);

    const result = await gql(
      this.endpoint,
      this.apiKey,
      ISSUE_STATES_QUERY,
      { ids: issueIds }
    );

    if (!result.ok) return result;

    const data = result.value as Record<string, unknown>;
    const issuesConn = data["issues"] as
      | { nodes: Array<Record<string, unknown>> }
      | null
      | undefined;

    if (!issuesConn) {
      return err({
        kind: "linear_unknown_payload",
        message: "Unexpected payload structure for IssueStates",
      });
    }

    const issues: Issue[] = issuesConn.nodes.map((node) => {
      const state =
        node["state"] &&
        typeof (node["state"] as Record<string, unknown>)["name"] === "string"
          ? ((node["state"] as Record<string, unknown>)["name"] as string)
          : "";

      const project = node["project"] as Record<string, unknown> | null | undefined;
      const project_slug = (project?.["slugId"] as string | null) ?? null;

      const cycle = node["cycle"] as Record<string, unknown> | null | undefined;
      const cycle_id = (cycle?.["id"] as string | null) ?? "";

      return {
        id: node["id"] as string,
        identifier: node["identifier"] as string,
        title: "",
        description: null,
        priority: null,
        state,
        branch_name: null,
        url: null,
        labels: [],
        project_id: null,
        project_slug,
        cycle_id,
        cycle_name: null,
        blocked_by: [],
        created_at: null,
        updated_at: null,
      } satisfies Issue;
    });

    return ok(issues);
  }

  /**
   * Fetch issues in terminal states for the configured project (startup cleanup).
   * Paginated with page size 50.
   */
  async fetchIssuesByStates(
    projectSlug: string,
    stateNames: string[]
  ): Promise<Result<Issue[], TrackerError>> {
    const issues: Issue[] = [];
    let cursor: string | null = null;

    while (true) {
      const variables: Record<string, unknown> = {
        projectSlug,
        states: stateNames,
      };
      if (cursor) variables["cursor"] = cursor;

      const result = await gql(
        this.endpoint,
        this.apiKey,
        TERMINAL_ISSUES_QUERY,
        variables
      );

      if (!result.ok) return result;

      const data = result.value as Record<string, unknown>;
      const issuesConn = data["issues"] as
        | {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: Array<Record<string, unknown>>;
          }
        | null
        | undefined;

      if (!issuesConn) {
        return err({
          kind: "linear_unknown_payload",
          message: "Unexpected payload structure for TerminalIssues",
        });
      }

      for (const node of issuesConn.nodes) {
        issues.push({
          id: node["id"] as string,
          identifier: node["identifier"] as string,
          title: "",
          description: null,
          priority: null,
          state: "",
          branch_name: null,
          url: null,
          labels: [],
          project_id: null,
          project_slug: projectSlug,
          cycle_id: "",
          cycle_name: null,
          blocked_by: [],
          created_at: null,
          updated_at: null,
        });
      }

      if (!issuesConn.pageInfo.hasNextPage) break;

      if (!issuesConn.pageInfo.endCursor) {
        return err({
          kind: "linear_missing_end_cursor",
          message: "hasNextPage is true but endCursor is missing",
        });
      }

      cursor = issuesConn.pageInfo.endCursor;
    }

    return ok(issues);
  }
}
