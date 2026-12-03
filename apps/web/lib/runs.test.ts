import { describe, expect, it } from "vitest";
import type { AgentView, RunView } from "./api";
import {
  agentLabel,
  formatDuration,
  formatTimestamp,
  parseRunListParams,
  runDuration,
  runListHref,
  timingLabel,
} from "./runs";

function view(overrides: Partial<RunView["run"]> = {}, lifecycle: Partial<RunView["lifecycle"]> = {}): RunView {
  return {
    run: {
      contractVersion: 1,
      id: "run_demo000001",
      workspaceId: "ws_acme000001",
      agent: { definitionId: "agt_refund0001", versionId: "agv_refund0001", version: 2 },
      status: "succeeded",
      timingSource: "measured",
      budget: { maxSteps: 10, maxDurationMs: 60_000, maxRetries: 1 },
      createdAt: "2026-11-25T14:03:00.000Z",
      finishedAt: "2026-11-25T14:03:04.250Z",
      steps: [],
      ...overrides,
    },
    lifecycle: {
      createdById: "usr_alice00001",
      startedAt: "2026-11-25T14:03:01.000Z",
      failureReason: null,
      ...lifecycle,
    },
  };
}

describe("parseRunListParams", () => {
  it("keeps valid filters and cursor", () => {
    expect(parseRunListParams({ status: "failed", agent: "agt_refund0001", cursor: "eyJhIjoxfQ" })).toEqual({
      status: "failed",
      agentId: "agt_refund0001",
      cursor: "eyJhIjoxfQ",
    });
  });

  it("drops unknown statuses, malformed agent IDs and odd cursors", () => {
    expect(parseRunListParams({ status: "exploded", agent: "../agents", cursor: "a b" })).toEqual({});
    expect(parseRunListParams({ status: "", agent: "" })).toEqual({});
  });

  it("uses the first value of repeated parameters", () => {
    expect(parseRunListParams({ status: ["paused", "failed"] })).toEqual({ status: "paused" });
  });
});

describe("runListHref", () => {
  it("builds the list URL with only the set filters", () => {
    expect(runListHref("ws_acme000001", {})).toBe("/workspaces/ws_acme000001/runs");
    expect(runListHref("ws_acme000001", { status: "failed", agentId: "agt_refund0001", cursor: "abc" })).toBe(
      "/workspaces/ws_acme000001/runs?status=failed&agent=agt_refund0001&cursor=abc",
    );
  });

  it("round-trips through parseRunListParams", () => {
    const params = { status: "running", agentId: "agt_refund0001", cursor: "eyJ4IjoxfQ" } as const;
    const url = new URL(runListHref("ws_acme000001", params), "http://localhost");
    expect(parseRunListParams(Object.fromEntries(url.searchParams))).toEqual(params);
  });
});

describe("formatting", () => {
  it("prints timestamps in UTC with second precision", () => {
    expect(formatTimestamp("2026-11-25T15:03:07.900+01:00")).toBe("2026-11-25 14:03:07 UTC");
    expect(formatTimestamp(null)).toBe("—");
    expect(formatTimestamp("not a date")).toBe("—");
  });

  it("prints durations at a readable precision", () => {
    expect(formatDuration(0)).toBe("0 ms");
    expect(formatDuration(999)).toBe("999 ms");
    expect(formatDuration(3_250)).toBe("3.25 s");
    expect(formatDuration(42_100)).toBe("42.1 s");
    expect(formatDuration(125_000)).toBe("2 min 05 s");
  });
});

describe("runDuration", () => {
  it("measures a finished run from start to finish", () => {
    expect(runDuration(view())).toBe("3.25 s");
  });

  it("has no duration for queued, running or never-started runs", () => {
    expect(runDuration(view({ status: "queued", finishedAt: undefined }, { startedAt: null }))).toBe("—");
    expect(runDuration(view({ status: "running", finishedAt: undefined }))).toBe("in progress");
    expect(runDuration(view({ status: "cancelled" }, { startedAt: null }))).toBe("—");
  });

  it("does not present a fixture replay's wall clock as the run's duration", () => {
    const fixture = view({ timingSource: "fixture" });
    expect(runDuration(fixture)).toBe("see trace");
    expect(timingLabel(fixture.run)).toBe("Recorded (fixture)");
    expect(timingLabel(view().run)).toBe("Measured");
  });
});

describe("agentLabel", () => {
  it("uses the agent slug when known and the ID otherwise", () => {
    const agent: AgentView = {
      id: "agt_refund0001",
      slug: "refund-assistant",
      name: "Refund assistant",
      description: null,
      createdAt: "2026-11-25T10:00:00.000Z",
      latestVersion: 2,
    };
    expect(agentLabel(view().run, new Map([[agent.id, agent]]))).toBe("refund-assistant v2");
    expect(agentLabel(view().run, new Map())).toBe("agt_refund0001 v2");
  });
});
