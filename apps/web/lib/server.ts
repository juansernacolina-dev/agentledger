import "server-only";
import { apiConfigFromEnv, createApiClient } from "./api";

/** The API client for server components, configured from the environment. */
export const api = () => createApiClient(apiConfigFromEnv());
