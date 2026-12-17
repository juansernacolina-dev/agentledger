import { AgentModelSchema, AgentVersionConfigSchema } from "@agentledger/contracts";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Keeps docs/operations/{providers,recovery}.md equal to the code: the model
 * providers of the contract, every environment variable a process reads, and
 * the error codes the recovery guide tells operators about.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");

/** Rows of the Markdown table between `<!-- name:start -->` and `<!-- name:end -->`. */
function tableRows(markdown: string, name: string): string[][] {
  const start = markdown.indexOf(`<!-- ${name}:start -->`);
  const end = markdown.indexOf(`<!-- ${name}:end -->`);
  if (start < 0 || end < start) throw new Error(`missing ${name} markers`);
  return markdown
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

const backticked = (cell: string) => [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "");

function sourceFiles(dir: string): string[] {
  const full = join(root, dir);
  return readdirSync(full).flatMap((name) => {
    const path = join(dir, name);
    if (name === "node_modules" || name === "dist" || name === ".next") return [];
    if (statSync(join(root, path)).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|mjs|prisma)$/.test(name) ? [path] : [];
  });
}

const scanned = [
  "apps/api/src",
  "apps/api/prisma",
  "apps/worker/src",
  "apps/web/lib",
  "apps/web/app",
  "packages/contracts/src",
  "packages/telemetry/src",
].flatMap(sourceFiles);

/** Variables read as `env.NAME`, `process.env.NAME` or Prisma's `env("NAME")`. */
function variablesReadInSource(): Set<string> {
  const names = new Set<string>();
  for (const file of scanned) {
    const text = read(file);
    for (const match of text.matchAll(/\benv\.([A-Z][A-Z0-9_]*)/g)) names.add(match[1] ?? "");
    for (const match of text.matchAll(/\benv\("([A-Z][A-Z0-9_]*)"\)/g)) names.add(match[1] ?? "");
  }
  return names;
}

describe("docs/operations/providers.md", () => {
  const doc = read("docs/operations/providers.md");

  it("lists exactly the contract's model providers, fixture first", () => {
    const providers = tableRows(doc, "providers").map((row) => backticked(row[0] ?? "")[0]);
    expect(providers).toEqual([...AgentModelSchema.shape.provider.options]);
    expect(providers[0]).toBe("fixture");
  });

  it("is right that a version config cannot carry a key", () => {
    const config = {
      model: { provider: "anthropic", name: "m", temperature: 0, maxOutputTokens: 10 },
      instructions: "Answer.",
      tools: [],
      budget: { maxSteps: 4, maxDurationMs: 1000, maxRetries: 0 },
    };
    expect(AgentVersionConfigSchema.safeParse(config).success).toBe(true);
    expect(AgentVersionConfigSchema.safeParse({ ...config, apiKey: "planted" }).success).toBe(false);
    expect(
      AgentVersionConfigSchema.safeParse({ ...config, model: { ...config.model, apiKey: "planted" } }).success,
    ).toBe(false);
  });

  it("documents every variable the processes read, and no app variable they don't", () => {
    const rows = tableRows(doc, "settings");
    const documented = new Map<string, string>();
    for (const row of rows) {
      for (const name of backticked(row[0] ?? "")) documented.set(name, row[1] ?? "");
    }

    const read = variablesReadInSource();
    expect(read.size).toBeGreaterThan(5);
    for (const name of read) {
      expect(documented.has(name), `${name} is read but not documented`).toBe(true);
      expect(documented.get(name), `${name} is read by an app`).toMatch(/\b(api|worker|web)\b/);
    }
    for (const [name, readBy] of documented) {
      if (name.endsWith("*")) continue; // exporter settings, parsed by the OpenTelemetry SDK
      if (/\b(api|worker|web)\b/.test(readBy)) {
        expect(read.has(name), `${name} is documented as read but nothing reads it`).toBe(true);
      } else {
        expect(read.has(name), `${name} is read by an app but documented as ${readBy}`).toBe(false);
      }
    }
  });

  it("lists every variable of .env.example", () => {
    const documented = tableRows(doc, "settings").flatMap((row) => backticked(row[0] ?? ""));
    const example = read(".env.example")
      .split("\n")
      .map((line) => /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1])
      .filter((name): name is string => name !== undefined);
    expect(example.length).toBeGreaterThan(5);
    for (const name of example) expect(documented, name).toContain(name);
  });
});

describe("docs/operations/recovery.md", () => {
  const doc = read("docs/operations/recovery.md");

  it("only names error codes the API can answer", () => {
    const api = scanned.filter((file) => file.startsWith("apps/api/src")).map(read).join("\n");
    const codes = tableRows(doc, "codes").map((row) => backticked(row[0] ?? "")[0] ?? "");
    expect(codes.length).toBeGreaterThan(5);
    for (const code of codes) expect(api, code).toContain(`"${code}"`);
  });

  it("documents the resume route the API registers", () => {
    expect(doc).toContain("/evaluation-runs/<evaluationRunId>/resume");
    expect(read("apps/api/src/routes/evaluations.ts")).toContain(
      '"/v1/workspaces/:workspaceId/evaluation-runs/:evaluationRunId/resume"',
    );
  });
});
