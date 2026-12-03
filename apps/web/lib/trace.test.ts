import { buildTraceWaterfall, parseTraceFixture } from "@agentledger/contracts";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  attemptBar,
  axisTicks,
  formatOffset,
  formatPayload,
  MIN_BAR_PERCENT,
  redactionSummary,
  timingNote,
  traceSpanMs,
} from "./trace";

describe("attemptBar", () => {
  it("places a finished attempt by its offsets", () => {
    expect(attemptBar({ startOffsetMs: 250, endOffsetMs: 750 }, 1000)).toEqual({
      leftPercent: 25,
      widthPercent: 50,
      open: false,
    });
  });

  it("keeps instant attempts visible and inside the track", () => {
    expect(attemptBar({ startOffsetMs: 1000, endOffsetMs: 1000 }, 1000)).toEqual({
      leftPercent: 100 - MIN_BAR_PERCENT,
      widthPercent: MIN_BAR_PERCENT,
      open: false,
    });
    expect(attemptBar({ startOffsetMs: 0, endOffsetMs: 0 }, 1000).leftPercent).toBe(0);
  });

  it("runs an unfinished attempt to the end of the trace", () => {
    expect(attemptBar({ startOffsetMs: 600, endOffsetMs: null }, 1000)).toEqual({
      leftPercent: 60,
      widthPercent: 40,
      open: true,
    });
  });

  it("rounds to two decimals so the server render is stable", () => {
    expect(attemptBar({ startOffsetMs: 1, endOffsetMs: 2 }, 3)).toEqual({
      leftPercent: 33.33,
      widthPercent: 33.33,
      open: false,
    });
  });
});

describe("traceSpanMs and axisTicks", () => {
  it("never divides by zero", () => {
    expect(traceSpanMs({ lastOffsetMs: 0 })).toBe(1);
  });

  it("labels five evenly spaced offsets", () => {
    expect(axisTicks(2000).map((tick) => tick.offsetMs)).toEqual([0, 500, 1000, 1500, 2000]);
  });
});

describe("formatting", () => {
  it("formats offsets from the start of the run", () => {
    expect(formatOffset(0)).toBe("+0 ms");
    expect(formatOffset(1240)).toBe("+1.24 s");
    expect(formatOffset(65_000)).toBe("+65.0 s");
  });

  it("counts redactions per reason in a fixed order", () => {
    expect(redactionSummary([])).toBe("nothing redacted");
    expect(
      redactionSummary([
        { reason: "email" },
        { reason: "secret" },
        { reason: "email" },
        { reason: "card_number" },
      ]),
    ).toBe("1 secret, 2 email addresses, 1 card number");
  });

  it("prints payloads with sorted keys at every level", () => {
    expect(formatPayload({ b: 1, a: { d: [{ z: 1, y: 2 }], c: null } })).toBe(
      JSON.stringify({ a: { c: null, d: [{ y: 2, z: 1 }] }, b: 1 }, null, 2),
    );
  });

  it("never presents fixture timings as a measurement", () => {
    expect(timingNote("fixture")).toMatch(/recorded in the fixture/);
    expect(timingNote("measured")).toMatch(/reported by the worker/);
  });
});

describe("the eight-step refund fixture", () => {
  const parsed = parseTraceFixture(
    JSON.parse(
      readFileSync(
        new URL("../../../packages/contracts/fixtures/traces/refund-eight-steps.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  if (!parsed.ok) throw new Error("fixture does not parse");
  const { fixture } = parsed;

  it("draws every attempt inside the track, retries after their failed attempt", () => {
    const waterfall = buildTraceWaterfall(fixture.events);
    const span = traceSpanMs(waterfall.summary);
    for (const step of waterfall.steps) {
      let previousLeft = -1;
      for (const attempt of step.attempts) {
        const bar = attemptBar(attempt, span);
        expect(bar.leftPercent).toBeGreaterThanOrEqual(0);
        expect(bar.leftPercent + bar.widthPercent).toBeLessThanOrEqual(100.01);
        expect(bar.leftPercent).toBeGreaterThan(previousLeft);
        previousLeft = bar.leftPercent;
      }
    }
    expect(waterfall.steps).toHaveLength(8);
    expect(waterfall.steps.some((step) => step.attempts.length > 1)).toBe(true);
  });
});
