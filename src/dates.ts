import { AxiError } from "./errors.js";

/**
 * A resolved, inclusive time window. Both ends are full ISO 8601 strings with
 * an explicit offset, so what was asked for is auditable in the output and
 * comparable against GitLab's UTC timestamps without a second interpretation.
 */
export interface Window {
  since: string;
  until: string;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const OFFSET = /^[+-]\d{2}:\d{2}$|^Z$/i;

/**
 * The machine's current UTC offset as `+HH:MM`. The default when no `--tz` is
 * given, so a bare `2026-08-01` means local midnight, the same thing it means
 * to the person typing it.
 */
export function localOffset(now = new Date()): string {
  const minutes = -now.getTimezoneOffset();
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${sign}${hh}:${mm}`;
}

function badDate(flag: string, value: string): AxiError {
  return new AxiError(
    `${flag} must be a date (YYYY-MM-DD) or an ISO 8601 timestamp, got: ${value}`,
    "VALIDATION_ERROR",
    [
      `Pass a whole day, e.g. ${flag} 2026-08-01, optionally with --tz +08:00`,
      `Or a full timestamp, e.g. ${flag} 2026-08-01T09:00:00+08:00`,
    ],
  );
}

/**
 * Expand one `--since`/`--until` value. A bare date becomes the start or end
 * of that whole day in `tz`; a full timestamp passes through untouched after a
 * parse check, so a caller who spelled out the instant gets exactly it.
 */
export function parseBound(
  flag: string,
  value: string,
  tz: string,
  edge: "start" | "end",
): string {
  const trimmed = value.trim();
  if (DATE_ONLY.test(trimmed)) {
    const iso = `${trimmed}T${edge === "start" ? "00:00:00" : "23:59:59"}${tz}`;
    if (Number.isNaN(Date.parse(iso))) throw badDate(flag, value);
    return iso;
  }
  if (Number.isNaN(Date.parse(trimmed))) throw badDate(flag, value);
  return trimmed;
}

/**
 * Resolve `--since`/`--until` into an inclusive window.
 *
 * `until` defaults to now. The window is rejected when inverted, and when
 * `since` is in the future: a query for a period that has not happened yet
 * returns nothing, and "nothing" must never look like a quiet period.
 */
export function parseWindow(
  since: string | undefined,
  until: string | undefined,
  tz: string | undefined,
  now = new Date(),
): Window {
  if (!since) {
    throw new AxiError("--since is required", "VALIDATION_ERROR", [
      "Pass --since <YYYY-MM-DD> (and optionally --until <YYYY-MM-DD>, --tz +08:00)",
    ]);
  }
  const offset = tz?.trim() || localOffset(now);
  if (!OFFSET.test(offset)) {
    throw new AxiError(
      `--tz must be an offset like +08:00 or -05:00, got: ${tz}`,
      "VALIDATION_ERROR",
    );
  }
  const normalized = offset.toUpperCase() === "Z" ? "+00:00" : offset;
  const start = parseBound("--since", since, normalized, "start");
  const end = until
    ? parseBound("--until", until, normalized, "end")
    : now.toISOString();
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  // Future first: with --until defaulted to now, a future --since is also an
  // inverted window, and "in the future" is the message that names the cause.
  if (startMs > now.getTime()) {
    throw new AxiError(
      `--since (${start}) is in the future`,
      "VALIDATION_ERROR",
      ["Pick a --since on or before today"],
    );
  }
  if (startMs > endMs) {
    throw new AxiError(
      `--since (${start}) is after --until (${end})`,
      "VALIDATION_ERROR",
      ['Swap the two bounds, or drop --until to mean "until now"'],
    );
  }
  return { since: start, until: end };
}

/** Whether an ISO timestamp (as GitLab reports it) falls inside the window. */
export function inWindow(iso: unknown, window: Window): boolean {
  if (typeof iso !== "string" || iso === "") return false;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return false;
  return t >= Date.parse(window.since) && t <= Date.parse(window.until);
}

/** The calendar date (YYYY-MM-DD) of an ISO timestamp, in the window's offset. */
export function dateIn(iso: unknown, tz: string): string {
  if (typeof iso !== "string" || iso === "") return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(tz);
  const offsetMin = m
    ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]))
    : 0;
  return new Date(t + offsetMin * 60_000).toISOString().slice(0, 10);
}

/** The offset a resolved window was expressed in (`+08:00`), for `dateIn`. */
export function windowOffset(window: Window): string {
  const m = /([+-]\d{2}:\d{2})$/.exec(window.since);
  return m ? m[1] : "+00:00";
}

/**
 * The list-command variant of `parseWindow`: both bounds optional, so a plain
 * `--until` ("everything updated before the cutover") works on its own. Returns
 * undefined when neither bound was given, so callers add no filter at all.
 * Shares every rule with `parseWindow` once both bounds are present.
 */
export function parseOpenWindow(
  since: string | undefined,
  until: string | undefined,
  tz: string | undefined,
  now = new Date(),
): Partial<Window> | undefined {
  if (!since && !until) {
    if (tz) {
      throw new AxiError(
        "--tz only applies together with --since or --until",
        "VALIDATION_ERROR",
      );
    }
    return undefined;
  }
  if (since) {
    const w = parseWindow(since, until, tz, now);
    return until ? w : { since: w.since };
  }
  const offset = tz?.trim() || localOffset(now);
  if (!OFFSET.test(offset)) {
    throw new AxiError(
      `--tz must be an offset like +08:00 or -05:00, got: ${tz}`,
      "VALIDATION_ERROR",
    );
  }
  const normalized = offset.toUpperCase() === "Z" ? "+00:00" : offset;
  return { until: parseBound("--until", until!, normalized, "end") };
}
