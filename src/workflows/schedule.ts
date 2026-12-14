import { cleanUrl } from "../context/clean";

export const frequencies = ["hourly", "daily", "weekdays", "weekly"] as const;
export interface Timing {
  frequency: typeof frequencies[number];
  time: string;
  weekday: number;
}
export interface Schedule extends Timing {
  url: string;
  values: string[];
  next: number;
  open: boolean;
  last?: string;
  lastAt?: number;
}

export function validTiming(t: Timing): boolean {
  return !!t && frequencies.includes(t.frequency) && /^([01]\d|2[0-3]):[0-5]\d$/.test(t.time) &&
    Number.isInteger(t.weekday) && t.weekday >= 0 && t.weekday <= 6;
}

export function scheduleUrl(value: string): string {
  try {
    const u = new URL(value);
    if (u.protocol === "https:" && cleanUrl(u.href) === u.href && !u.username && !u.password) return u.href;
  } catch { /* invalid address */ }
  throw new Error("Use a regular HTTPS page without sign-in parameters.");
}

/** Compute a future local wall-clock occurrence, including across daylight saving changes. */
export function nextRun(t: Timing, now: number): number {
  if (!validTiming(t)) throw new Error("Choose a valid time and frequency.");
  const [hour, minute] = t.time.split(":").map(Number);
  const d = new Date(now);
  if (t.frequency === "hourly") {
    d.setMinutes(minute!, 0, 0);
    while (d.getTime() <= now) d.setTime(d.getTime() + 3600000);
    return d.getTime();
  }
  for (let offset = 0; offset <= 7; offset++) {
    const candidate = new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset, hour!, minute!);
    if (candidate.getTime() <= now) continue;
    if (t.frequency === "weekly" && candidate.getDay() !== t.weekday) continue;
    if (t.frequency === "weekdays" && [0, 6].includes(candidate.getDay())) continue;
    return candidate.getTime();
  }
  throw new Error("Could not calculate the next run.");
}
