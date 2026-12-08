-- CreateEnum
CREATE TYPE "EvaluationRunStatus" AS ENUM ('running', 'completed');

-- CreateEnum
CREATE TYPE "EvaluationMode" AS ENUM ('fixture');

-- CreateEnum
CREATE TYPE "EvaluationCaseOutcome" AS ENUM ('passed', 'failed', 'error');

-- CreateTable
CREATE TABLE "evaluation_suites" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "created_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "evaluation_suites_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "evaluation_suite_versions" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "suite_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "definition" JSONB NOT NULL,
    "definition_hash" TEXT NOT NULL,
    "case_count" INTEGER NOT NULL,
    "created_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "evaluation_suite_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "evaluation_runs" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "suite_version_id" TEXT NOT NULL,
    "agent_id" TEXT NOT NULL,
    "agent_version_id" TEXT NOT NULL,
    "mode" "EvaluationMode" NOT NULL,
    "status" "EvaluationRunStatus" NOT NULL DEFAULT 'running',
    "cases_total" INTEGER NOT NULL,
    "cases_passed" INTEGER,
    "cases_failed" INTEGER,
    "cases_errored" INTEGER,
    "created_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMP(3),

    CONSTRAINT "evaluation_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "evaluation_case_results" (
    "evaluation_run_id" TEXT NOT NULL,
    "case_key" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "run_id" TEXT NOT NULL,
    "outcome" "EvaluationCaseOutcome" NOT NULL,
    "assertions_passed" INTEGER NOT NULL,
    "assertions_failed" INTEGER NOT NULL,
    "assertions" JSONB NOT NULL,
    "error" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "evaluation_case_results_pkey" PRIMARY KEY ("evaluation_run_id","case_key")
);

