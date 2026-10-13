import { basename } from "node:path";
import { encode } from "@toon-format/toon";
import { glApi, glApiResult, requireProject, type Json } from "../gl.js";
import { AxiError } from "../errors.js";
import type { RepoContext } from "../context.js";
import { takeBody } from "../body.js";
import { renderDiff } from "../diff.js";
import {
  dateIn,
  localOffset,
  parseOpenWindow,
  windowOffset,
} from "../dates.js";
import { formatCountLine } from "../format.js";
import { listUpTo } from "../paging.js";
import { getSuggestions, repoFlag } from "../suggestions.js";
import { refuseSubcommand } from "../refusals.js";
import { takeFlag, takeBoolFlag, getPositional, parseLimit } from "../args.js";
import { parseFields, type FieldSpec } from "../fields.js";
import { readStdin } from "../stdin.js";
import { spillText } from "../spill.js";
import {
  field,
  custom,
  renderList,
  renderDetail,
  renderHelp,
  renderOutput,
  type FieldDef,
} from "../toon.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a `projects/:id/repository/...` REST path. */
function repositoryPath(ctx: RepoContext | undefined, suffix: string): string {
  return `projects/${requireProject(ctx)}/repository${suffix}`;
}

const CONTENT_SUGGESTIONS = [
  'Pass --content "<text>" or --content-file <path>, or pipe it: `cat ci.yml | glab-axi repo create-file .gitlab-ci.yml`',
];

// create-file writes UTF-8 text only; GitLab's encoding=base64 (binary) upload
// is a deliberate future addition, not implemented here.
const BINARY_CONTENT_ERROR =
  "Binary content is not supported - repo create-file writes text files only";

/**
 * Resolve the file content: --content, --content-file, or piped stdin.
 * Unlike `variable set`, a trailing newline is preserved - it is part of the
 * file being written, not shell noise. --content-file and piped content are
 * validated as UTF-8 text before use: a naive lossy decode would silently
 * corrupt binary input (e.g. an image) with no error.
 */
function resolveContent(args: string[]): string {
  const body = takeBody(args, {
    inlineFlags: ["--content"],
    fileFlags: ["--content-file"],
    label: "content",
    suggestions: CONTENT_SUGGESTIONS,
    rejectBinaryMessage: BINARY_CONTENT_ERROR,
  });
  if (body !== undefined) return body;
  const piped = readStdin({
    rejectBinaryMessage: BINARY_CONTENT_ERROR,
    suggestions: CONTENT_SUGGESTIONS,
  });
  if (piped === "") {
    throw new AxiError(
      "File content is required",
      "VALIDATION_ERROR",
      CONTENT_SUGGESTIONS,
    );
  }
  return piped;
}

/**
 * The project's own default branch, used when --branch/--ref is omitted. This
 * costs one GET, but the alternative is the caller making that same lookup
 * (`project view`) before every write.
 */
