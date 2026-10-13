import { encode } from "@toon-format/toon";
import { glApiResult, projectId, errorBody, type Json } from "../gl.js";
import { AxiError, mapGlError } from "../errors.js";
import type { RepoContext } from "../context.js";
import { hasFlag } from "../args.js";
import { applyJq } from "../machine.js";
import { cleanBody } from "../body.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];

type ValueKind = "field" | "rawField" | "header" | "method" | "jq";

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
};

/** What a missing value looks like, for the error that asks for it. */
const VALUE_EXAMPLES: Record<ValueKind, string> = {
  field: "key=value",
  rawField: "key=value",
  header: "'Key: value'",
  method: "POST",
  jq: "'.state'",
};

const BOOL_FLAGS = new Set(["--paginate", "--raw", "--json"]);

interface ApiArgs {
  positionals: string[];
  fields: string[];
  rawFields: string[];
  headers: string[];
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
          "Valid flags for `glab-axi api`: --field/-F, --raw-field/-f, --header/-H, --method/-X, --paginate, --jq, --raw/--json",
        ],
      );
    }
    const value = eq === -1 ? args[++i] : arg.slice(eq + 1);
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
  --field/-F <k=v>      typed parameter (numbers/bools/null inferred), repeatable
  --raw-field/-f <k=v>  raw string parameter, repeatable
  --header/-H <k:v>     extra HTTP header, repeatable
  --method/-X <method>  HTTP method, as an alternative to the positional
  --paginate            follow pagination and aggregate all pages
  --jq <expr>           extract a value from the raw JSON via jq (-r); takes precedence over --raw
  --raw, --json         print the raw JSON response verbatim instead of TOON
notes:
  Any other flag, or a second positional after the path, is rejected rather than dropped: a parameter that silently goes missing answers for the wrong query.
examples:
  glab-axi api projects/{project}/members
  glab-axi api GET projects/{project}/merge_requests --field state=opened
  glab-axi api POST projects/{project}/issues --raw-field title="Bug" --raw-field description="Details"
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

  const result = await glApiResult(path, {
    method,
    fields,
    rawFields,
    headers,
    paginate,
    ctx,
  });

  if (result.exitCode !== 0) {
    throw mapGlError(errorBody(result), result.exitCode);
  }

  // Escape hatches for callers that need to parse the response themselves,
  // mirroring `gh api --jq` / raw JSON. Both operate on the raw, unmodified
  // response, not the noise-stripped TOON view the default path renders.
  if (jqExpr !== undefined) {
    return applyJq(result.stdout, jqExpr);
  }
  if (raw) {
    return result.stdout.trim();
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
