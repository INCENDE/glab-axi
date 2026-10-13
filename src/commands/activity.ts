import { encode } from "@toon-format/toon";
import { requireProject, scopeBase, type Json } from "../gl.js";
import { listAll, LIST_ALL_MAX_ROWS, type ListAllResult } from "../paging.js";
import { AxiError } from "../errors.js";
import type { RepoContext } from "../context.js";
import { getSuggestions } from "../suggestions.js";
import { takeFlag } from "../args.js";
import { parseFields, type FieldSpec } from "../fields.js";
import {
  parseWindow,
  inWindow,
  dateIn,
  windowOffset,
  type Window,
} from "../dates.js";
import {
  field,
  pluck,
  lower,
  boolYesNo,
  joinArray,
  custom,
  renderList,
  renderHelp,
  renderOutput,
  type FieldDef,
} from "../toon.js";

// ---------------------------------------------------------------------------
// Sections
//
// One digest, seven server queries, each paired with the timestamp that
// actually decides membership. GitLab's `updated_after`/`created_after` only
// narrow the fetch: a rebase or a bot relabel bumps `updated_at` on an MR
// merged months ago, so every row is re-checked client-side against the field
// that means what the section name says (merged_at, closed_at, ...). Moving
// that check in here is the point of the command: it used to be prose an
// agent re-derived, and re-paid for, on every run.
// ---------------------------------------------------------------------------

type SectionName =
  | "merged_mrs"
  | "open_mrs"
  | "issues_created"
  | "issues_closed"
  | "issues_touched"
  | "releases"
  | "tags";

const SECTION_ORDER: SectionName[] = [
  "merged_mrs",
  "open_mrs",
  "issues_created",
  "issues_closed",
  "issues_touched",
  "releases",
  "tags",
];

/** Touched-issue rows sharing one `updated_at` beyond this many are one bulk edit. */
const BULK_UPDATE_THRESHOLD = 5;

const LABELS = joinArray("labels", "name", "labels");

function dateField(key: string, as: string, tz: string): FieldDef {
  return custom(as, (row) => dateIn(row[key], tz));
}

function mergedMrSchema(tz: string): FieldDef[] {
  return [
    field("iid"),
    field("title"),
    dateField("merged_at", "merged", tz),
    LABELS,
  ];
}

function openMrSchema(tz: string): FieldDef[] {
  return [
    field("iid"),
    field("title"),
    dateField("updated_at", "updated", tz),
    boolYesNo("draft", "draft"),
    LABELS,
  ];
}

const issuesCreatedSchema: FieldDef[] = [
  field("iid"),
  field("title"),
  lower("state"),
  LABELS,
];

function issuesClosedSchema(tz: string): FieldDef[] {
  return [
    field("iid"),
    field("title"),
    dateField("closed_at", "closed", tz),
    LABELS,
  ];
}

function issuesTouchedSchema(tz: string): FieldDef[] {
  return [
    field("iid"),
    field("title"),
    lower("state"),
    dateField("updated_at", "updated", tz),
    LABELS,
  ];
}

function releaseSchema(tz: string): FieldDef[] {
  return [
    field("tag_name", "tag"),
    field("name"),
    dateField("released_at", "released", tz),
  ];
}

function tagSchema(tz: string): FieldDef[] {
  return [
    field("name"),
    custom("date", (t) => dateIn(t?.commit?.created_at, tz)),
  ];
}

/**
 * Off by default: a digest is usually being written up for someone who wants
 * outcomes, not names, and the omitted column is also the cheaper output.
 * Applies to the MR and issue sections, where GitLab exposes these keys.
 */
const EXTRA_FIELDS: Record<string, FieldSpec> = {
  author: {
    jsonKey: "author",
    def: pluck("author", "username", "author"),
  },
  url: { jsonKey: "web_url", def: field("web_url", "url") },
  milestone: {
    jsonKey: "milestone",
    def: pluck("milestone", "title", "milestone"),
  },
  assignees: {
    jsonKey: "assignees",
    def: joinArray("assignees", "username", "assignees"),
  },
};

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

