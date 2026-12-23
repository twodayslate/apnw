import type { AppConfig } from "./apps";
import { HttpError } from "./validation";

export const LEVELS = [
  "passive",
  "active",
  "time-sensitive",
  "critical",
] as const;
export type InterruptionLevel = (typeof LEVELS)[number];
export type QuietHandling = "defer" | "discard" | "passive" | "combine";
export interface Replacement {
  key: string;
  revision: number;
}
export const MAX_DIGEST_KEYS = 8;
export type CoalescingOptions =
  | {
      mode: "latest";
      key: string;
      keys?: never;
      windowSeconds: number;
      revision: number;
    }
  | ({ mode: "digest"; windowSeconds: number; revision?: never } & (
      | { key: string; keys?: never }
      | { keys: string[]; key?: never }
    ));
export interface NotificationOptions {
  category?: string;
  interruptionLevel?: InterruptionLevel;
  sound?: "default" | "none" | { criticalVolume: number };
  expiresAt?: string;
  threadID?: string;
  replacement?: Replacement;
  supersedes?: string[];
  coalesce?: CoalescingOptions;
  quietHoursHandling?: QuietHandling;
  transportPriority?: 5 | 10;
}
export interface DeliveryPolicy {
  enabled: boolean;
  categories: string[] | null;
  allowedInterruptionLevels: InterruptionLevel[];
  quietHours: { start: string; end: string; timeZone: string } | null;
  quietHoursHandling: QuietHandling;
  urgentExceptions: InterruptionLevel[];
}
export const DEFAULT_POLICY: DeliveryPolicy = {
  enabled: true,
  categories: null,
  allowedInterruptionLevels: ["passive", "active"],
  quietHours: null,
  quietHoursHandling: "defer",
  urgentExceptions: [],
};
export interface Cancellation {
  ids?: string[];
  replacement?: Replacement;
}