export async function resolveDefaultBranch(
  ctx: RepoContext | undefined,
  suggestions: string[],
): Promise<string> {
  const proj = await glApi<Json>(`projects/${requireProject(ctx)}`, { ctx });
  const branch = proj?.default_branch;
  if (!branch) {
    throw new AxiError(
      "This project has no default branch - its repository is empty",
      "VALIDATION_ERROR",
      suggestions,
    );
  }
  return branch;
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

/** Chars of a file shown inline before the rest is spilled to disk. */
const FILE_HEAD_CHARS = 20000;
/** Ceiling on commits one `repo commits` call walks. */
const COMMITS_MAX = 1000;
const BINARY_FILE_ERROR =
  "This file is not UTF-8 text - repo file reads text files only";

// ---------------------------------------------------------------------------
// Schemas (repo commits)
// ---------------------------------------------------------------------------

function commitsSchema(offset: string): FieldDef[] {
  return [
    field("short_id", "sha"),
    field("title"),
    field("author_name", "author"),
    custom("date", (c) => dateIn(c.committed_date, offset)),
  ];
}

const COMMITS_EXTRA_FIELDS: Record<string, FieldSpec> = {
  full_sha: { jsonKey: "id", def: field("id", "full_sha") },
  message: { jsonKey: "message", def: field("message") },
  committed: {
    jsonKey: "committed_date",
    def: field("committed_date", "committed"),
  },
  url: { jsonKey: "web_url", def: field("web_url", "url") },
};

export const REPO_HELP = `usage: glab-axi repo <subcommand> [flags]
subcommands[5]:
  commits, file <path>, compare, create-file <path>, create-branch <name>
flags{commits}:
  --ref <branch|tag|sha> (default: the project's default branch), --since <date>, --until <date>, --tz <+HH:MM>, --path <file-or-dir>, --limit <n> (default 30), --fields <a,b,c> (full_sha, message, committed, url)
flags{file}:
  --ref <branch|tag|sha> (default: the project's default branch), --full! (whole file inline instead of the first ${FILE_HEAD_CHARS} chars)
flags{compare}:
  --from <ref> (required), --to <ref> (required), --full! (complete unified diff instead of the per-file summary)
flags{create-file}:
  --content <text> | --content-file <path> (or pipe the content on stdin), --branch <name> (default: the project's default branch), --message <text> (commit message; default "Add <path>")
flags{create-branch}:
  --ref <branch|commit> (branch point; default: the project's default branch)
notes:
  commits, file, and compare are read-only. A truncated file also spills the whole content to a local temp file (full_file) to grep instead of paying for --full. compare answers "what changed between two refs" the way \`mr diff\` does for a merge request (from..to, so --from main --to feature shows feature's changes).
  repo writes the project's git contents (files, branches); \`project\` addresses the project itself. Both subcommands are idempotent: an existing file or branch is a no-op (already: true), never an overwrite - to change a file's content, commit it under a new path or branch.
  create-file commits directly to --branch, and creates that branch when the repository is still empty (the one case where --branch cannot be defaulted).
  create-file writes UTF-8 text only - binary content (images, compiled assets) is rejected with an actionable error rather than silently corrupted. Base64/binary upload support is a possible future addition, not implemented here.
examples:
  glab-axi repo commits --since 2026-09-01 --limit 100
  glab-axi repo commits --ref release/1.2 --path backend/src
  glab-axi repo file CLAUDE.md
  glab-axi repo file src/app.ts --ref feature-x --full
  glab-axi repo compare --from main --to feature-x
  glab-axi repo create-file README.md --content "# my-service"
  glab-axi repo create-file .gitlab-ci.yml --content-file ci.yml --message "Add CI config"
  glab-axi repo create-branch feature-x --ref main
  glab-axi repo create-file src/app.ts --branch feature-x --content "export const app = 1;"`;

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

/**
 * `repo commits` - the commit log of a ref, newest first, with optional
 * date and path filters. Dates are rendered as calendar days in --tz (or the
 * machine's offset), which is what a changelog or a report wants; the exact
 * timestamp is behind --fields committed.
 */
async function repoCommits(args: string[], ctx?: RepoContext): Promise<string> {
  const fieldsArg = takeFlag(args, "--fields");
  // The offset only shapes the date values, not the column names.
  const { extraDefs } = parseFields(
    fieldsArg,
    COMMITS_EXTRA_FIELDS,
    commitsSchema(localOffset()),
  );
  const ref = takeFlag(args, "--ref");
  const path = takeFlag(args, "--path");
  const limit = parseLimit(takeFlag(args, "--limit"), 30);
  const tz = takeFlag(args, "--tz");
  const window = parseOpenWindow(
    takeFlag(args, "--since"),
    takeFlag(args, "--until"),
    tz,
  );
  const offset = window?.since
    ? windowOffset({ since: window.since, until: "" })
    : window?.until
      ? windowOffset({ since: window.until, until: "" })
      : localOffset();

  const params = new URLSearchParams();
  if (ref) params.set("ref_name", ref);
  if (path) params.set("path", path);
  if (window?.since) params.set("since", window.since);
  if (window?.until) params.set("until", window.until);

  const { data: commits } = await listUpTo<Json>(
    repositoryPath(ctx, "/commits"),
    params,
    Math.min(limit, COMMITS_MAX),
    { ctx },
  );
  const isEmpty = commits.length === 0;
  const help = renderHelp(
    getSuggestions({
      domain: "repo",
      action: "commits",
      isEmpty,
      branch: ref,
      repo: ctx,
    }),
  );
  if (isEmpty) return renderOutput(["commits: 0 matching commits found", help]);
  const schema = [...commitsSchema(offset), ...extraDefs];
  return renderOutput([
    formatCountLine({ count: commits.length, limit }),
    renderList("commits", commits, schema),
    help,
  ]);
}

/**
 * `repo file <path>` - a file's content at a ref. GitLab hands the bytes back
 * base64-encoded, which is what lets a binary be detected honestly: a strict
 * UTF-8 decode of the real bytes fails, where a lossy `raw` read would have
 * shown mojibake as if it were the file. The first FILE_HEAD_CHARS are shown
 * inline (a file's head carries its imports and doc comment, unlike a log
 * whose tail carries the error); the whole file is spilled beside it.
 */
async function repoFile(args: string[], ctx?: RepoContext): Promise<string> {
  requireProject(ctx);
  const full = takeBoolFlag(args, "--full");
  const refFlag = takeFlag(args, "--ref");
  const path = getPositional(args, 0);
  if (!path) {
    throw new AxiError("Missing file path", "VALIDATION_ERROR", [
      "glab-axi repo file <path> [--ref <branch>] [--full]",
    ]);
  }
  const ref =
    refFlag ??
    (await resolveDefaultBranch(ctx, ["Pass --ref <branch> explicitly"]));
  const meta = await glApi<Json>(
    `${repositoryPath(ctx, `/files/${encodeURIComponent(path)}`)}?ref=${encodeURIComponent(ref)}`,
    { ctx },
  );
  if (typeof meta?.content !== "string") {
    throw new AxiError(`Unexpected file payload for ${path}@${ref}`, "UNKNOWN");
  }
  const raw = Buffer.from(meta.content, "base64");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    throw new AxiError(BINARY_FILE_ERROR, "VALIDATION_ERROR", [
      `Run \`glab-axi api "projects/{project}/repository/files/${encodeURIComponent(path)}/raw?ref=${encodeURIComponent(ref)}" > <local-path>\` to download it`,
    ]);
  }

  const originalLength = text.length;
  const truncated = !full && originalLength > FILE_HEAD_CHARS;
  const shown = truncated ? text.slice(0, FILE_HEAD_CHARS) : text;
  const envelope: Record<string, Json> = {
    path,
    ref,
    size: raw.length,
    truncated,
  };
  let logFile: string | undefined;
  if (truncated) {
    envelope.original_length = originalLength;
    logFile = spillText(basename(path), text);
    if (logFile) envelope.full_file = logFile;
  }
  envelope.content = shown;

  return renderOutput([
    encode({ file: envelope }),
    renderHelp(
      getSuggestions({
        domain: "repo",
        action: "file",
        id: path,
        branch: ref,
        repo: ctx,
        logFile,
        shown: truncated ? FILE_HEAD_CHARS : undefined,
        total: truncated ? originalLength : undefined,
      }),
    ),
  ]);
}

