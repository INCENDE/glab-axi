import { readFileSync } from "node:fs";
import { encode } from "@toon-format/toon";
import { glApiResult, projectId, errorBody, type Json } from "../gl.js";
import { AxiError, mapGlError } from "../errors.js";
import type { RepoContext } from "../context.js";
import { hasFlag } from "../args.js";
import { applyJq } from "../machine.js";
import { cleanBody } from "../body.js";
import { readStdin } from "../stdin.js";
import { setRawOutput } from "../rawout.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];

type ValueKind = "field" | "rawField" | "header" | "method" | "jq" | "input";

/**
 * Flags that take a value, keyed by every spelling accepted, including the
 * wrapped CLI's own short forms. Agents type those from habit (`-X POST`,
 * `-f key=value`), and before these were read they fell through as positionals:
 * the request went out without its parameters and answered at exit 0.
 */
const VALUE_FLAGS: Record<string, ValueKind> = {
  "--field": "field",
  "-F": "field",
  "--raw-field": "rawField",
  "-f": "rawField",
  "--header": "header",
  "-H": "header",
  "--method": "method",
  "-X": "method",
  "--jq": "jq",
  "--input": "input",
};

/** What a missing value looks like, for the error that asks for it. */
const VALUE_EXAMPLES: Record<ValueKind, string> = {
  field: "key=value",
  rawField: "key=value",
  header: "'Key: value'",
  method: "POST",
  jq: "'.state'",
  input: "body.json",
};

const BOOL_FLAGS = new Set(["--paginate", "--raw", "--json"]);

interface ApiArgs {
  positionals: string[];
  fields: string[];
  rawFields: string[];
  headers: string[];
  inputs: string[];
  methodFlag?: string;
  jqExpr?: string;
  paginate: boolean;
  raw: boolean;
}

/**
 * Read every token of an `api` call, rejecting any flag or extra positional
 * this command does not know. `api` skips the shared help-driven flag check
 * because its method is a positional, so it owns that check here: a dropped
 * flag is the AXI clause 6 failure, and a raw passthrough is where an agent is
 * most likely to type one.
 */
function parseApiArgs(args: string[]): ApiArgs {
  const out: ApiArgs = {
    positionals: [],
    fields: [],
    rawFields: [],
    headers: [],
    inputs: [],
    paginate: false,
    raw: false,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("-")) {
      out.positionals.push(arg);
      continue;
    }
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (BOOL_FLAGS.has(name)) {
      if (eq !== -1) {
        throw new AxiError(
          `\`${name}\` is a boolean flag for \`glab-axi api\` and cannot take a value with \`=\``,
          "VALIDATION_ERROR",
          [`Pass \`${name}\` on its own`],
        );
      }
      if (name === "--paginate") out.paginate = true;
      else out.raw = true;
      continue;
    }
    const kind = VALUE_FLAGS[name];
    if (kind === undefined) {
      throw new AxiError(
        `Unknown flag for \`glab-axi api\`: ${name}`,
        "VALIDATION_ERROR",
        [
          "Valid flags for `glab-axi api`: --field/-F, --raw-field/-f, --header/-H, --method/-X, --input, --paginate, --jq, --raw/--json",
        ],
      );
    }
    const value = eq === -1 ? args[++i] : arg.slice(eq + 1);
    if ((value === undefined || value === "") && kind === "input") {
      throw new AxiError(
        "--input requires a file path or -",
        "VALIDATION_ERROR",
        INPUT_HINT,
      );
    }
    if (value === undefined || value === "") {
      throw new AxiError(
        `Missing value for \`${name}\` in \`glab-axi api\``,
        "VALIDATION_ERROR",
        [
          `Pass a value after \`${name}\`, e.g. \`${name} ${VALUE_EXAMPLES[kind]}\``,
        ],
      );
    }
    if (kind === "field") out.fields.push(value);
    else if (kind === "rawField") out.rawFields.push(value);
    else if (kind === "header") out.headers.push(value);
    else if (kind === "input") out.inputs.push(value);
    else if (kind === "jq") out.jqExpr = value;
    else out.methodFlag = value.toUpperCase();
  }
  return out;
}

/** GitLab-noisy keys that bloat output without helping an agent reason. */
const NOISY = new Set([
  "avatar_url",
  "web_url",
  "_links",
  "http_url_to_repo",
  "ssh_url_to_repo",
  "readme_url",
  "name_with_namespace",
  "namespace",
  "references",
  "gravatar_id",
  "runners_token",
]);