function invalid(): never {
  throw new HttpError(
    400,
    "invalid_request",
    "Invalid notification options or policy",
  );
}
export function object(
  value: unknown,
  keys: string[],
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !keys.includes(k))
  )
    invalid();
  return value as Record<string, unknown>;
}
function opaque(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:@-]{1,64}$/.test(value))
    invalid();
  return value;
}
function revision(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    invalid();
  return value;
}
function replacement(value: unknown): Replacement {
  const v = object(value, ["key", "revision"]);
  return { key: opaque(v.key), revision: revision(v.revision) };
}
function ids(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > 32 ||
    value.some(
      (id) =>
        typeof id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
          id,
        ),
    )
  )
    invalid();
  return [...new Set(value)].sort();
}
function handling(value: unknown): QuietHandling {
  if (
    value !== "defer" &&
    value !== "discard" &&
    value !== "passive" &&
    value !== "combine"
  )
    invalid();
  return value;
}
function levels(value: unknown): InterruptionLevel[] {
  if (
    !Array.isArray(value) ||
    value.length > 4 ||
    value.some((l) => !LEVELS.includes(l))
  )
    invalid();
  return LEVELS.filter((l) => value.includes(l));
}
export function requireOptions(
  value: unknown,
  app: AppConfig,
): NotificationOptions {
  if (value === undefined) return {};
  const v = object(value, [
    "category",
    "interruptionLevel",
    "sound",
    "expiresAt",
    "threadID",
    "replacement",
    "supersedes",
    "coalesce",
    "quietHoursHandling",
    "transportPriority",
  ]);
  const out: NotificationOptions = {};
  if (v.category !== undefined) out.category = opaque(v.category);
  if (v.interruptionLevel !== undefined) {
    if (!LEVELS.includes(v.interruptionLevel as InterruptionLevel)) invalid();
    out.interruptionLevel = v.interruptionLevel as InterruptionLevel;
  }
  const level = out.interruptionLevel ?? "active";
  if (
    (level === "time-sensitive" &&
      !app.notificationCapabilities?.timeSensitive) ||
    (level === "critical" && !app.notificationCapabilities?.criticalAlerts)
  ) {
    throw new HttpError(
      400,
      "unsupported_interruption_level",
      "Interruption level is not configured for this app",
    );
  }
  if (v.sound !== undefined) {
    if (v.sound === "default" || v.sound === "none") out.sound = v.sound;
    else {
      const s = object(v.sound, ["criticalVolume"]);
      if (
        typeof s.criticalVolume !== "number" ||
        !Number.isFinite(s.criticalVolume) ||
        s.criticalVolume < 0 ||
        s.criticalVolume > 1 ||
        level !== "critical"
      )
        invalid();
      out.sound = { criticalVolume: s.criticalVolume };
    }
  }
  if (level === "critical" && typeof out.sound !== "object") invalid();
  if (v.expiresAt !== undefined) {
    if (
      typeof v.expiresAt !== "string" ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(v.expiresAt) ||
      !Number.isFinite(Date.parse(v.expiresAt))
    )
      invalid();
    const parsed = new Date(v.expiresAt);
    if (parsed.toISOString().slice(0, 19) !== v.expiresAt.slice(0, 19))
      invalid();
    out.expiresAt = parsed.toISOString();
  }
  if (v.threadID !== undefined) out.threadID = opaque(v.threadID);
  if (v.replacement !== undefined) out.replacement = replacement(v.replacement);
  if (v.supersedes !== undefined) out.supersedes = ids(v.supersedes);
  if (v.coalesce !== undefined) {
    const c = object(v.coalesce, [
      "key", "keys", "mode", "windowSeconds", "revision",
    ]);
    if (
      (c.mode !== "latest" && c.mode !== "digest") ||
      typeof c.windowSeconds !== "number" ||
      !Number.isInteger(c.windowSeconds) ||
      c.windowSeconds < 1 ||
      c.windowSeconds > 3600
    )
      invalid();
    if (c.mode === "latest") {
      if (c.keys !== undefined) invalid();
      out.coalesce = {
        key: opaque(c.key),
        mode: "latest",
        windowSeconds: c.windowSeconds,
        revision: revision(c.revision),
      };
    } else {
      if (
        c.revision !== undefined ||
        (c.key !== undefined) === (c.keys !== undefined)
      )
        invalid();
      if (c.keys !== undefined) {
        if (
          !Array.isArray(c.keys) ||
          c.keys.length < 1 ||
          c.keys.length > MAX_DIGEST_KEYS
        )
          invalid();
        out.coalesce = {
          keys: [...new Set(c.keys.map(opaque))],
          mode: "digest",
          windowSeconds: c.windowSeconds,
        };
      } else {
        // Preserve the canonical single-key representation for existing retries.
        out.coalesce = {
          key: opaque(c.key), mode: "digest", windowSeconds: c.windowSeconds,
        };
      }
    }
  }
  if (v.quietHoursHandling !== undefined)
    out.quietHoursHandling = handling(v.quietHoursHandling);
  if (v.transportPriority !== undefined) {
    if (v.transportPriority !== 5 && v.transportPriority !== 10) invalid();
    out.transportPriority = v.transportPriority;
  }
  return out;
}
export function requirePolicy(value: unknown): DeliveryPolicy {
  const v = object(value, [
    "enabled",
    "categories",
    "allowedInterruptionLevels",
    "quietHours",
    "quietHoursHandling",
    "urgentExceptions",
  ]);
  if (typeof v.enabled !== "boolean") invalid();
  let categories: string[] | null = null;
  if (v.categories !== null) {
    if (!Array.isArray(v.categories) || v.categories.length > 128) invalid();
    categories = [...new Set(v.categories.map(opaque))].sort();
  }
  let quietHours: DeliveryPolicy["quietHours"] = null;
  if (v.quietHours !== null) {
    const q = object(v.quietHours, ["start", "end", "timeZone"]);
    for (const time of [q.start, q.end])
      if (typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
        invalid();
    if (
      typeof q.timeZone !== "string" ||
      q.timeZone.length > 100 ||
      /^[+-]/.test(q.timeZone)
    )
      invalid();
    try {
      new Intl.DateTimeFormat("en", { timeZone: q.timeZone }).format(0);
    } catch {
      invalid();
    }
    quietHours = {
      start: q.start as string,
      end: q.end as string,
      timeZone: q.timeZone,
    };
  }
  const allowed = levels(v.allowedInterruptionLevels);
  const urgent = levels(v.urgentExceptions);
  if (
    urgent.some(
      (l) =>
        (l !== "critical" && l !== "time-sensitive") || !allowed.includes(l),
    )
  )
    invalid();
  return {
    enabled: v.enabled,
    categories,
    allowedInterruptionLevels: allowed,
    quietHours,
    quietHoursHandling: handling(v.quietHoursHandling),
    urgentExceptions: urgent,
  };
}
export function requireCancellation(value: unknown): Cancellation {
  const v = object(value, ["ids", "replacement"]);
  if (v.ids === undefined && v.replacement === undefined) invalid();
  return {
    ...(v.ids === undefined ? {} : { ids: ids(v.ids) }),
    ...(v.replacement === undefined
      ? {}
      : { replacement: replacement(v.replacement) }),
  };
}
export function requireRevision(value: unknown): number {
  return revision(value);
}
export function digestKeys(options: NotificationOptions): string[] {
  const coalesce = options.coalesce;
  return coalesce?.mode === "digest" ? coalesce.keys ?? [coalesce.key!] : [];
}
export function logicalKeys(
  options: NotificationOptions,
): { key: string; revision: number }[] {
  return [
    ...(options.replacement
      ? [
          {
            key: `replace:${options.replacement.key}`,
            revision: options.replacement.revision,
          },
        ]
      : []),
    ...(options.coalesce?.mode === "latest"
      ? [
          {
            key: `latest:${options.coalesce.key}`,
            revision: options.coalesce.revision!,
          },
        ]
      : []),
  ];
}

export function policyDecision(
  policy: DeliveryPolicy,
  options: NotificationOptions,
  now: number,
): { retire: boolean; due: number; level: InterruptionLevel } {
  const requested = options.interruptionLevel ?? "active";
  const permitted = [...LEVELS]
    .reverse()
    .find(
      (l) =>
        LEVELS.indexOf(l) <= LEVELS.indexOf(requested) &&
        policy.allowedInterruptionLevels.includes(l),
    );
  const level = permitted ?? "passive";
  if (
    !policy.enabled ||
    !permitted ||
    (policy.categories !== null &&
      !policy.categories.includes(options.category ?? ""))
  )
    return { retire: true, due: now, level };
  const end = quietEnd(policy.quietHours, now);
  if (end === null || policy.urgentExceptions.includes(level))
    return { retire: false, due: now, level };
  if (
    policy.quietHoursHandling === "discard" ||
    options.quietHoursHandling === "discard"
  )
    return { retire: true, due: now, level };
  if (
    policy.quietHoursHandling === "passive" &&
    options.quietHoursHandling !== "defer" &&
    policy.allowedInterruptionLevels.includes("passive")
  )
    return { retire: false, due: now, level: "passive" };
  return { retire: false, due: end, level };
}

// Resolve civil boundaries explicitly: first repeated occurrence; nonexistent
// times advance to the first valid minute. Intervals are start-inclusive.
export function quietEnd(
  q: DeliveryPolicy["quietHours"],
  now: number,
): number | null {
  if (!q) return null;
  if (q.start === q.end) return Infinity;
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: q.timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const civil = (t: number) => {
    const p = Object.fromEntries(
      fmt.formatToParts(t).map((p) => [p.type, p.value]),
    );
    return Date.UTC(
      Number(p.year),
      Number(p.month) - 1,
      Number(p.day),
      Number(p.hour),
      Number(p.minute),
    );
  };
  const day = Math.floor(civil(now) / 86400000) * 86400000;
  const boundary = (d: number, time: string) => {
    const [h, m] = time.split(":").map(Number);
    const target = d + h! * 3600000 + m! * 60000;
    const matches: number[] = [];
    for (let delta = -36; delta <= 36; delta += 6) {
      const probe = target + delta * 3600000;
      const candidate = target - (civil(probe) - probe);
      if (civil(candidate) === target) matches.push(candidate);
    }
    if (matches.length) return Math.min(...matches);
    // An absent civil minute lies in a forward offset jump. Locate the
    // transition in logarithmic time, rather than scanning a whole day.
    let low = Math.floor((target - 36 * 3600000) / 60000);
    let high = Math.ceil((target + 36 * 3600000) / 60000);
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (civil(middle * 60000) >= target) high = middle;
      else low = middle + 1;
    }
    return low * 60000;
  };
  for (const d of [day - 86400000, day]) {
    const start = boundary(d, q.start);
    const end = boundary(d + (q.end < q.start ? 86400000 : 0), q.end);
    if (now >= start && now < end) return end;
  }
  return null;
}
