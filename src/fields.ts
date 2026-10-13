import { AxiError } from "./errors.js";
import type { FieldDef } from "./toon.js";

export interface FieldSpec {
  jsonKey: string;
  def: FieldDef;
}

export interface ParsedFields {
  extraDefs: FieldDef[];
  extraJsonKeys: string[];
}

/**
 * Parse a --fields value (comma-separated field names), validate against
 * the available map, and return the extra FieldDefs and JSON keys.
 *
 * `shown` is the command's default schema. Its columns always print, so naming
 * one in --fields is a no-op rather than an error: agents ask for
 * `--fields iid,title,labels` from habit, and failing that call over columns it
 * would print anyway costs a retry for nothing.
 *
 * Returns empty arrays when fieldsArg is undefined (no --fields passed).
 * Throws AxiError with VALIDATION_ERROR for any unknown field names.
 */
export function parseFields(
  fieldsArg: string | undefined,
  available: Record<string, FieldSpec>,
  shown: FieldDef[] = [],
): ParsedFields {
  if (fieldsArg === undefined) {
    return { extraDefs: [], extraJsonKeys: [] };
  }
  const shownNames = new Set(shown.map((def) => def.as ?? def.key));
  const requested = [
    ...new Set(
      fieldsArg
        .split(",")
        .map((f) => f.trim())
        .filter((f) => f !== "" && !shownNames.has(f)),
    ),
  ];
  const unknown = requested.filter(
    (f) => !Object.prototype.hasOwnProperty.call(available, f),
  );
  if (unknown.length > 0) {
    const availableNames = Object.keys(available).sort().join(", ");
    const always =
      shownNames.size > 0
        ? ` (always shown: ${[...shownNames].join(", ")})`
        : "";
    throw new AxiError(
      `Unknown field(s): ${unknown.join(", ")}. Available: ${availableNames}${always}`,
      "VALIDATION_ERROR",
    );
  }
  const extraDefs: FieldDef[] = [];
  const extraJsonKeys: string[] = [];
  for (const name of requested) {
    const spec = available[name];
    extraDefs.push(spec.def);
    extraJsonKeys.push(spec.jsonKey);
  }
  return { extraDefs, extraJsonKeys };
}