/** Nested actor objects we collapse down to just their username. */
const ACTOR_KEYS = new Set(["author", "user", "assignee"]);

const MAX_DEPTH = 8;
const MAX_BODY_CHARS = 4000;
const LONG_STRING_THRESHOLD = 200;
const LONG_STRING_TRUNCATE = 2000;

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

export const API_HELP = `usage: glab-axi api [<method>] <path> [flags]
methods[6]:
  GET (default), POST, PUT, PATCH, DELETE, HEAD
path:
  Use the {project} placeholder for the current project; it is replaced with the
  URL-encoded project id, e.g. projects/{project}/members → projects/group%2Fproject/members.
  :id is accepted as an alias for {project}.
flags:
  --field/-F <k=v>      typed parameter (numbers/bools/null inferred; { or [ is JSON), repeatable
  --raw-field/-f <k=v>  raw string parameter, never parsed as JSON, repeatable
  --input <file|->      JSON request body from a file, or - for stdin
  --header/-H <k:v>     extra HTTP header, repeatable
  --method/-X <method>  HTTP method, as an alternative to the positional
  --paginate            follow pagination and aggregate all pages
  --jq <expr>           extract a value from the raw JSON via jq (-r); takes precedence over --raw
  --raw, --json         write the response body verbatim instead of TOON, byte for byte (redirect a binary such as a job artifact to a file)
arrays:
  Name a key with [] (key[]=value) and repeat it to send an array, e.g. scopes,
  assignee_ids, iids or labels. A GET sends key[]= in the query string; any
  other method sends all parameters as a JSON body with each key[] collected
  into a real array (--field values keep their inferred types).
nested:
  A bracket name (position[base_sha]) is a nested JSON object on every method
  except GET and HEAD, which keep it as a query parameter. --field
  position[new_line]=85 sends a number; the same --raw-field sends the string
  "85". --field position={...} sends that JSON object. --raw-field does not
  parse JSON. --input cannot be combined with --field or --raw-field.
  The graphql path keeps the wrapped CLI's encoding, with fields becoming variables.
ids:
  --field user_id=12 sends the number 12. An endpoint whose parameter is a
  string (comma-separated ids, e.g. projects/{project}/invitations) needs
  --raw-field user_id=12 instead.
notes:
  Any other flag, or a second positional after the path, is rejected rather than dropped: a parameter that silently goes missing answers for the wrong query.
examples:
  glab-axi api projects/{project}/members
  glab-axi api GET projects/{project}/merge_requests --field state=opened
  glab-axi api POST projects/{project}/issues --raw-field title="Bug" --raw-field description="Details"
  glab-axi api PUT projects/{project}/issues/7 --field "assignee_ids[]=12" --field "assignee_ids[]=34"
  glab-axi api projects/{project}/issues --field "iids[]=1" --field "iids[]=2"
  glab-axi api POST projects/{project}/merge_requests/5/draft_notes --input note.json
  glab-axi api projects/{project}/merge_requests/5 --jq .state
  glab-axi api projects/{project} --raw`;

// ---------------------------------------------------------------------------
// Response cleaning
// ---------------------------------------------------------------------------

/** Collapse a nested actor object to just its username, when present. */
function collapseActor(value: Json): Json {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (typeof value.username === "string") return value.username;
  }
  return undefined;
}

/** Recursively drop GitLab-noisy keys and trim long strings from API output. */
function stripNoisyFields(obj: Json, depth = 0): Json {
  if (depth >= MAX_DEPTH) return obj;
  if (Array.isArray(obj)) {
    return obj.map((item) => stripNoisyFields(item, depth + 1));
  }
  if (obj && typeof obj === "object") {
    const out: Record<string, Json> = {};
    for (const [key, value] of Object.entries(obj)) {
      if (NOISY.has(key)) continue;
      if (key.endsWith("_url")) continue;
      if (ACTOR_KEYS.has(key)) {
        const username = collapseActor(value);
        if (username !== undefined) {
          out[key] = username;
          continue;
        }
      }
      out[key] = stripNoisyFields(value, depth + 1);
    }
    return out;
  }
  if (typeof obj === "string" && obj.length > LONG_STRING_THRESHOLD) {
    const cleaned = cleanBody(obj);
    if (cleaned.length > LONG_STRING_TRUNCATE) {
      return cleaned.slice(0, LONG_STRING_TRUNCATE) + "... (truncated)";
    }
    return cleaned;
  }
  return obj;
}

// ---------------------------------------------------------------------------
// Array parameters
// ---------------------------------------------------------------------------

const ARRAY_KEY = /^(.+)\[\]$/;