/**
 * `repo compare --from <a> --to <b>` - what `to` changes relative to `from`,
 * rendered exactly like `mr diff`. GitLab's compare can time out on a huge
 * range and says so with `compare_timeout`, which is surfaced as a truncation
 * rather than dropped.
 */
async function repoCompare(args: string[], ctx?: RepoContext): Promise<string> {
  const full = takeBoolFlag(args, "--full");
  const from = takeFlag(args, "--from");
  const to = takeFlag(args, "--to");
  if (!from || !to) {
    throw new AxiError(
      "--from and --to are both required",
      "VALIDATION_ERROR",
      ["glab-axi repo compare --from main --to feature-x [--full]"],
    );
  }
  const params = new URLSearchParams({ from, to });
  const data = await glApi<Json>(
    `${repositoryPath(ctx, "/compare")}?${params.toString()}`,
    { ctx },
  );
  const diffs: Json[] = Array.isArray(data?.diffs) ? data.diffs : [];
  const commits: Json[] = Array.isArray(data?.commits) ? data.commits : [];
  const range = `${from}..${to}`;
  const nextSteps = getSuggestions({
    domain: "repo",
    action: "compare",
    id: range,
    repo: ctx,
  });
  const body = renderDiff({
    label: "compare",
    head: { from, to, commits: commits.length },
    changes: diffs,
    overflow: data?.compare_timeout === true,
    overflowNote: "server timed out: range too large",
    full,
    emptyLine:
      data?.compare_same_ref === true
        ? `compare: ${range} are the same ref`
        : `compare: no file changes between ${range}`,
    fullCommand: `glab-axi repo compare --from ${from} --to ${to} --full${repoFlag({ domain: "repo", action: "compare", repo: ctx })}`,
    nextSteps,
  });
  if (diffs.length === 0 || full) return body;
  return `commits: ${commits.length}\n${body}`;
}

