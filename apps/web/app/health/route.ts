/**
 * Liveness check for the web container (Docker HEALTHCHECK, load balancers).
 * Answers without calling the API, so a slow API never restarts the web app.
 */
export const dynamic = "force-dynamic";

export function GET(): Response {
  return Response.json({ status: "ok" }, { headers: { "cache-control": "no-store" } });
}