export const ACTIVITY_HELP = `usage: glab-axi activity --since <date> [flags]
subcommands[1]:
  (none) - one digest of what happened in a project (or a --group) over a period
flags{activity}:
  --since <YYYY-MM-DD|ISO 8601> (required), --until <YYYY-MM-DD|ISO 8601> (default: now), --tz <+HH:MM> (offset a bare date is read in; default: this machine's), --sections <a,b,c> (default: all), --fields <author,url,milestone,assignees> (extra columns on MR and issue rows)
sections[7]:
  merged_mrs (merged_at in window), open_mrs (still open, updated in window), issues_created (created_at in window), issues_closed (closed_at in window), issues_touched (updated in window, minus created and closed), releases (released_at in window), tags (tags with no release, commit date in window)
notes:
  A bare date is a whole day, inclusive at both ends, in --tz. The resolved window is printed so the range actually queried is auditable.
  Server-side date filters only narrow the fetch; every row is re-checked against the timestamp its section is named for (merged_at, closed_at, ...), since a rebase or relabel also bumps updated_at.
  issues_touched folds a run of more than ${BULK_UPDATE_THRESHOLD} issues touched within seconds of each other into a bulk_updates entry: that is a label or milestone pass, not work on each issue.
  The digest is all-or-nothing: if any query fails the command fails, so a fetch error can never read as a quiet period. Under --group, tags are project-only and are skipped.
  Read-only. Paginates every query up to ${LIST_ALL_MAX_ROWS} rows; a section with more stops there and is reported as truncated rather than silently narrowed.
examples:
  glab-axi activity --since 2026-08-01 --until 2026-08-31 --tz +08:00
  glab-axi activity --since 2026-09-01
  glab-axi activity --since 2026-08-01 --until 2026-08-31 --sections merged_mrs,releases
  glab-axi activity --since 2026-08-01 --group my-org/platform --fields author`;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function parseSections(raw: string | undefined): Set<SectionName> {
  if (raw === undefined) return new Set(SECTION_ORDER);
  const requested = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const unknown = requested.filter(
    (s) => !SECTION_ORDER.includes(s as SectionName),
  );
  if (unknown.length > 0 || requested.length === 0) {
    throw new AxiError(
      `Unknown section(s): ${unknown.join(", ") || "(none given)"}. Available: ${SECTION_ORDER.join(", ")}`,
      "VALIDATION_ERROR",
    );
  }
  return new Set(requested as SectionName[]);
}

/** Rows whose `key` timestamp is inside the window. */
export function keepInWindow(
  rows: Json[],
  key: string,
  window: Window,
): Json[] {
  return rows.filter((r) => inWindow(r?.[key], window));
}

/** Rows of `rows` whose iid is not in any of the `exclude` sets. */
export function subtractByIid(rows: Json[], ...exclude: Json[][]): Json[] {
  const seen = new Set<string>();
  for (const set of exclude) for (const r of set) seen.add(rowKey(r));
  return rows.filter((r) => !seen.has(rowKey(r)));
}

/**
 * Under --group, rows come from many projects and an iid alone is ambiguous,
 * so identity is (project_id, iid).
 */
function rowKey(r: Json): string {
  return `${r?.project_id ?? ""}#${r?.iid ?? ""}`;
}

export interface BulkUpdate {
  from: string;
  to: string;
  count: number;
  iids: string;
}

/** Successive touches closer than this belong to one bulk edit. */
const BULK_GAP_MS = 10_000;

/**
 * Split touched issues into individually-listed rows and bulk edits.
 *
 * A label or milestone pass over many issues does not stamp them all in one
 * second: GitLab updates them one after another, a few per second, for as
 * long as it takes (a real pass of 83 issues spanned two minutes). So rows are
 * sorted by `updated_at` and chained while the gap between neighbours stays
 * under BULK_GAP_MS; a chain longer than `threshold` is one bulk edit, and
 * listing each member would credit work that did not happen.
 */