async function repoCreateFile(
  args: string[],
  ctx?: RepoContext,
): Promise<string> {
  requireProject(ctx);
  // Take every flag before reading the positional, so a flag's value is never
  // mistaken for the file path.
  const branchFlag = takeFlag(args, "--branch");
  const message = takeFlag(args, "--message");
  const content = resolveContent(args);
  const path = getPositional(args, 0);
  if (!path) {
    throw new AxiError("Missing file path", "VALIDATION_ERROR", [
      'glab-axi repo create-file <path> --content "<text>" [--branch <name>] [--message "<text>"]',
    ]);
  }
  const branch =
    branchFlag ??
    (await resolveDefaultBranch(ctx, [
      "Pass --branch <name> to create the repository's first branch along with this file, e.g. `--branch main`",
    ]));

  const encodedPath = encodeURIComponent(path);
  const suggestions = renderHelp(
    getSuggestions({
      domain: "repo",
      action: "create-file",
      id: path,
      branch,
      repo: ctx,
    }),
  );

  // Idempotent: GET first so a repeat create is a definitive no-op. Any other
  // failure (e.g. 403) falls through to the POST, which surfaces the real error.
  const existing = await glApiResult(
    repositoryPath(
      ctx,
      `/files/${encodedPath}?ref=${encodeURIComponent(branch)}`,
    ),
    { ctx },
  );
  if (existing.exitCode === 0) {
    return renderOutput([
      renderDetail("file", { file: path, branch, already: true }, [
        field("file"),
        field("branch"),
        field("already"),
      ]),
      suggestions,
    ]);
  }

  const created = await glApi<Json>(
    repositoryPath(ctx, `/files/${encodedPath}`),
    {
      method: "POST",
      rawFields: [
        `branch=${branch}`,
        `content=${content}`,
        `commit_message=${message ?? `Add ${path}`}`,
      ],
      ctx,
    },
  );

  return renderOutput([
    renderDetail(
      "created",
      { file: created?.file_path ?? path, branch: created?.branch ?? branch },
      [field("file"), field("branch")],
    ),
    suggestions,
  ]);
}

async function repoCreateBranch(
  args: string[],
  ctx?: RepoContext,
): Promise<string> {
  requireProject(ctx);
  const refFlag = takeFlag(args, "--ref");
  const name = getPositional(args, 0);
  if (!name) {
    throw new AxiError("Missing branch name", "VALIDATION_ERROR", [
      "glab-axi repo create-branch <name> [--ref <branch|commit>]",
    ]);
  }
  const ref =
    refFlag ??
    (await resolveDefaultBranch(ctx, [
      'Seed the repository first: `glab-axi repo create-file README.md --branch main --content "..."`',
      "Or pass --ref <branch|commit> to branch from an existing ref",
    ]));

  const suggestions = renderHelp(
    getSuggestions({
      domain: "repo",
      action: "create-branch",
      id: name,
      repo: ctx,
    }),
  );

  const existing = await glApiResult(
    repositoryPath(ctx, `/branches/${encodeURIComponent(name)}`),
    { ctx },
  );
  if (existing.exitCode === 0) {
    return renderOutput([
      renderDetail("branch", { branch: name, already: true }, [
        field("branch"),
        field("already"),
      ]),
      suggestions,
    ]);
  }

  const created = await glApi<Json>(repositoryPath(ctx, "/branches"), {
    method: "POST",
    rawFields: [`branch=${name}`, `ref=${ref}`],
    ctx,
  });

  return renderOutput([
    renderDetail(
      "created",
      {
        branch: created?.name ?? name,
        ref,
        commit: created?.commit?.short_id ?? null,
      },
      [field("branch"), field("ref"), field("commit")],
    ),
    suggestions,
  ]);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export async function repoCommand(
  args: string[],
  ctx?: RepoContext,
): Promise<string> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "commits":
    case "log":
      return repoCommits(rest, ctx);
    case "file":
    case "cat":
      return repoFile(rest, ctx);
    case "compare":
      return repoCompare(rest, ctx);
    case "create-file":
      return repoCreateFile(rest, ctx);
    case "create-branch":
      return repoCreateBranch(rest, ctx);
    case "--help":
    case "-h":
    case "help":
    case undefined:
      return REPO_HELP;
    default:
      return refuseSubcommand("repo", sub, REPO_HELP);
  }
}
