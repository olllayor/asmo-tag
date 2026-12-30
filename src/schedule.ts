// Routine timing and the plain words shown to the group. Times are wall-clock times in the
// routine's timezone.
import { localTime, nextWallClockInstant, wallClockInstant } from "./core.js";
import type { Routine } from "./core.js";

const hourMs = 3_600_000;
const dayMs = 24 * hourMs;
// Index matches Date.getUTCDay().
export const weekdayNames = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const longWeekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const localDay = (instant: number, timeZone: string) => Date.parse(`${localTime(instant, timeZone).slice(0, 10)}T00:00:00Z`);
const localClock = (instant: number, timeZone: string) => localTime(instant, timeZone).slice(11, 16);
const weekdayOf = (instant: number, timeZone: string) => new Date(localDay(instant, timeZone)).getUTCDay();

// First listed weekday at `time` after `after`. Each date is resolved on its own, so a time
// that a clock change skips one day does not drift the days after it.
export function nextCalendarRun(after: number, calendar: NonNullable<Routine["calendar"]>, timeZone: string): number {
  const today = localDay(after, timeZone);
  for (let day = 0; day <= 7; day++) {
    const date = new Date(today + day * dayMs);
    if (!calendar.weekdays.includes(date.getUTCDay())) continue;
    const at = wallClockInstant(`${date.toISOString().slice(0, 10)}T${calendar.time}`, timeZone);
    if (at > after) return at;
  }
  throw new Error("Schedule has no next run");
}

// Rows stored before the hourly minimum may hold shorter intervals. They run hourly.
export function nextRoutineRun(routine: Routine, from: number): number {
  return routine.calendar
    ? nextCalendarRun(from, routine.calendar, routine.timezone)
    : nextWallClockInstant(from, Math.max(routine.intervalMs, hourMs), routine.timezone);
}

export function scheduleWords(routine: Routine): string {
  const { calendar, timezone, nextAt } = routine;
  const words = () => {
    if (calendar) {
      const days = [...calendar.weekdays].sort((a, b) => a - b);
      if (days.length === 7) return `Every day at ${calendar.time}`;
      if (days.join() === "1,2,3,4,5") return `Weekdays at ${calendar.time}`;
      if (days.length === 1) return `Weekly on ${longWeekdays[days[0]!]} at ${calendar.time}`;
      return `${days.map(day => longWeekdays[day]!.slice(0, 3)).join(", ")} at ${calendar.time}`;
    }
    const interval = Math.max(routine.intervalMs, hourMs);
    if (interval === dayMs) return `Every day at ${localClock(nextAt, timezone)}`;
    if (interval === 7 * dayMs) return `Weekly on ${longWeekdays[weekdayOf(nextAt, timezone)]} at ${localClock(nextAt, timezone)}`;
    if (interval % dayMs === 0) return `Every ${interval / dayMs} days at ${localClock(nextAt, timezone)}`;
    return interval === hourMs ? "Every hour" : `Every ${Math.round(interval / hourMs * 10) / 10} hours`;
  };
  return `${words()} (${timezone})`;
}

export const runTime = (instant: number, timeZone: string) =>
  `${longWeekdays[weekdayOf(instant, timeZone)]!.slice(0, 3)} ${localTime(instant, timeZone).slice(0, 16)}`;

// One short line that names a routine or note in chat.
export function preview(text: string, length = 200): string {
  const characters = [...text.replace(/\s+/g, " ").trim()];
  return characters.length > length ? `${characters.slice(0, length).join("")}…` : characters.join("");
}

// The instruction is shown exactly as it is stored.
export function routineConfirmation(heading: string, routine: Routine): string {
  return [
    `${heading}:`, routine.instruction, "",
    `When: ${scheduleWords(routine)}`,
    routine.state === "active" ? `Next run: ${runTime(routine.nextAt, routine.timezone)}` : "Paused.",
    ...(routine.onlyWhenChanged ? ["Posts only when something changed."] : []),
  ].join("\n");
}

type Timing = Pick<Routine, "nextAt" | "intervalMs" | "calendar">;
type TimingRequest = { everyHours: number | null; time: string | null; weekdays: (typeof weekdayNames)[number][] | null };

// The timing a request describes, null when it names none, or the reason it is not allowed.
// Fields left null keep the current routine's time of day and weekdays.
export function requestedTiming({ everyHours, time, weekdays }: TimingRequest, current: Routine | undefined, timeZone: string, now: number): Timing | string | null {
  if (everyHours !== null) {
    if (time !== null || weekdays?.length) return "Give everyHours or a time of day, not both.";
    if (!Number.isInteger(everyHours) || everyHours < 1 || everyHours > 168) return "Routines run at most hourly. everyHours is a whole number from 1 to 168.";
    return { intervalMs: everyHours * hourMs, nextAt: now + everyHours * hourMs, calendar: undefined };
  }
  if (time === null && !weekdays?.length) return null;
  const daily = current && !current.calendar && current.intervalMs % dayMs === 0 ? current : undefined;
  const at = time ?? current?.calendar?.time ?? (daily && localClock(daily.nextAt, timeZone));
  if (!at || !/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) return "Give the time as 24-hour HH:MM.";
  const kept = current?.calendar?.weekdays ?? (daily?.intervalMs === 7 * dayMs ? [weekdayOf(daily.nextAt, timeZone)] : weekdayNames.map((_, day) => day));
  const calendar = { time: at, weekdays: weekdays?.length ? [...new Set(weekdays.map(day => weekdayNames.indexOf(day)))] : kept };
  return { calendar, intervalMs: calendar.weekdays.length === 1 ? 7 * dayMs : dayMs, nextAt: nextCalendarRun(now, calendar, timeZone) };
}