export function foldBulkUpdates(
  rows: Json[],
  threshold = BULK_UPDATE_THRESHOLD,
): { rows: Json[]; bulk: BulkUpdate[] } {
  const stamped = rows
    .map((r) => ({ row: r, t: Date.parse(r?.updated_at ?? "") }))
    .filter((x) => !Number.isNaN(x.t))
    .sort((a, b) => a.t - b.t);
  const unstamped = rows.filter((r) =>
    Number.isNaN(Date.parse(r?.updated_at ?? "")),
  );
  const kept: Json[] = [...unstamped];
  const bulk: BulkUpdate[] = [];
  let chain: typeof stamped = [];
  const flush = (): void => {
    if (chain.length > threshold) {
      bulk.push({
        from: chain[0].row.updated_at,
        to: chain[chain.length - 1].row.updated_at,
        count: chain.length,
        iids: chain.map((x) => x.row.iid).join(","),
      });
    } else {
      kept.push(...chain.map((x) => x.row));
    }
    chain = [];
  };
  for (const item of stamped) {
    const last = chain[chain.length - 1];
    if (last && item.t - last.t > BULK_GAP_MS) flush();
    chain.push(item);
  }
  flush();
  return { rows: kept, bulk };
}

/** Tags that have no release at all; a tag with a release is dated by it. */
export function tagsWithoutRelease(tags: Json[], releases: Json[]): Json[] {
  const released = new Set(releases.map((r) => r?.tag_name).filter(Boolean));
  return tags.filter((t) => !released.has(t?.name));
}

