import { describe, expect, it } from "vitest";
import { apps, type AppConfig } from "../src/apps";
import { buildPayload } from "../src/apns/payload";
import {
  DEFAULT_POLICY,
  policyDecision,
  quietEnd,
  requireOptions,
  requirePolicy,
} from "../src/notification";

const capable: AppConfig = {
  ...apps.chain_of_custody,
  notificationCapabilities: { timeSensitive: true, criticalAlerts: true },
};
const q = (start: string, end: string, timeZone = "America/New_York") => ({
  start,
  end,
  timeZone,
});

describe("civil quiet-hour boundaries", () => {
  it.each([
    [q("22:00", "08:00"), "2026-12-23T04:00:00Z", "2026-12-23T13:00:00Z"],
    [q("09:00", "17:00"), "2026-12-23T14:00:00Z", "2026-12-23T22:00:00Z"],
    [q("22:00", "08:00"), "2026-12-23T13:00:00Z", null],
    [q("22:00", "02:30"), "2026-03-08T06:00:00Z", "2026-03-08T07:00:00Z"],
    [q("02:30", "04:00"), "2026-03-08T07:00:00Z", "2026-03-08T08:00:00Z"],
    [q("22:00", "01:30"), "2026-11-01T05:00:00Z", "2026-11-01T05:30:00Z"],
    [q("22:00", "01:30"), "2026-11-01T06:15:00Z", null],
    [q("01:30", "03:00"), "2026-11-01T06:15:00Z", "2026-11-01T08:00:00Z"],
    [
      q("22:00", "08:00", "Asia/Kolkata"),
      "2026-12-23T00:00:00Z",
      "2026-12-23T02:30:00Z",
    ],
    [
      q("22:00", "08:00", "Australia/Lord_Howe"),
      "2026-10-03T16:00:00Z",
      "2026-10-03T21:00:00Z",
    ],
  ])("resolves %j at %s", (hours, now, expected) => {
    expect(quietEnd(hours, Date.parse(now))).toBe(
      expected === null ? null : Date.parse(expected),
    );
  });
  it("treats equal boundaries as silence for the entire day", () => {
    expect(quietEnd(q("09:00", "09:00"), Date.now())).toBe(Infinity);
  });
});

describe("notification validation and recipient authority", () => {
  it.each(["passive", "active", "time-sensitive", "critical"] as const)(
    "constructs %s without changing transport priority",
    (level) => {
      const options = requireOptions(
        {
          interruptionLevel: level,
          ...(level === "critical" ? { sound: { criticalVolume: 0.4 } } : {}),
          threadID: "pairing-1",
          transportPriority: 5,
        },
        capable,
      );
      const payload = buildPayload(capable, "check.request", {}, options);
      expect(payload.aps["interruption-level"]).toBe(level);
      expect(payload.aps["thread-id"]).toBe("pairing-1");
      if (level === "passive") expect(payload.aps.sound).toBeUndefined();
      if (level === "critical")
        expect(payload.aps.sound).toEqual({
          critical: 1,
          name: "default",
          volume: 0.4,
        });
    },
  );
  it("rejects unconfigured levels, critical sound mistakes, pass-through fields and unbounded controls", () => {
    for (const options of [
      { interruptionLevel: "critical", sound: { criticalVolume: 1 } },
      { interruptionLevel: "time-sensitive" },
      { aps: {} },
      { supersedes: Array(33).fill(crypto.randomUUID()) },
      { coalesce: { key: "x", mode: "latest", windowSeconds: 1 } },
      { expiresAt: "2026-02-30T12:00:00Z" },
    ]) {
      expect(() => requireOptions(options, apps.chain_of_custody)).toThrow();
    }
    expect(() =>
      requireOptions(
        { interruptionLevel: "critical", sound: "default" },
        capable,
      ),
    ).toThrow();
    expect(() =>
      requireOptions(
        { interruptionLevel: "critical", sound: { criticalVolume: 2 } },
        capable,
      ),
    ).toThrow();
    expect(() =>
      requirePolicy({
        ...DEFAULT_POLICY,
        quietHours: q("22:00", "08:00", "Invalid/Zone"),
      }),
    ).toThrow();
  });
  it("keeps category preferences and quiet hours authoritative for urgent requests", () => {
    const now = Date.parse("2026-12-23T04:00:00Z");
    const policy = {
      ...DEFAULT_POLICY,
      quietHours: q("22:00", "08:00"),
      allowedInterruptionLevels: ["passive", "active", "critical"] as const,
    };
    const p = requirePolicy(policy);
    expect(
      policyDecision(
        p,
        { interruptionLevel: "critical", quietHoursHandling: "passive" },
        now,
      ).due,
    ).toBe(Date.parse("2026-12-23T13:00:00Z"));
    expect(
      policyDecision(
        { ...p, urgentExceptions: ["critical"] },
        { interruptionLevel: "critical" },
        now,
      ).due,
    ).toBe(now);
    expect(
      policyDecision(
        { ...p, categories: ["checks"], urgentExceptions: ["critical"] },
        { category: "unknown", interruptionLevel: "critical" },
        now,
      ).retire,
    ).toBe(true);
    expect(
      policyDecision(
        { ...p, quietHoursHandling: "discard" },
        { quietHoursHandling: "defer" },
        now,
      ).retire,
    ).toBe(true);
    expect(
      policyDecision({ ...p, quietHoursHandling: "passive" }, {}, now).level,
    ).toBe("passive");
    expect(
      policyDecision(
        { ...p, allowedInterruptionLevels: ["critical"] },
        { interruptionLevel: "active" },
        now,
      ).retire,
    ).toBe(true);
  });
});
