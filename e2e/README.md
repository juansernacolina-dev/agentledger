# End-to-end walkthrough

`pnpm e2e` builds the workspace and walks through the running product over HTTP: the built API (`apps/api/dist/main.js`) and the built web app (`next start`), backed by PostgreSQL. It is not part of `pnpm test`.

```bash
export DATABASE_URL=postgresql://agentledger:<password>@localhost:5432/agentledger_e2e
pnpm e2e                                  # build + walkthrough
pnpm --filter @agentledger/e2e e2e        # walkthrough only, after `pnpm build`
```

The global setup (`src/servers.ts`) applies the migrations, runs the demo seed (reading the fresh token it prints for each demo user), then starts the API and the web app on free local ports; the web app reads the API as the demo reviewer. Telemetry is off. Use a database of its own: the seed adds the demo workspaces, and every run adds its own agent, runs and evaluations, so the suite can be run again on the same database.

The walkthrough (`test/walkthrough.e2e.test.ts`) runs in order:

1. A missing token answers `401`; another tenant's admin gets the same `404` as for a workspace that does not exist; only admins list members.
2. An editor creates an agent and publishes immutable versions (`version_unchanged` for the same config in another key order, `version_conflict` for a stale `expectedLatestVersion`, `405 version_immutable` on delete).
3. A run is queued on the latest version, listed, cancelled, and then refuses trace events and a second cancel.
4. The seeded eight-step fixture trace comes back with its retry and 18 events, and without the fictional personal data planted in it.
5. Both versions of the demo refund agent are judged against the `support-desk` suite (v1: 20 passed; v2: 14 passed, 6 errored), and judging v1 again gives the same outcomes on new runs.
6. The comparison of v1 and v2 is `regressed` with exactly the errored cases; v1 against v1 has no regressions.
7. The approval requests opened by the evaluation's paused runs: the run's creator is refused (`self_approval`), a reviewer approves (the note is redacted, the run resumes) and rejects another with a note (the run fails); a second decision answers `approval_not_pending`.
8. The web app shows the run list, the redacted trace, the regressed cases and the decided request, never includes the API token, and shows nothing of Acme under another workspace.
