import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { hashToken } from "../src/auth/tokens.js";
import { WORKSPACE_ROLES, type WorkspaceRole } from "../src/auth/roles.js";
import { buildServer } from "../src/server.js";
import {
  InMemoryAgentStore,
  InMemoryEvaluationStore,
  InMemoryRunStore,
  InMemoryTraceStore,
  InMemoryWorkspaceStore,
} from "../src/store/memory.js";

/**
 * Keeps docs/api.md equal to the API: the endpoint table lists exactly the
 * registered routes, each route's documented access rule is what the API
 * enforces (probed with one member per role), and the error table lists
 * every error code the API answers with its status.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url));
const doc = readFileSync(join(root, "docs/api.md"), "utf8");

/** Rows of the Markdown table between `<!-- name:start -->` and `<!-- name:end -->`, header and divider dropped. */
function tableRows(name: string): string[][] {
  const start = doc.indexOf(`<!-- ${name}:start -->`);
  const end = doc.indexOf(`<!-- ${name}:end -->`);
  if (start < 0 || end < start) throw new Error(`missing ${name} markers in docs/api.md`);
  return doc
    .slice(start, end)
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .slice(2)
    .map((line) =>
      line
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim()),
    );
}

const unquote = (cell: string) => cell.replace(/^`|`$/g, "");

type Access = "public" | "signed in" | WorkspaceRole;

interface DocumentedRoute {
  method: string;
  path: string;
  access: Access;
}

function documentedRoutes(): DocumentedRoute[] {
  return tableRows("endpoints").map(([method = "", path = "", access = ""]) => ({
    method,
    path: unquote(path),
    access: access as Access,
  }));
}

const WS = "ws_docsprobe00";
const tokenOf = (role: WorkspaceRole) => `alk_docs${role.padEnd(44, "0")}`;

function probeServer(onRoute?: (route: { method: string; url: string }) => void) {
  const store = new InMemoryWorkspaceStore().addWorkspace({
    id: WS,
    slug: "docs-probe",
    name: "Docs probe",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  for (const role of WORKSPACE_ROLES) {
    const userId = `usr_docs${role}`;
    store
      .addUser({ id: userId, email: `${role}@example.test`, displayName: role })
      .addMembership(WS, userId, role)
      .addToken(hashToken(tokenOf(role)), userId);
  }
  const runs = new InMemoryRunStore();
  return buildServer({
    store,
    agents: new InMemoryAgentStore(),
    runs,
    approvals: runs,
    traces: new InMemoryTraceStore(runs),
    evaluations: new InMemoryEvaluationStore(),
    logger: false,
    ...(onRoute === undefined ? {} : { onRoute }),
  });
}

/** A concrete URL for a route pattern: the probe workspace and well-formed IDs that do not exist. */
function concreteUrl(path: string): string {
  const ids: Record<string, string> = {
    workspaceId: WS,
    agentId: "agt_docsmissing00",
    version: "1",
    runId: "run_docsmissing00",
    approvalId: "apr_docsmissing00",
    suiteId: "evs_docsmissing00",
    evaluationRunId: "evr_docsmissing00",
  };
  const url = path.replace(/:([A-Za-z]+)/g, (_match, name: string) => {
    const id = ids[name];
    if (id === undefined) throw new Error(`no probe value for :${name}`);
    return id;
  });
  // The comparison route needs both IDs before it looks anything up.
  return url.endsWith("/evaluation-comparisons")
    ? `${url}?baseline=evr_docsmissing00&candidate=evr_docsmissing01`
    : url;
}

describe("docs/api.md", () => {
  it("documents exactly the registered routes, once each", async () => {
    const registered: string[] = [];
    const app = probeServer((route) => registered.push(`${route.method} ${route.url}`));
    await app.ready();
    await app.close();

    const documented = documentedRoutes().map((route) => `${route.method} ${route.path}`);
    expect(new Set(documented).size).toBe(documented.length);
    expect([...documented].sort()).toEqual([...registered].sort());
  });

  it("states the access rule each route enforces", async () => {
    const app = probeServer();
    const levels = new Set<string>(["public", "signed in", ...WORKSPACE_ROLES]);
    for (const route of documentedRoutes()) {
      const label = `${route.method} ${route.path}`;
      expect(levels.has(route.access), `${label}: unknown access "${route.access}"`).toBe(true);
      const call = (token: string | null) =>
        app.inject({
          method: route.method as "GET",
          url: concreteUrl(route.path),
          headers: token === null ? {} : { authorization: `Bearer ${token}` },
          ...(route.method === "GET" || route.method === "DELETE" ? {} : { payload: {} }),
        });

      const anonymous = await call(null);
      if (route.access === "public") {
        expect(anonymous.statusCode, label).not.toBe(401);
        continue;
      }
      expect(anonymous.statusCode, label).toBe(401);
      expect(anonymous.json().error.code, label).toBe("unauthorized");

      const required = route.access === "signed in" ? "viewer" : route.access;
      for (const role of WORKSPACE_ROLES) {
        const res = await call(tokenOf(role));
        const refused = res.statusCode === 403 && res.json().error.code === "forbidden";
        const allowed = WORKSPACE_ROLES.indexOf(role) >= WORKSPACE_ROLES.indexOf(required);
        expect(refused, `${label} as ${role}: ${res.statusCode} ${res.body}`).toBe(!allowed);
        expect(res.statusCode, `${label} as ${role}`).toBeLessThan(500);
      }
    }
    await app.close();
  });

  it("lists every error code the API sends, with its status", () => {
    const rows = tableRows("errors").map(([status = "", code = ""]) => ({ status: Number(status), code: unquote(code) }));
    const documented = new Map(rows.map((row) => [row.code, row.status]));
    expect(documented.size).toBe(rows.length);

    const sources = [...sourceFiles("apps/api/src"), ...sourceFiles("packages/contracts/src")].map((file) =>
      readFileSync(join(root, file), "utf8"),
    );

    // Every literal `new HttpError(status, "code", …)` is documented with that status.
    const thrown = new Map<string, number>();
    for (const text of sources) {
      for (const match of text.matchAll(/HttpError\(\s*(\d{3}),\s*"([a-z_]+)"/g)) {
        thrown.set(match[2] ?? "", Number(match[1]));
      }
    }
    expect(thrown.size).toBeGreaterThan(20);
    for (const [code, status] of thrown) expect(documented.get(code), code).toBe(status);

    // Every documented code is a string the API source actually contains.
    const all = sources.join("\n");
    for (const { code } of rows) expect(all.includes(`"${code}"`), code).toBe(true);
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(join(root, dir)).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(join(root, path)).isDirectory()) return sourceFiles(path);
    return name.endsWith(".ts") ? [path] : [];
  });
}
