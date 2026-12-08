import type { EvaluationCaseOutcome } from "../store/types.js";

export class IncompleteEvaluationError extends Error {
  constructor(
    readonly recorded: number,
    readonly total: number,
  ) {
    super(`Only ${recorded} of ${total} cases have a result.`);
    this.name = "IncompleteEvaluationError";
  }
}

/**
 * Totals per outcome for a finished evaluation. Every case must have a result,
 * so the counts always add up to the suite version's case count.
 */
export function countCaseOutcomes(
  results: readonly { outcome: EvaluationCaseOutcome }[],
  casesTotal: number,
): { passed: number; failed: number; errored: number } {
  if (results.length !== casesTotal) throw new IncompleteEvaluationError(results.length, casesTotal);
  const count = (outcome: EvaluationCaseOutcome) => results.filter((result) => result.outcome === outcome).length;
  return { passed: count("passed"), failed: count("failed"), errored: count("error") };
}
