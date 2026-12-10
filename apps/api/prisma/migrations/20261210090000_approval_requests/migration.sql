-- CreateEnum
CREATE TYPE "ApprovalStatus" AS ENUM ('pending', 'approved', 'rejected', 'cancelled');

-- CreateTable
CREATE TABLE "approval_requests" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "step_id" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "event_sequence" INTEGER NOT NULL,
    "step_name" TEXT NOT NULL,
    "step_kind" TEXT NOT NULL,
    "tool" TEXT,
    "request" JSONB NOT NULL,
    "status" "ApprovalStatus" NOT NULL DEFAULT 'pending',
    "requested_at" TIMESTAMP(3) NOT NULL,
    "decided_by_id" TEXT,
    "decided_at" TIMESTAMP(3),
    "note" TEXT,

    CONSTRAINT "approval_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "approval_requests_workspace_id_status_requested_at_id_idx" ON "approval_requests"("workspace_id", "status", "requested_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "approval_requests_workspace_id_requested_at_id_idx" ON "approval_requests"("workspace_id", "requested_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "approval_requests_run_id_idx" ON "approval_requests"("run_id");

-- CreateIndex
CREATE INDEX "approval_requests_decided_by_id_idx" ON "approval_requests"("decided_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "approval_requests_run_id_step_id_attempt_key" ON "approval_requests"("run_id", "step_id", "attempt");

-- AddForeignKey
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_run_id_workspace_id_fkey" FOREIGN KEY ("run_id", "workspace_id") REFERENCES "agent_runs"("id", "workspace_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_run_id_event_sequence_fkey" FOREIGN KEY ("run_id", "event_sequence") REFERENCES "trace_events"("run_id", "sequence") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_decided_by_id_fkey" FOREIGN KEY ("decided_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Approval invariants that match the approval contract.
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_ids_check"
  CHECK ("id" ~ '^apr_[a-z0-9]{6,32}$' AND "step_id" ~ '^step_[a-z0-9]{6,32}$');
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_numbers_check"
  CHECK ("attempt" >= 1 AND "event_sequence" >= 0);
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_step_check"
  CHECK (
    "step_kind" IN ('model', 'tool', 'retrieval', 'decision')
    AND length("step_name") BETWEEN 1 AND 120
    AND ("step_kind" = 'tool') = ("tool" IS NOT NULL)
  );
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_request_check"
  CHECK (jsonb_typeof("request") = 'object');
-- Pending requests carry no decision; approvals and rejections name their
-- reviewer; rejections say why; cancelled requests (the run ended) have no
-- reviewer. `requested_at` is on the run's own timeline (start + event
-- offset), which for fixture replays is not wall-clock time, so it is not
-- compared with `decided_at`.
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_decision_check"
  CHECK (
    ("status" = 'pending') = ("decided_at" IS NULL)
    AND ("status" IN ('approved', 'rejected')) = ("decided_by_id" IS NOT NULL)
    AND ("status" <> 'rejected' OR "note" IS NOT NULL)
    AND ("status" NOT IN ('pending', 'cancelled') OR "note" IS NULL)
    AND ("note" IS NULL OR length("note") BETWEEN 1 AND 500)
  );

-- A request is decided once: only its status, reviewer, time and note change,
-- only from pending, and requests are never deleted.
CREATE FUNCTION "approval_requests_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'approval request % cannot be deleted', OLD."id"
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF NEW."id" <> OLD."id"
    OR NEW."workspace_id" <> OLD."workspace_id"
    OR NEW."run_id" <> OLD."run_id"
    OR NEW."step_id" <> OLD."step_id"
    OR NEW."attempt" <> OLD."attempt"
    OR NEW."event_sequence" <> OLD."event_sequence"
    OR NEW."step_name" <> OLD."step_name"
    OR NEW."step_kind" <> OLD."step_kind"
    OR NEW."tool" IS DISTINCT FROM OLD."tool"
    OR NEW."request" <> OLD."request"
    OR NEW."requested_at" <> OLD."requested_at"
  THEN
    RAISE EXCEPTION 'approval request % may only record its decision', OLD."id"
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF OLD."status" <> 'pending' THEN
    RAISE EXCEPTION 'approval request % is already %', OLD."id", OLD."status"
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "approval_requests_guard"
BEFORE UPDATE OR DELETE ON "approval_requests"
FOR EACH ROW EXECUTE FUNCTION "approval_requests_guard"();
