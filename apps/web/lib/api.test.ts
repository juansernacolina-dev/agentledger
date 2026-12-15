import { describe, expect, it, vi } from "vitest";
import { ApiError, apiConfigFromEnv, ApiUnavailableError, createApiClient } from "./api";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("apiConfigFromEnv", () => {
  it("defaults to the local API and treats a blank token as missing", () => {
    expect(apiConfigFromEnv({})).toEqual({ baseUrl: "http://localhost:4000", token: null });
    expect(apiConfigFromEnv({ AGENTLEDGER_API_URL: "http://api:4000///", AGENTLEDGER_API_TOKEN: "  " })).toEqual({
      baseUrl: "http://api:4000",
      token: null,
    });
  });
});

describe("createApiClient", () => {
  const config = { baseUrl: "http://api.test", token: "alk_example" };

  it("sends the bearer token and the run list query", async () => {
    const fetchImpl = vi.fn(async () => json(200, { runs: [], nextCursor: null }));
    const client = createApiClient(config, fetchImpl);

    await client.listRuns("ws_acme000001", { status: "failed", agentId: "agt_refund0001", cursor: "abc", limit: 25 });

    expect(fetchImpl).toHaveBeenCalledWith(
      "http://api.test/v1/workspaces/ws_acme000001/runs?agentId=agt_refund0001&status=failed&cursor=abc&limit=25",
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer alk_example" }),
        cache: "no-store",
      }),
    );
  });

  it("omits the query string when there are no filters", async () => {
    const fetchImpl = vi.fn(async (_input: string, _init?: RequestInit) => json(200, { runs: [], nextCursor: null }));
    await createApiClient(config, fetchImpl).listRuns("ws_acme000001");
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("http://api.test/v1/workspaces/ws_acme000001/runs");
  });

  it("asks for the evaluation list and a comparison of two evaluations", async () => {
    const fetchImpl = vi.fn(async (input: string, _init?: RequestInit) =>
      json(200, input.includes("comparisons") ? { verdict: "no_regressions", cases: [] } : { evaluationRuns: [] }),
    );
    const client = createApiClient(config, fetchImpl);

    expect(await client.listEvaluationRuns("ws_acme000001")).toEqual([]);
    await client.compareEvaluations("ws_acme000001", "evr_aaa111", "evr_bbb222");

    expect(fetchImpl.mock.calls.map((call) => call[0])).toEqual([
      "http://api.test/v1/workspaces/ws_acme000001/evaluation-runs?limit=50",
      "http://api.test/v1/workspaces/ws_acme000001/evaluation-comparisons?baseline=evr_aaa111&candidate=evr_bbb222",
    ]);
  });

  it("turns the error envelope into an ApiError", async () => {
    const fetchImpl = vi.fn(async () =>
      json(404, { error: { code: "workspace_not_found", message: "Workspace not found." } }),
    );
    const error = await createApiClient(config, fetchImpl)
      .getWorkspace("ws_other00001")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 404, code: "workspace_not_found", message: "Workspace not found." });
  });

  it("copes with error bodies that are not JSON", async () => {
    const fetchImpl = vi.fn(async () => new Response("bad gateway", { status: 502 }));
    await expect(createApiClient(config, fetchImpl).listWorkspaces()).rejects.toMatchObject({
      status: 502,
      code: "http_error",
    });
  });

  it("reports an unreachable API or a missing token without calling out", async () => {
    const failing = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(createApiClient(config, failing).listWorkspaces()).rejects.toBeInstanceOf(ApiUnavailableError);

    const unused = vi.fn();
    await expect(createApiClient({ ...config, token: null }, unused).listWorkspaces()).rejects.toBeInstanceOf(
      ApiUnavailableError,
    );
    expect(unused).not.toHaveBeenCalled();
  });

  it("lists approvals with filters and posts a decision as JSON", async () => {
    const fetchImpl = vi.fn(async (_input: string, _init?: RequestInit) => json(200, { approvals: [] }));
    const client = createApiClient(config, fetchImpl);
    await client.listApprovals("ws_acme000001", { status: "pending", runId: "run_demo000001", limit: 50 });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      "http://api.test/v1/workspaces/ws_acme000001/approvals?status=pending&runId=run_demo000001&limit=50",
    );
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBeUndefined();

    fetchImpl.mockResolvedValueOnce(json(200, { approval: {}, run: {}, lifecycle: {} }));
    await client.decideApproval("ws_acme000001", "apr_demo000001", { decision: "reject", note: "no" });
    const [url, init] = fetchImpl.mock.calls[1] ?? [];
    expect(url).toBe("http://api.test/v1/workspaces/ws_acme000001/approvals/apr_demo000001/decision");
    expect(init).toMatchObject({
      method: "POST",
      body: JSON.stringify({ decision: "reject", note: "no" }),
      headers: expect.objectContaining({ authorization: "Bearer alk_example", "content-type": "application/json" }),
    });
  });

  it("surfaces a refused decision with the API's code", async () => {
    const fetchImpl = vi.fn(async () => json(403, { error: { code: "self_approval", message: "no" } }));
    await expect(
      createApiClient(config, fetchImpl).decideApproval("ws_acme000001", "apr_demo000001", { decision: "approve" }),
    ).rejects.toMatchObject({ status: 403, code: "self_approval" });
  });
});
