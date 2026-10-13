import { glApi, requireGroup, type Json } from "../gl.js";
import { AxiError } from "../errors.js";
import type { RepoContext } from "../context.js";
import { truncateBody } from "../body.js";
import { formatCountLine } from "../format.js";
import { listUpTo } from "../paging.js";
import { getSuggestions } from "../suggestions.js";
import { refuseSubcommand } from "../refusals.js";
import { takeFlag, takeBoolFlag, takeNumber, parseLimit } from "../args.js";
import { parseFields, type FieldSpec } from "../fields.js";
import {
  field,
  pluck,
  lower,
  relativeTime,
  joinArray,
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

const EPIC_PREMIUM_HINT =
  "Epics need GitLab Premium or Ultimate; on a Free tier this path returns 404 even when the group exists";

/** Map a user-facing state to the GitLab epic state value. */
function mapState(input: string | undefined): string {
  switch ((input ?? "opened").toLowerCase()) {
    case "open":
    case "opened":
      return "opened";
    case "closed":
      return "closed";
    case "all":
      return "all";
    default:
      return input!.toLowerCase();
  }
}

function epicPath(
  ctx: RepoContext | undefined,
  iid: number,
  suffix = "",
): string {
  return `groups/${requireGroup(ctx)}/epics/${iid}${suffix}`;
}

/**
 * A 404 on an epic path is ambiguous: no such epic, no such group, or a tier
 * without epics at all. The tier case is the one an agent cannot see from the
 * status, so every epic read carries the hint rather than a bare NOT_FOUND.
 */
function withTierHint(err: unknown): never {
  if (
    err instanceof AxiError &&
    (err.code === "NOT_FOUND" || err.code === "FORBIDDEN")
  ) {
    throw new AxiError(err.message, err.code, [
      ...err.suggestions,
      EPIC_PREMIUM_HINT,
    ]);
  }
  throw err;
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

// Epic labels come back as plain strings, unlike issue labels.
const labelsField = custom("labels", (e) =>
  Array.isArray(e.labels) && e.labels.length > 0
    ? e.labels.map((l: Json) => (typeof l === "string" ? l : l?.name)).join(",")
    : "none",
);

const listSchema: FieldDef[] = [
  field("iid"),
  field("title"),
  lower("state"),
  labelsField,
  relativeTime("updated_at", "updated"),
];

const LIST_EXTRA_FIELDS: Record<string, FieldSpec> = {
  author: { jsonKey: "author", def: pluck("author", "username", "author") },
  created: {
    jsonKey: "created_at",
    def: relativeTime("created_at", "created"),
  },
  start: { jsonKey: "start_date", def: field("start_date", "start") },
  due: { jsonKey: "due_date", def: field("due_date", "due") },
  parent: { jsonKey: "parent_iid", def: field("parent_iid", "parent") },
  url: { jsonKey: "web_url", def: field("web_url", "url") },
};

// Issues under an epic span projects, so the project id is part of the key.
const epicIssuesSchema: FieldDef[] = [
  field("project_id", "project"),
  field("iid"),
  field("title"),
  lower("state"),
  joinArray("labels", "name", "labels"),
];

function viewSchema(full: boolean, includeComments: boolean): FieldDef[] {
  const base: FieldDef[] = [
    field("iid"),
    field("title"),
    lower("state"),
    pluck("author", "username", "author"),
    labelsField,
    field("start_date", "start"),
    field("due_date", "due"),
    field("parent_iid", "parent"),
    relativeTime("updated_at", "updated"),
    field("web_url", "url"),
  ];
  base.push(
    full
      ? custom("body", (e) =>
          typeof e.description === "string" ? e.description : "",
        )
      : custom("body", (e) => truncateBody(e.description, 500)),
  );
  if (!includeComments) {
    base.push(custom("comments", () => "use --comments to read them"));
  }
  return base;
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

export const EPIC_HELP = `usage: glab-axi epic <subcommand> --group <group[/subgroup]> [flags]
subcommands[2]:
  list, view <iid>
flags{list}:
  --state <open|closed|all>, --label <a,b>, --search <text>, --limit <n> (default 30), --fields <a,b,c>
flags{view}:
  --comments! (include discussion notes), --issues! (list the issues under the epic), --full! (full body)
notes:
  Epics are group-level and group-IID addressed: \`epic view 7\` is the epic numbered 7 in the group, not in any project.
  --group is required (or GITLAB_HOST plus --group); -R selects a project and is rejected here.
  Read-only. Epics need GitLab Premium or Ultimate; a Free tier answers 404.
examples:
  glab-axi epic list --group my-org/platform
  glab-axi epic list --group my-org/platform --state all --fields due,url
  glab-axi epic view 7 --group my-org/platform --issues`;

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

async function epicList(args: string[], ctx?: RepoContext): Promise<string> {
  const fieldsArg = takeFlag(args, "--fields");
  const { extraDefs } = parseFields(fieldsArg, LIST_EXTRA_FIELDS, listSchema);
  const state = mapState(takeFlag(args, "--state"));
  const label = takeFlag(args, "--label");
  const search = takeFlag(args, "--search");
  const limit = parseLimit(takeFlag(args, "--limit"), 30);
  const group = requireGroup(ctx);

  const params = new URLSearchParams();
  if (state !== "all") params.set("state", state);
  if (label) params.set("labels", label);
  if (search) params.set("search", search);
  params.set("order_by", "updated_at");

  const { data: items, total: totalCount } = await listUpTo<Json>(
    `groups/${group}/epics`,
    params,
    limit,
    { ctx },
  ).catch(withTierHint);
  const isEmpty = items.length === 0;
  const schema =
    extraDefs.length > 0 ? [...listSchema, ...extraDefs] : listSchema;
  const help = renderHelp(
    getSuggestions({
      domain: "epic",
      action: "list",
      isEmpty,
      state,
      repo: ctx,
    }),
  );
  if (isEmpty) return renderOutput(["epics: 0 matching epics found", help]);
  return renderOutput([
    formatCountLine({ count: items.length, limit, totalCount }),
    renderList("epics", items, schema),
    help,
  ]);
}

async function epicView(args: string[], ctx?: RepoContext): Promise<string> {
  const includeComments = takeBoolFlag(args, "--comments");
  const includeIssues = takeBoolFlag(args, "--issues");
  const full = takeBoolFlag(args, "--full");
  const iid = takeNumber(args, "epic");
  const epic = await glApi<Json>(epicPath(ctx, iid), { ctx }).catch(
    withTierHint,
  );

  const schema = viewSchema(full, includeComments);
  if (includeComments) {
    const notes = await glApi<Json[]>(
      `${epicPath(ctx, iid, "/notes")}?per_page=100&sort=asc`,
      { ctx },
    );
    const real = (notes ?? []).filter((n) => !n.system);
    schema.push(
      custom("comments", () =>
        real.map((n) => ({
          author: n.author?.username ?? "unknown",
          body: n.body ?? "",
          created: n.created_at ?? "",
        })),
      ),
    );
  }
  const blocks: Array<string | undefined> = [
    renderDetail("epic", epic, schema),
  ];
  if (includeIssues) {
    const issues = await glApi<Json[]>(
      `${epicPath(ctx, iid, "/issues")}?per_page=100`,
      { ctx },
    );
    const rows = issues ?? [];
    blocks.push(
      rows.length === 0
        ? "issues: none under this epic"
        : renderList("issues", rows, epicIssuesSchema),
    );
  }
  blocks.push(
    renderHelp(
      getSuggestions({
        domain: "epic",
        action: "view",
        id: iid,
        state: epic.state,
        repo: ctx,
        ran: { issues: includeIssues, comments: includeComments },
      }),
    ),
  );
  return renderOutput(blocks);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export async function epicCommand(
  args: string[],
  ctx?: RepoContext,
): Promise<string> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "list":
      return epicList(rest, ctx);
    case "view":
      return epicView(rest, ctx);
    case undefined:
    case "--help":
    case "-h":
      return EPIC_HELP;
    default:
      return refuseSubcommand("epic", sub, EPIC_HELP);
  }
}