function splitParam(flag: string, param: string): [string, string] {
  const eq = param.indexOf("=");
  if (eq <= 0) {
    throw new AxiError(
      `${flag} must be key=value: ${param}`,
      "VALIDATION_ERROR",
    );
  }
  return [param.slice(0, eq), param.slice(eq + 1)];
}

/** Infer a --field value's type the way the wrapped CLI does for -F. */
function typedValue(value: string): unknown {
  if (value.startsWith("@")) {
    const file = value.slice(1);
    return readFileSync(file === "-" ? 0 : file, "utf8");
  }
  if (/^[+-]?\d+$/.test(value)) return Number(value);
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null") return null;
  return value;
}

/** True when a --field value must be parsed as JSON. Same rule for every name. */
function isJsonField(raw: string, typed: boolean): boolean {
  return typed && (raw.startsWith("{") || raw.startsWith("["));
}

function jsonErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "invalid JSON";
}

/**
 * A --field value that starts with { or [ is JSON. --raw-field never calls
 * this: its text stays a literal string, even when it looks like JSON.
 */
function jsonFieldValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new AxiError(
      `--field value is not valid JSON: ${jsonErrorMessage(err)}`,
      "VALIDATION_ERROR",
      ["Use --raw-field to send the text as a literal string"],
    );
  }
}

function paramValue(raw: string, typed: boolean): unknown {
  if (isJsonField(raw, typed)) return jsonFieldValue(raw);
  return typed ? typedValue(raw) : raw;
}

interface KeySegment {
  name: string;
  array: boolean;
}

function invalidParam(key: string): never {
  throw new AxiError(`invalid parameter name: ${key}`, "VALIDATION_ERROR", [
    "Use key, key[] or key[child], or send the body with --input <file>",
  ]);
}

/** Split `scopes[]` or `position[base_sha]` into segments. A plain key is one. */
function parseKey(key: string): KeySegment[] {
  if (!key.includes("[")) return [{ name: key, array: false }];
  const segments: KeySegment[] = [];
  let i = 0;
  while (i < key.length) {
    if (key[i] === "[") {
      if (segments.length === 0) invalidParam(key);
      const end = key.indexOf("]", i);
      if (end === -1) invalidParam(key);
      const inner = key.slice(i + 1, end);
      if (inner === "") {
        if (segments[segments.length - 1].array) invalidParam(key);
        segments[segments.length - 1].array = true;
      } else if (inner.includes("[")) {
        invalidParam(key);
      } else {
        segments.push({ name: inner, array: false });
      }
      i = end + 1;
      continue;
    }
    const next = key.indexOf("[", i);
    const name = next === -1 ? key.slice(i) : key.slice(i, next);
    if (!name || segments.length > 0) invalidParam(key);
    segments.push({ name, array: false });
    i = next === -1 ? key.length : next;
  }
  if (segments.length === 0) invalidParam(key);
  return segments;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function paramConflict(name: string): never {
  throw new AxiError(
    `parameter ${name} is both a value and a nested field`,
    "VALIDATION_ERROR",
    [
      "Send one JSON object with --field key={...}, or send the body with --input <file>",
    ],
  );
}

function assignParam(
  root: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  const segments = parseKey(key);
  let container = root;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const last = i === segments.length - 1;
    const existing = container[seg.name];
    if (!last && seg.array) {
      // shortcut: array-of-object names (variables[][key]) are rejected, use --input for that shape.
      throw new AxiError(
        `parameter ${key} nests inside an array; send that body with --input <file>`,
        "VALIDATION_ERROR",
      );
    }
    if (last && seg.array) {
      if (existing === undefined) {
        container[seg.name] = [value];
        return;
      }
      if (!Array.isArray(existing)) paramConflict(seg.name);
      existing.push(value);
      return;
    }
    if (last) {
      if (isRecord(existing) || Array.isArray(existing))
        paramConflict(seg.name);
      container[seg.name] = value;
      return;
    }
    if (existing === undefined) {
      const next: Record<string, unknown> = Object.create(null);
      container[seg.name] = next;
      container = next;
      continue;
    }
    if (!isRecord(existing)) paramConflict(seg.name);
    container = existing;
  }
}

function isQueryMethod(method: string): boolean {
  return method === "GET" || method === "HEAD";
}

function needsStructuredEncode(
  method: string,
  params: ReadonlyArray<readonly [string, string, boolean]>,
): boolean {
  if (isQueryMethod(method)) {
    return params.some(([key]) => ARRAY_KEY.test(key));
  }
  return params.some(
    ([key, raw, typed]) => key.includes("[") || isJsonField(raw, typed),
  );
}

