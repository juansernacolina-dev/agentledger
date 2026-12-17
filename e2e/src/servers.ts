import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { GlobalSetupContext } from "vitest/node";

/**
 * Global setup for the end-to-end run. Against the PostgreSQL database in
 * `DATABASE_URL` it applies the migrations and runs the demo seed (which
 * prints a fresh API token per demo user), then starts the built API
 * (`apps/api/dist/main.js`) and the built web app (`next start`) on free
 * local ports. The web app reads the API as the demo reviewer. Tests get the
 * base URLs and tokens through `inject(…)`.
 *
 * Nothing here builds code: run `pnpm build` first (`pnpm e2e` does).
 */

export interface DemoTokens {
  admin: string;
  editor: string;
  reviewer: string;
  globexAdmin: string;
}

declare module "vitest" {
  export interface ProvidedContext {
    apiUrl: string;
    webUrl: string;
    tokens: DemoTokens;
  }
}

const root = fileURLToPath(new URL("../../", import.meta.url));
const apiDir = `${root}apps/api/`;
const webDir = `${root}apps/web/`;

/** Demo users of the seed (`apps/api/src/seed.ts`), by the email it prints next to each token. */
const demoEmails: Record<keyof DemoTokens, string> = {
  admin: "ava.admin@example.test",
  editor: "elias.editor@example.test",
  reviewer: "rina.reviewer@example.test",
  globexAdmin: "gus.admin@example.test",
};

interface Running {
  name: string;
  child: ChildProcess;
  output: string[];
}

const running: Running[] = [];

export default async function setup({ provide }: GlobalSetupContext) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not set: point it at an empty or already migrated PostgreSQL database.");
  }
  for (const file of [`${apiDir}dist/main.js`, `${apiDir}dist/seed.js`, `${webDir}.next/BUILD_ID`]) {
    if (!existsSync(file)) throw new Error(`${file} is missing: run \`pnpm build\` first.`);
  }

  // Telemetry stays off: the walkthrough checks behaviour, not exporters.
  const env = { ...process.env, DATABASE_URL: databaseUrl, NODE_ENV: "production", AGENTLEDGER_OTEL: "off" };
  await runOnce("migrate", [packageFile("prisma", "build/index.js", apiDir), "migrate", "deploy"], apiDir, env);
  const seedOutput = await runOnce("seed", [`${apiDir}dist/seed.js`], apiDir, env);
  const tokens = tokensFrom(seedOutput);

  const apiPort = await freePort();
  const apiUrl = `http://127.0.0.1:${apiPort}`;
  start("api", [`${apiDir}dist/main.js`], apiDir, { ...env, API_PORT: String(apiPort) });
  await waitForHealth("api", `${apiUrl}/health`);

  const webPort = await freePort();
  const webUrl = `http://127.0.0.1:${webPort}`;
  start(
    "web",
    [packageFile("next", "dist/bin/next", webDir), "start", "--hostname", "127.0.0.1", "--port", String(webPort)],
    webDir,
    { ...env, AGENTLEDGER_API_URL: apiUrl, AGENTLEDGER_API_TOKEN: tokens.reviewer },
  );
  await waitForHealth("web", `${webUrl}/health`);

  provide("apiUrl", apiUrl);
  provide("webUrl", webUrl);
  provide("tokens", tokens);

  return async () => {
    await Promise.all(running.map(stop));
  };
}

/** The token printed after each demo user's email in the seed output. */
function tokensFrom(output: string): DemoTokens {
  const tokens = {} as DemoTokens;
  for (const [key, email] of Object.entries(demoEmails) as [keyof DemoTokens, string][]) {
    const line = output.split("\n").find((candidate) => candidate.trim().startsWith(email));
    const token = line?.trim().split(/\s+/)[1];
    if (token === undefined || !token.startsWith("alk_")) throw new Error(`the seed printed no token for ${email}`);
    tokens[key] = token;
  }
  return tokens;
}

/** Path of a file inside a package, found the way the app depending on it would find it. */
function packageFile(name: string, file: string, fromDir: string): string {
  const manifest = createRequire(join(fromDir, "package.json")).resolve(`${name}/package.json`);
  return join(dirname(manifest), file);
}

function runOnce(name: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdout: string[] = [];
    const output: string[] = [];
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout.push(chunk.toString());
      output.push(chunk.toString());
    });
    child.stderr.on("data", (chunk: Buffer) => output.push(chunk.toString()));
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve(stdout.join(""));
      else reject(new Error(`${name} exited with ${code}:\n${redactTokens(output.join(""))}`));
    });
  });
}

function start(name: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const output: string[] = [];
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  running.push({ name, child, output });
}

async function waitForHealth(name: string, url: string, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  const server = running.find((r) => r.name === name);
  while (Date.now() < deadline) {
    if (server && server.child.exitCode !== null) break;
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await Promise.all(running.map(stop));
  throw new Error(`${name} did not become healthy at ${url}:\n${redactTokens(server?.output.join("").slice(-4000) ?? "")}`);
}

const redactTokens = (text: string) => text.replace(/alk_[a-z0-9]+/g, "alk_…");

function stop({ child }: Running): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") resolve(address.port);
        else reject(new Error("no port"));
      });
    });
  });
}
