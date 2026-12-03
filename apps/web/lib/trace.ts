import type {
  AttemptStatus,
  JsonObject,
  RedactionReason,
  TimingSource,
  WaterfallAttempt,
  WaterfallSummary,
} from "@agentledger/contracts";

/**
 * Pure helpers for the trace waterfall page. Bar positions are percentages of
 * the trace's span, rounded so the server render is stable.
 */

/** Narrowest bar, so instant steps stay visible and clickable. */
export const MIN_BAR_PERCENT = 0.75;

/** The span the bars are drawn against: up to the last event, at least 1 ms. */
export function traceSpanMs(summary: Pick<WaterfallSummary, "lastOffsetMs">): number {
  return Math.max(summary.lastOffsetMs, 1);
}

const round2 = (value: number) => Math.round(value * 100) / 100;

export interface BarGeometry {
  leftPercent: number;
  widthPercent: number;
  /** True while the attempt has no finish event; the bar runs to the end of the trace. */
  open: boolean;
}

export function attemptBar(
  attempt: Pick<WaterfallAttempt, "startOffsetMs" | "endOffsetMs">,
  spanMs: number,
): BarGeometry {
  const open = attempt.endOffsetMs === null;
  const start = Math.min(Math.max(attempt.startOffsetMs, 0), spanMs);
  const end = Math.min(Math.max(attempt.endOffsetMs ?? spanMs, start), spanMs);
  const width = Math.max(((end - start) / spanMs) * 100, MIN_BAR_PERCENT);
  const left = Math.min((start / spanMs) * 100, 100 - width);
  return { leftPercent: round2(Math.max(left, 0)), widthPercent: round2(width), open };
}

/** Five evenly spaced axis labels from 0 to the end of the trace. */
export function axisTicks(spanMs: number): { offsetMs: number; percent: number }[] {
  return [0, 25, 50, 75, 100].map((percent) => ({ offsetMs: Math.round((spanMs * percent) / 100), percent }));
}

/** `+1.24 s` — offsets from the start of the run. */
export function formatOffset(ms: number): string {
  if (ms < 1000) return `+${ms} ms`;
  return `+${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

export const ATTEMPT_STATUS_LABELS: Readonly<Record<AttemptStatus, string>> = {
  ok: "OK",
  error: "Error",
  skipped: "Skipped",
  pending_approval: "Waiting for approval",
  running: "Running",
};

export const REDACTION_LABELS: Readonly<Record<RedactionReason, string>> = {
  secret: "secret",
  email: "email address",
  card_number: "card number",
  phone: "phone number",
  personal_id: "personal ID",
};

/** One line per reason, e.g. `2 email addresses, 1 secret`, in a fixed order. */
export function redactionSummary(redactions: readonly { reason: RedactionReason }[]): string {
  if (redactions.length === 0) return "nothing redacted";
  const counts = new Map<RedactionReason, number>();
  for (const { reason } of redactions) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return (Object.keys(REDACTION_LABELS) as RedactionReason[])
    .filter((reason) => counts.has(reason))
    .map((reason) => {
      const count = counts.get(reason) ?? 0;
      const plural = count === 1 ? "" : reason === "email" ? "es" : "s";
      return `${count} ${REDACTION_LABELS[reason]}${plural}`;
    })
    .join(", ");
}

/** Stored (already redacted) payload as indented JSON with sorted keys, for a stable render. */
export function formatPayload(payload: JsonObject): string {
  return JSON.stringify(payload, (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }, 2);
}

/** Says where the timings come from, so a fixture replay is never read as a measurement. */
export function timingNote(source: TimingSource): string {
  return source === "fixture"
    ? "Timings are the offsets recorded in the fixture, not a measurement of this replay."
    : "Timings were reported by the worker while the run executed.";
}
