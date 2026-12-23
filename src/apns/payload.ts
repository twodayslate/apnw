import type { AppConfig } from "../apps";
import type { NotificationOptions, InterruptionLevel } from "../notification";
import type { JsonObject } from "../event";
import { HttpError } from "../validation";

export interface ApnsPayload {
  aps: {
    alert: {
      title: string;
      body: string;
    };
    sound?: "default" | { critical: 1; name: "default"; volume: number };
    "interruption-level"?: InterruptionLevel;
    "thread-id"?: string;
    "mutable-content": 1;
  };
  apnw: {
    version: 1;
    event: string;
    data: JsonObject;
    notificationID?: string;
    summary?: { version: 1; events: { id: string; event: string }[] };
  };
}

export function buildPayload(
  app: AppConfig,
  event: string,
  data: JsonObject,
  options: NotificationOptions = {},
  identity?: {
    notificationID: string;
    summary?: { version: 1; events: { id: string; event: string }[] };
  },
): ApnsPayload {
  const payload: ApnsPayload = {
    aps: {
      alert: {
        title: app.notificationFallback.title,
        body: app.notificationFallback.body,
      },
      sound: "default",
      "mutable-content": 1,
    },
    apnw: {
      version: 1,
      event,
      data,
    },
  };
  applyPresentationOptions(payload, options);
  if (identity) Object.assign(payload.apnw, identity);
  if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > 4_096) {
    throw new HttpError(
      413,
      "payload_too_large",
      "Notification payload too large",
    );
  }
  return payload;
}

export function applyPresentationOptions(
  payload: ApnsPayload,
  options: NotificationOptions,
): void {
  payload.aps.sound = "default";
  // Normalize omitted presentation defaults before checking the wire size.
  payload.aps["interruption-level"] = options.interruptionLevel ?? "active";
  if (options.threadID) payload.aps["thread-id"] = options.threadID;
  if (options.sound === "none" || options.interruptionLevel === "passive")
    delete payload.aps.sound;
  else if (
    typeof options.sound === "object" &&
    options.interruptionLevel === "critical"
  ) {
    payload.aps.sound = {
      critical: 1,
      name: "default",
      volume: options.sound.criticalVolume,
    };
  }
}
