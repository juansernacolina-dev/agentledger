import { ApiError, ApiUnavailableError } from "../lib/api";

/** Explains why the API could not answer, without leaking the token. */
export function ApiProblem({ error }: { error: unknown }) {
  if (error instanceof ApiUnavailableError) {
    return (
      <div role="alert" className="notice">
        <p>{error.message}</p>
        <p>
          Set <code>AGENTLEDGER_API_URL</code> and <code>AGENTLEDGER_API_TOKEN</code> (one of the tokens printed by{" "}
          <code>pnpm --filter @agentledger/api db:seed</code>) and reload.
        </p>
      </div>
    );
  }
  if (error instanceof ApiError && error.status === 401) {
    return (
      <div role="alert" className="notice">
        <p>The API rejected the configured token ({error.code}). Check AGENTLEDGER_API_TOKEN.</p>
      </div>
    );
  }
  if (error instanceof ApiError) {
    return (
      <div role="alert" className="notice">
        <p>
          The API answered {error.status} ({error.code}): {error.message}
        </p>
      </div>
    );
  }
  throw error;
}