/**
 * Encode parameters ourselves when a flat map would drop what the caller asked
 * for. The wrapped CLI keys a JSON body by the literal name, so `scopes[]` and
 * `position[base_sha]` never become an array or a nested object, and GitLab
 * ignores them while the request still succeeds. GET/HEAD keep `key[]` in the
 * query string. Any other method gets one JSON body. A --raw-field value is
 * always a string; a --field value keeps type inference, and `{` / `[` is JSON
 * for every name. Returns undefined when the plain field path is still correct.
 * `graphql` stays on that path: the wrapped CLI nests variables, and a body
 * built here would put them at the top level.
 */
export function encodeArrayParams(
  method: string,
  path: string,
  fields: string[],
  rawFields: string[],
): { path: string; json?: string } | undefined {
  const params = [
    ...fields.map((f) => [...splitParam("--field", f), true] as const),
    ...rawFields.map((f) => [...splitParam("--raw-field", f), false] as const),
  ];
  if (path === "graphql" || !needsStructuredEncode(method, params)) {
    return undefined;
  }

  if (isQueryMethod(method)) {
    const query = new URLSearchParams(
      params.map(([key, value]): [string, string] => [key, value]),
    ).toString();
    return { path: `${path}${path.includes("?") ? "&" : "?"}${query}` };
  }

  const body: Record<string, unknown> = Object.create(null);
  for (const [key, raw, typed] of params) {
    assignParam(body, key, paramValue(raw, typed));
  }
  return { path, json: JSON.stringify(body) };
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

function parseMethodAndPath(
  positionals: string[],
  methodFlag: string | undefined,
): {
  method: string;
  path: string;
} {
  const rest = [...positionals];
  const positionalMethod =
    rest.length > 0 && METHODS.includes(rest[0].toUpperCase())
      ? rest.shift()!.toUpperCase()
      : undefined;
  if (methodFlag !== undefined && !METHODS.includes(methodFlag)) {
    throw new AxiError(
      `Unknown HTTP method: ${methodFlag}`,
      "VALIDATION_ERROR",
      [`Use one of ${METHODS.join(", ")}`],
    );
  }
  if (
    positionalMethod !== undefined &&
    methodFlag !== undefined &&
    positionalMethod !== methodFlag
  ) {
    throw new AxiError(
      `Conflicting methods: ${positionalMethod} and --method ${methodFlag}`,
      "VALIDATION_ERROR",
      ["Name the method once, as a positional or with --method"],
    );
  }
  // A lone recognized HTTP method with no path (e.g. `api POST`) is a usage
  // error, not a GET request to a path literally named "POST".
  if (rest.length === 0) {
    throw new AxiError(
      "API path is required: glab-axi api [<method>] <path>",
      "VALIDATION_ERROR",
    );
  }
  // A stray positional is almost always a parameter typed without its flag;
  // sending the request without it would answer at exit 0 for the wrong query.
  if (rest.length > 1) {
    throw new AxiError(
      `Unexpected argument for \`glab-axi api\`: ${rest[1]}`,
      "VALIDATION_ERROR",
      [
        "Pass request parameters with `--field k=v` (typed) or `--raw-field k=v` (string), or in the path's query string",
      ],
    );
  }
  return { method: positionalMethod ?? methodFlag ?? "GET", path: rest[0] };
}

const INPUT_HINT = [
  "Pass --input <file>, or --input - to read the JSON body from stdin",
];

/** One --input source, or undefined when the flag is absent. */
function inputSource(values: string[]): string | undefined {
  if (values.length === 0) return undefined;
  if (values.length > 1) {
    throw new AxiError(
      "--input was given more than once",
      "VALIDATION_ERROR",
      INPUT_HINT,
    );
  }
  return values[0];
}

function readInputFile(path: string): string {
  let raw: Buffer;
  try {
    raw = readFileSync(path);
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code: unknown }).code)
        : "UNKNOWN";
    if (code === "ENOENT") {
      throw new AxiError(
        `JSON body file not found: ${path}`,
        "VALIDATION_ERROR",
        INPUT_HINT,
      );
    }
    throw new AxiError(
      `Could not read JSON body file: ${path} (${code})`,
      "VALIDATION_ERROR",
    );
  }
  // TextDecoder strips a leading BOM, so a file and stdin behave the same.
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    throw new AxiError(
      `JSON body file is not valid UTF-8: ${path}`,
      "VALIDATION_ERROR",
      ["Re-encode the file as UTF-8, then retry", ...INPUT_HINT],
    );
  }
}