function renderSection(
  label: string,
  rows: Json[],
  schema: FieldDef[],
): string {
  return rows.length
    ? renderList(label, rows, schema)
    : `${label}: none in window`;
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

export async function activityCommand(
  args: string[],
  ctx?: RepoContext,
): Promise<string> {
  const sub = args[0];
  if (sub === "--help" || sub === "-h" || sub === "help") return ACTIVITY_HELP;
  if (sub !== undefined && !sub.startsWith("--")) {
    throw new AxiError(
      `activity takes no subcommand, got: ${sub}`,
      "VALIDATION_ERROR",
      ["Run `glab-axi activity --since <date>`; narrow with --sections"],
    );
  }

  const since = takeFlag(args, "--since");
  const until = takeFlag(args, "--until");
  const tz = takeFlag(args, "--tz");
  const sections = parseSections(takeFlag(args, "--sections"));
  const { extraDefs } = parseFields(takeFlag(args, "--fields"), EXTRA_FIELDS);
  const window = parseWindow(since, until, tz);
  const offset = windowOffset(window);
  const base = scopeBase(ctx);
  const groupScoped = Boolean(ctx?.group);

  // issues_touched subtracts the created and closed sets, so it needs both
  // fetches even when neither of those sections was asked for.
  const wantCreated =
    sections.has("issues_created") || sections.has("issues_touched");
  const wantClosed =
    sections.has("issues_closed") || sections.has("issues_touched");
  const wantTags = sections.has("tags") && !groupScoped;
  // A release dates its tag, so the tag section needs releases even when the
  // releases section itself was not asked for.
  const wantReleases = sections.has("releases") || wantTags;

  const none = (): Promise<ListAllResult<Json>> =>
    Promise.resolve({ data: [], truncated: false });
  const fetch = (
    path: string,
    params: Record<string, string> = {},
  ): Promise<ListAllResult<Json>> =>
    listAll<Json>(path, new URLSearchParams(params), { ctx });

  // Promise.all is the all-or-nothing contract: one failed query fails the
  // digest, so an outage never reads as "nothing happened".
  const [merged, open, created, closed, touched, releases, tags] =
    await Promise.all([
      sections.has("merged_mrs")
        ? fetch(`${base}/merge_requests`, {
            scope: "all",
            state: "merged",
            updated_after: window.since,
          })
        : none(),
      sections.has("open_mrs")
        ? fetch(`${base}/merge_requests`, {
            scope: "all",
            state: "opened",
            updated_after: window.since,
            updated_before: window.until,
          })
        : none(),
      wantCreated
        ? fetch(`${base}/issues`, {
            scope: "all",
            created_after: window.since,
            created_before: window.until,
          })
        : none(),
      wantClosed
        ? fetch(`${base}/issues`, {
            scope: "all",
            state: "closed",
            updated_after: window.since,
          })
        : none(),
      sections.has("issues_touched")
        ? fetch(`${base}/issues`, {
            scope: "all",
            updated_after: window.since,
            updated_before: window.until,
          })
        : none(),
      wantReleases ? fetch(`${base}/releases`) : none(),
      wantTags
        ? fetch(`projects/${requireProject(ctx)}/repository/tags`)
        : none(),
    ]);

  const mergedRows = keepInWindow(merged.data, "merged_at", window);
  const openRows = keepInWindow(open.data, "updated_at", window);
  const createdRows = keepInWindow(created.data, "created_at", window);
  const closedRows = keepInWindow(closed.data, "closed_at", window);
  const touchedAll = subtractByIid(
    keepInWindow(touched.data, "updated_at", window),
    createdRows,
    closedRows,
  );
  const { rows: touchedRows, bulk } = foldBulkUpdates(touchedAll);
  const releaseRows = keepInWindow(releases.data, "released_at", window);
  const tagRows = keepInWindow(
    tagsWithoutRelease(tags.data, releases.data).map((t) => ({
      ...t,
      commit_created_at: t?.commit?.created_at,
    })),
    "commit_created_at",
    window,
  );

  const truncated: string[] = [];
  const pairs: Array<[SectionName, ListAllResult<Json>]> = [
    ["merged_mrs", merged],
    ["open_mrs", open],
    ["issues_created", created],
    ["issues_closed", closed],
    ["issues_touched", touched],
    ["releases", releases],
    ["tags", tags],
  ];
  for (const [name, result] of pairs)
    if (result.truncated) truncated.push(name);

  const withExtras = (schema: FieldDef[]): FieldDef[] =>
    extraDefs.length ? [...schema, ...extraDefs] : schema;

  const blocks: Array<string | undefined> = [
    encode({
      window: {
        since: window.since,
        until: window.until,
        scope: ctx?.group ? `group ${ctx.group}` : (ctx?.project ?? "unknown"),
      },
    }),
  ];
  if (truncated.length) {
    blocks.push(
      `truncated: ${truncated.join(",")} (hit the ${LIST_ALL_MAX_ROWS}-row cap; counts below are floors)`,
    );
  }
  for (const name of SECTION_ORDER) {
    if (!sections.has(name)) continue;
    switch (name) {
      case "merged_mrs":
        blocks.push(
          renderSection(name, mergedRows, withExtras(mergedMrSchema(offset))),
        );
        break;
      case "open_mrs":
        blocks.push(
          renderSection(name, openRows, withExtras(openMrSchema(offset))),
        );
        break;
      case "issues_created":
        blocks.push(
          renderSection(name, createdRows, withExtras(issuesCreatedSchema)),
        );
        break;
      case "issues_closed":
        blocks.push(
          renderSection(
            name,
            closedRows,
            withExtras(issuesClosedSchema(offset)),
          ),
        );
        break;
      case "issues_touched":
        blocks.push(
          renderSection(
            name,
            touchedRows,
            withExtras(issuesTouchedSchema(offset)),
          ),
        );
        if (bulk.length) {
          blocks.push(
            renderList("bulk_updates", bulk, [
              field("from"),
              field("to"),
              field("count"),
              field("iids"),
            ]),
          );
        }
        break;
      case "releases":
        blocks.push(renderSection(name, releaseRows, releaseSchema(offset)));
        break;
      case "tags":
        blocks.push(
          groupScoped
            ? "tags: not available at group scope (tags belong to one project)"
            : renderSection(name, tagRows, tagSchema(offset)),
        );
        break;
    }
  }
  blocks.push(
    renderHelp(
      getSuggestions({
        domain: "activity",
        action: "digest",
        repo: ctx,
        isEmpty:
          mergedRows.length +
            openRows.length +
            createdRows.length +
            closedRows.length +
            touchedRows.length +
            releaseRows.length +
            tagRows.length ===
          0,
      }),
    ),
  );
  return renderOutput(blocks);
}