-- CreateIndex
CREATE INDEX "evaluation_suites_created_by_id_idx" ON "evaluation_suites"("created_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "evaluation_suites_workspace_id_slug_key" ON "evaluation_suites"("workspace_id", "slug");

-- CreateIndex
CREATE UNIQUE INDEX "evaluation_suites_id_workspace_id_key" ON "evaluation_suites"("id", "workspace_id");

-- CreateIndex
CREATE INDEX "evaluation_suite_versions_workspace_id_idx" ON "evaluation_suite_versions"("workspace_id");

-- CreateIndex
CREATE INDEX "evaluation_suite_versions_created_by_id_idx" ON "evaluation_suite_versions"("created_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "evaluation_suite_versions_suite_id_version_key" ON "evaluation_suite_versions"("suite_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "evaluation_suite_versions_id_workspace_id_key" ON "evaluation_suite_versions"("id", "workspace_id");

-- CreateIndex
CREATE INDEX "evaluation_runs_workspace_id_created_at_id_idx" ON "evaluation_runs"("workspace_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "evaluation_runs_suite_version_id_idx" ON "evaluation_runs"("suite_version_id");

-- CreateIndex
CREATE INDEX "evaluation_runs_agent_version_id_agent_id_workspace_id_idx" ON "evaluation_runs"("agent_version_id", "agent_id", "workspace_id");

-- CreateIndex
CREATE INDEX "evaluation_runs_created_by_id_idx" ON "evaluation_runs"("created_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "evaluation_runs_id_workspace_id_key" ON "evaluation_runs"("id", "workspace_id");

-- CreateIndex
CREATE INDEX "evaluation_case_results_run_id_workspace_id_idx" ON "evaluation_case_results"("run_id", "workspace_id");

-- CreateIndex
CREATE INDEX "evaluation_case_results_workspace_id_idx" ON "evaluation_case_results"("workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "evaluation_case_results_evaluation_run_id_position_key" ON "evaluation_case_results"("evaluation_run_id", "position");

-- CreateIndex
CREATE UNIQUE INDEX "evaluation_case_results_run_id_key" ON "evaluation_case_results"("run_id");

-- AddForeignKey
ALTER TABLE "evaluation_suites" ADD CONSTRAINT "evaluation_suites_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_suites" ADD CONSTRAINT "evaluation_suites_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_suite_versions" ADD CONSTRAINT "evaluation_suite_versions_suite_id_workspace_id_fkey" FOREIGN KEY ("suite_id", "workspace_id") REFERENCES "evaluation_suites"("id", "workspace_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_suite_versions" ADD CONSTRAINT "evaluation_suite_versions_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_runs" ADD CONSTRAINT "evaluation_runs_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_runs" ADD CONSTRAINT "evaluation_runs_suite_version_id_workspace_id_fkey" FOREIGN KEY ("suite_version_id", "workspace_id") REFERENCES "evaluation_suite_versions"("id", "workspace_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_runs" ADD CONSTRAINT "evaluation_runs_agent_version_id_agent_id_workspace_id_fkey" FOREIGN KEY ("agent_version_id", "agent_id", "workspace_id") REFERENCES "agent_versions"("id", "agent_id", "workspace_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_runs" ADD CONSTRAINT "evaluation_runs_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_case_results" ADD CONSTRAINT "evaluation_case_results_evaluation_run_id_workspace_id_fkey" FOREIGN KEY ("evaluation_run_id", "workspace_id") REFERENCES "evaluation_runs"("id", "workspace_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_case_results" ADD CONSTRAINT "evaluation_case_results_run_id_workspace_id_fkey" FOREIGN KEY ("run_id", "workspace_id") REFERENCES "agent_runs"("id", "workspace_id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Suite and version invariants.
ALTER TABLE "evaluation_suite_versions" ADD CONSTRAINT "evaluation_suite_versions_version_check" CHECK ("version" >= 1);
ALTER TABLE "evaluation_suite_versions" ADD CONSTRAINT "evaluation_suite_versions_definition_hash_check"
  CHECK ("definition_hash" ~ '^[0-9a-f]{64}$');
ALTER TABLE "evaluation_suite_versions" ADD CONSTRAINT "evaluation_suite_versions_definition_check"
  CHECK (jsonb_typeof("definition") = 'object' AND "case_count" BETWEEN 1 AND 100);

-- Published suite versions are immutable: results must point at exactly the
-- cases and assertions they were judged by.
CREATE FUNCTION "evaluation_suite_versions_reject_change"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'evaluation suite version % is immutable; publish a new version instead', OLD."id"
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "evaluation_suite_versions_immutable"
BEFORE UPDATE OR DELETE ON "evaluation_suite_versions"
FOR EACH ROW EXECUTE FUNCTION "evaluation_suite_versions_reject_change"();

-- A completed evaluation has a finish time and counts that add up to its cases.
ALTER TABLE "evaluation_runs" ADD CONSTRAINT "evaluation_runs_completion_check"
  CHECK (
    ("status" = 'running'
      AND "finished_at" IS NULL AND "cases_passed" IS NULL AND "cases_failed" IS NULL AND "cases_errored" IS NULL)
    OR ("status" = 'completed'
      AND "finished_at" IS NOT NULL AND "finished_at" >= "created_at"
      AND "cases_passed" >= 0 AND "cases_failed" >= 0 AND "cases_errored" >= 0
      AND "cases_passed" + "cases_failed" + "cases_errored" = "cases_total")
  );
ALTER TABLE "evaluation_runs" ADD CONSTRAINT "evaluation_runs_cases_total_check"
  CHECK ("cases_total" BETWEEN 1 AND 100);

-- An evaluation only changes once: running -> completed with its counts.
-- It is never deleted.
CREATE FUNCTION "evaluation_runs_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'evaluation run % cannot be deleted', OLD."id"
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF OLD."status" <> 'running' OR NEW."status" <> 'completed'
    OR NEW."id" <> OLD."id"
    OR NEW."workspace_id" <> OLD."workspace_id"
    OR NEW."suite_version_id" <> OLD."suite_version_id"
    OR NEW."agent_id" <> OLD."agent_id"
    OR NEW."agent_version_id" <> OLD."agent_version_id"
    OR NEW."mode" <> OLD."mode"
    OR NEW."cases_total" <> OLD."cases_total"
    OR NEW."created_by_id" <> OLD."created_by_id"
    OR NEW."created_at" <> OLD."created_at"
  THEN
    RAISE EXCEPTION 'evaluation run % may only complete once', OLD."id"
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "evaluation_runs_guard"
BEFORE UPDATE OR DELETE ON "evaluation_runs"
FOR EACH ROW EXECUTE FUNCTION "evaluation_runs_guard"();

-- Case results agree with their outcome: an error has a reason and no
-- assertion results, a pass has no failed assertion.
ALTER TABLE "evaluation_case_results" ADD CONSTRAINT "evaluation_case_results_outcome_check"
  CHECK (
    "position" >= 0 AND "assertions_passed" >= 0 AND "assertions_failed" >= 0
    AND jsonb_typeof("assertions") = 'array'
    AND jsonb_array_length("assertions") = "assertions_passed" + "assertions_failed"
    AND (
      ("outcome" = 'passed' AND "assertions_failed" = 0 AND "assertions_passed" >= 1 AND "error" IS NULL)
      OR ("outcome" = 'failed' AND "assertions_failed" >= 1 AND "error" IS NULL)
      OR ("outcome" = 'error' AND "assertions_passed" = 0 AND "assertions_failed" = 0
          AND jsonb_typeof("error") = 'object')
    )
  );

-- Results are recorded only while the evaluation is running, and never change.
CREATE FUNCTION "evaluation_case_results_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  current_status "EvaluationRunStatus";
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'evaluation case results are append-only'
      USING ERRCODE = 'restrict_violation';
  END IF;

  SELECT "status" INTO current_status FROM "evaluation_runs" WHERE "id" = NEW."evaluation_run_id";
  IF current_status IS DISTINCT FROM 'running' THEN
    RAISE EXCEPTION 'evaluation run % is not running', NEW."evaluation_run_id"
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "evaluation_case_results_guard"
BEFORE INSERT OR UPDATE OR DELETE ON "evaluation_case_results"
FOR EACH ROW EXECUTE FUNCTION "evaluation_case_results_guard"();
