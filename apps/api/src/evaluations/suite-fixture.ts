import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parseEvaluationSuite, type EvaluationSuite } from "@agentledger/contracts";

const require = createRequire(import.meta.url);

/** Reads and validates an evaluation suite shipped with `@agentledger/contracts`. */
export function readEvaluationSuiteFixture(name: string): EvaluationSuite {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error(`Invalid suite fixture name "${name}".`);
  const path = require.resolve(`@agentledger/contracts/fixtures/evaluations/${name}.json`);
  const result = parseEvaluationSuite(JSON.parse(readFileSync(path, "utf8")));
  if (!result.ok) {
    const issues = result.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
    throw new Error(`Evaluation suite fixture ${name} is invalid: ${issues}`);
  }
  return result.suite;
}