/**
 * Read the --input body in this process, then hand the bytes to the child on
 * stdin. Validating here keeps a bad body off the wire, and keeps the JSON
 * off the child's argv.
 */
function readJsonInput(source: string): string {
  const text =
    source === "-"
      ? readStdin({
          rejectBinaryMessage: "JSON body on stdin is not valid UTF-8",
          suggestions: INPUT_HINT,
        })
      : readInputFile(source);
  if (text.trim() === "") {
    throw new AxiError(
      source === "-"
        ? "No JSON body was piped on stdin"
        : `JSON body file is empty: ${source}`,
      "VALIDATION_ERROR",
      INPUT_HINT,
    );
  }
  try {
    JSON.parse(text);
  } catch (err) {
    throw new AxiError(
      `JSON body is not valid JSON: ${jsonErrorMessage(err)}`,
      "VALIDATION_ERROR",
      INPUT_HINT,
    );
  }
  return text;
}

/**
 * buildApiArgs always adds the body Content-Type. A caller header must replace
 * that default, not ride along, or the request sends two.
 */
function requestBody(
  content: string,
  headers: string[],
): {
  headers: string[];
  body: { content: string; contentType: string };
} {
  const kept: string[] = [];
  let contentType: string | undefined;
  for (const header of headers) {
    const sep = header.indexOf(":");
    const name = sep === -1 ? "" : header.slice(0, sep).trim().toLowerCase();
    if (name === "content-type") {
      const value = header.slice(sep + 1).trim();
      if (value) contentType = value;
      continue;
    }
    kept.push(header);
  }
  return {
    headers: kept,
    body: { content, contentType: contentType ?? "application/json" },
  };
}

export async function apiCommand(
  args: string[],
  ctx?: RepoContext,
): Promise<string> {
  if (args.length === 0 || hasFlag(args, "--help") || hasFlag(args, "-h")) {
    return API_HELP;
  }

  const flags = parseApiArgs(args);
  const { fields, rawFields, headers, paginate, raw, jqExpr } = flags;

  const { method, path: rawPath } = parseMethodAndPath(
    flags.positionals,
    flags.methodFlag,
  );
  // `:id` is the wrapped CLI's own spelling of the placeholder. Left for it to
  // fill, it would name the current directory's project and ignore -R. With no
  // project resolved, both placeholders go through as typed.
  const path = ctx?.project
    ? rawPath.replace(/\{project\}|(?<=^|\/):id(?=\/|\?|$)/g, projectId(ctx))
    : rawPath;

  const input = inputSource(flags.inputs);
  if (input !== undefined && (fields.length > 0 || rawFields.length > 0)) {
    throw new AxiError(
      "--input cannot be combined with --field or --raw-field",
      "VALIDATION_ERROR",
      ["Put every parameter in the JSON body, or omit --input and pass fields"],
    );
  }

  const arrays =
    input === undefined
      ? encodeArrayParams(method, path, fields, rawFields)
      : undefined;
  const json = input !== undefined ? readJsonInput(input) : arrays?.json;
  const binary = raw && jqExpr === undefined;
  const result = await glApiResult(
    arrays?.path ?? path,
    json !== undefined
      ? { method, paginate, ctx, binary, ...requestBody(json, headers) }
      : arrays
        ? { method, headers, paginate, ctx, binary }
        : { method, fields, rawFields, headers, paginate, ctx, binary },
  );

  if (result.exitCode !== 0) {
    throw mapGlError(errorBody(result), result.exitCode);
  }

  // `--raw` writes the undecoded bytes: decoding as text replaces every
  // non-UTF-8 byte, which is what corrupted binary downloads such as CI job
  // artifacts.
  if (binary) {
    setRawOutput(result.bytes ?? Buffer.from(result.stdout));
    return "";
  }

  // Escape hatch for callers that need to parse the response themselves,
  // mirroring `gh api --jq`. It operates on the raw, unmodified response, not
  // the noise-stripped TOON view the default path renders.
  if (jqExpr !== undefined) {
    return applyJq(result.stdout, jqExpr);
  }

  const stdout = result.stdout;
  let parsed: Json;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    const trimmed = stdout.trim();
    const truncated = trimmed.length > MAX_BODY_CHARS;
    const body = truncated ? trimmed.slice(0, MAX_BODY_CHARS) : trimmed;
    return encode({
      api_response: {
        body,
        truncated,
        ...(truncated ? { original_length: trimmed.length } : {}),
      },
    });
  }

  return encode(stripNoisyFields(parsed));
}
