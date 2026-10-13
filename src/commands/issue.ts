import {
  glApi,
  glApiList,
  requireProject,
  scopeBase,
  type Json,
} from "../gl.js";
import { listUpTo } from "../paging.js";
import { parseOpenWindow } from "../dates.js";
import { AxiError } from "../errors.js";
import type { RepoContext } from "../context.js";
import { DESCRIPTION_FLAGS, takeBody, truncateBody } from "../body.js";
import { formatCountLine } from "../format.js";
import { getSuggestions, repoFlag } from "../suggestions.js";
import { refuseSubcommand } from "../refusals.js";
import {
  takeFlag,
  takeBoolFlag,
  takeNumber,
  parseLimit,
  getPositional,
} from "../args.js";
import { parseFields, type FieldSpec } from "../fields.js";
import { takeMachineFlags, machineOutput } from "../machine.js";
import { linkedRows } from "../refs.js";
import {
  resolveUserId,
  resolveUsername,
  resolveMilestoneId,
} from "../resolve.js";
import {
  field,
  pluck,
  lower,
  mapEnum,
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

/** Map a user-facing state to the GitLab issue state value. */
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

function issuePath(
  ctx: RepoContext | undefined,
  iid: number,
  suffix = "",
): string {
  return `projects/${requireProject(ctx)}/issues/${iid}${suffix}`;
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const listSchema: FieldDef[] = [
  field("iid"),
  field("title"),
  lower("state"),
  pluck("author", "username", "author"),
  joinArray("labels", "name", "labels"),
];

const LIST_EXTRA_FIELDS: Record<string, FieldSpec> = {
  created: {
    jsonKey: "created_at",
    def: relativeTime("created_at", "created"),
  },
  updated: {
    jsonKey: "updated_at",
    def: relativeTime("updated_at", "updated"),
  },
  milestone: {
    jsonKey: "milestone",
    def: pluck("milestone", "title", "milestone"),
  },
  url: { jsonKey: "web_url", def: field("web_url", "url") },
  assignees: {
    jsonKey: "assignees",
    def: joinArray("assignees", "username", "assignees"),
  },
};

// The `/links` endpoint returns full issue objects tagged with `link_type`.
// Surface the relationship in human-readable form alongside the minimal
// identifying fields (iid/title/state).
const linksSchema: FieldDef[] = [
  mapEnum(
    "link_type",
    {
      relates_to: "relates to",
      blocks: "blocks",
      is_blocked_by: "is blocked by",
    },
    "relates to",
    "relation",
  ),
  field("iid"),
  field("title"),
  lower("state"),
];

function viewSchema(full: boolean, includeComments: boolean): FieldDef[] {
  const base: FieldDef[] = [
    field("iid"),
    field("title"),
    lower("state"),
    pluck("author", "username", "author"),
    joinArray("labels", "name", "labels"),
    pluck("milestone", "title", "milestone"),
  ];
  base.push(
    full
      ? custom("body", (i) =>
          typeof i.description === "string" ? i.description : "",
        )
      : custom("body", (i) => truncateBody(i.description, 500)),
  );
  // The count hint is only useful when the caller is NOT already expanding the
  // full comments via --comments (which appends its own `comments` field).
  if (!includeComments) {
    base.push(
      custom(
        "comments",
        (i) => `${i.user_notes_count ?? 0} — use --comments to read them`,
      ),
    );
  }
  return base;
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

export const ISSUE_HELP = `usage: glab-axi issue <subcommand> [flags]
subcommands[9]:
  list, view <iid>, links <iid>, link <iid> <target>, create, edit <iid>, close <iid>, reopen <iid>, comment <iid>
flags{list}:
  --search <text> (title and description), --state <open|closed|all>, --label, --author <user|@me>, --assignee <user|@me>, --milestone <name>, --since <date>, --until <date>, --tz <+HH:MM>, --limit <n> (default 30), --fields <a,b,c>
flags{view}:
  --comments! (include discussion notes), --full! (full body, plus the merge requests that mention or close it), --json!/--raw! (raw JSON), --jq <expr> (jq filter over raw JSON)
flags{links}:
  --limit <n> (default 30) - lists related/blocking/blocked-by issues with their relation, iid, title, state
flags{link}:
  --type <relates_to|blocks|is_blocked_by> (default relates_to); <target> is an iid in this project, or group/project#iid in another
flags{create}:
  --title <text> (required), --body <text> or --body-file <path> (aliases --description, --description-file), --label <a,b>, --assignee <user>, --milestone <name>, --confidential!
flags{edit,update}:
  --title, --body or --body-file (aliases --description, --description-file), --label, --assignee <user>, --milestone <name>
flags{close}:
  (none)
flags{reopen}:
  (none)
flags{comment}:
  --body <text> or --body-file <path> (required)
notes:
  --since/--until filter on updated_at (a bare YYYY-MM-DD spans the whole day in --tz, default the machine offset).
  @me in a user flag names the authenticated user.
  --limit above 100 pages transparently; GitLab caps a single page at 100.
  --group <group[/subgroup]> lists across every project in the group; view/edit/close still need a project.
  link is idempotent: a link that already exists with the same type reports already: true; one with another type is refused rather than changed.
examples:
  glab-axi issue list --state opened --label bug
  glab-axi issue list --state all --search "login timeout"
  glab-axi issue list --group my-org/platform --since 2026-08-01 --limit 200
  glab-axi issue view 42 --comments
  glab-axi issue view 42 --jq .description
  glab-axi issue links 42
  glab-axi issue link 42 17 --type blocks
  glab-axi issue link 42 my-group/other-project#5
  glab-axi issue create --title "Fix X" --body-file ./desc.md
  glab-axi issue close 42
  glab-axi issue edit 42 --assignee alice`;

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

async function issueList(args: string[], ctx?: RepoContext): Promise<string> {
  const fieldsArg = takeFlag(args, "--fields");
  const { extraDefs } = parseFields(fieldsArg, LIST_EXTRA_FIELDS, listSchema);
  const search = takeFlag(args, "--search");
  const state = mapState(takeFlag(args, "--state"));
  const label = takeFlag(args, "--label");
  const author = await resolveUsername(takeFlag(args, "--author"), ctx);
  const assignee = await resolveUsername(takeFlag(args, "--assignee"), ctx);
  const milestone = takeFlag(args, "--milestone");
  const limit = parseLimit(takeFlag(args, "--limit"), 30);
  const window = parseOpenWindow(
    takeFlag(args, "--since"),
    takeFlag(args, "--until"),
    takeFlag(args, "--tz"),
  );

  const params = new URLSearchParams();
  if (state !== "all") params.set("state", state);
  if (search) params.set("search", search);
  if (label) params.set("labels", label);
  if (author) params.set("author_username", author);
  if (assignee) params.set("assignee_username", assignee);
  if (milestone) params.set("milestone", milestone);
  if (window?.since) params.set("updated_after", window.since);
  if (window?.until) params.set("updated_before", window.until);
  params.set("per_page", String(limit));
  params.set("order_by", "updated_at");

  const { data: items, total: totalCount } = await listUpTo<Json>(
    `${scopeBase(ctx)}/issues`,
    params,
    limit,
    { ctx },
  );
  const isEmpty = items.length === 0;
  const countLine = formatCountLine({ count: items.length, limit, totalCount });
  const schema =
    extraDefs.length > 0 ? [...listSchema, ...extraDefs] : listSchema;

  if (isEmpty) {
    return renderOutput([
      "issues: 0 matching issues found",
      renderHelp(
        getSuggestions({
          domain: "issue",
          action: "list",
          isEmpty,
          state,
          repo: ctx,
        }),
      ),
    ]);
  }
  return renderOutput([
    countLine,
    renderList("issues", items, schema),
    renderHelp(
      getSuggestions({ domain: "issue", action: "list", isEmpty, repo: ctx }),
    ),
  ]);
}

async function issueView(args: string[], ctx?: RepoContext): Promise<string> {
  const machine = takeMachineFlags(args);
  const includeComments = takeBoolFlag(args, "--comments");
  const full = takeBoolFlag(args, "--full");
  const iid = takeNumber(args, "issue");
  if (machine.jqExpr !== undefined || machine.raw) {
    return machineOutput(issuePath(ctx, iid), ctx, machine);
  }
  const issue = await glApi<Json>(issuePath(ctx, iid), { ctx });

  const schema = viewSchema(full, includeComments);
  if (full) {
    const mrs = await glApi<Json[]>(
      `${issuePath(ctx, iid, "/related_merge_requests")}?per_page=100`,
      { ctx },
    );
    schema.push(
      custom("related_mrs", () => linkedRows(mrs, issue.project_id, "!")),
    );
  }
  if (includeComments) {
    const notes = await glApi<Json[]>(
      `${issuePath(ctx, iid, "/notes")}?per_page=100&sort=asc`,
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
  return renderOutput([
    renderDetail("issue", issue, schema),
    renderHelp(
      getSuggestions({
        domain: "issue",
        action: "view",
        id: iid,
        state: issue.state,
        repo: ctx,
      }),
    ),
  ]);
}

async function issueLinks(args: string[], ctx?: RepoContext): Promise<string> {
  const limit = parseLimit(takeFlag(args, "--limit"), 30);
  const iid = takeNumber(args, "issue");
  const { data: items, total: totalCount } = await glApiList<Json>(
    `${issuePath(ctx, iid, "/links")}?per_page=${limit}`,
    { ctx },
  );
  const isEmpty = items.length === 0;
  const help = renderHelp(
    getSuggestions({ domain: "issue", action: "links", id: iid, repo: ctx }),
  );
  if (isEmpty) {
    return renderOutput([
      `linked_issues: no linked issues found for issue ${iid}`,
      help,
    ]);
  }
  return renderOutput([
    formatCountLine({ count: items.length, limit, totalCount }),
    renderList("linked_issues", items, linksSchema),
    help,
  ]);
}

const LINK_TYPES = new Set(["relates_to", "blocks", "is_blocked_by"]);

/** `<iid>` or `group/project#<iid>`: the project (if named) and the iid. */
function parseIssueTarget(raw: string | undefined): {
  project?: string;
  iid: number;
} {
  const m = raw?.match(/^(?:(.*)#)?(\d+)$/);
  if (!m) {
    throw new AxiError(
      `Invalid link target: ${raw ?? "(missing)"}`,
      "VALIDATION_ERROR",
      [
        "Pass the target as an iid in this project (`17`) or as `group/project#17`",
      ],
    );
  }
  return { project: m[1] || undefined, iid: Number(m[2]) };
}

async function issueLink(args: string[], ctx?: RepoContext): Promise<string> {
  const type = takeFlag(args, "--type") ?? "relates_to";
  if (!LINK_TYPES.has(type)) {
    throw new AxiError(
      `--type must be one of: ${[...LINK_TYPES].join(", ")}`,
      "VALIDATION_ERROR",
    );
  }
  const iid = takeNumber(args, "issue");
  const target = parseIssueTarget(getPositional(args, 0));
  const targetProject = target.project ?? ctx?.project ?? "";
  const targetRef = `${targetProject}#${target.iid}`;
  const help = renderHelp(
    getSuggestions({ domain: "issue", action: "link", id: iid, repo: ctx }),
  );

  // Idempotent: an existing link to the same issue is either already what was
  // asked for, or a different relation this verb will not silently rewrite.
  // The endpoint is not paginated, so one GET returns every link.
  const links = await glApi<Json[]>(issuePath(ctx, iid, "/links"), { ctx });
  const existing = (links ?? []).find(
    (l) =>
      String(l?.references?.full ?? "").toLowerCase() ===
      targetRef.toLowerCase(),
  );
  if (existing) {
    if (existing.link_type === type) {
      return renderOutput([
        renderDetail(
          "link",
          { iid, target: targetRef, relation: type, already: true },
          [field("iid"), field("target"), field("relation"), field("already")],
        ),
        help,
      ]);
    }
    throw new AxiError(
      `Issue ${iid} is already linked to ${targetRef} as ${existing.link_type}`,
      "CONFLICT",
      [
        `Remove the existing link with \`glab-axi api DELETE "projects/{project}/issues/${iid}/links/${existing.issue_link_id}"${repoFlag({ domain: "issue", action: "link", repo: ctx })}\`, then link again`,
      ],
    );
  }

  const link = await glApi<Json>(issuePath(ctx, iid, "/links"), {
    method: "POST",
    rawFields: [
      `target_project_id=${targetProject}`,
      `target_issue_iid=${target.iid}`,
      `link_type=${type}`,
    ],
    ctx,
  });
  return renderOutput([
    renderDetail(
      "linked",
      {
        iid: link?.source_issue?.iid ?? iid,
        target: link?.target_issue?.references?.full ?? targetRef,
        relation: link?.link_type ?? null,
      },
      [field("iid"), field("target"), field("relation")],
    ),
    help,
  ]);
}

async function issueCreate(args: string[], ctx?: RepoContext): Promise<string> {
  requireProject(ctx);
  const title = takeFlag(args, "--title");
  if (!title)
    throw new AxiError("--title is required", "VALIDATION_ERROR", [
      'glab-axi issue create --title "..." [--body-file <path>]',
    ]);
  const body = takeBody(args, DESCRIPTION_FLAGS);
  const label = takeFlag(args, "--label");
  const assignee = takeFlag(args, "--assignee");
  const milestone = takeFlag(args, "--milestone");
  const confidential = takeBoolFlag(args, "--confidential");

  const rawFields = [`title=${title}`];
  if (body !== undefined) rawFields.push(`description=${body}`);
  if (label) rawFields.push(`labels=${label}`);
  const fields: string[] = [];
  if (assignee)
    fields.push(`assignee_ids=${await resolveUserId(assignee, ctx)}`);
  if (milestone)
    fields.push(`milestone_id=${await resolveMilestoneId(milestone, ctx)}`);
  if (confidential) fields.push("confidential=true");

  const issue = await glApi<Json>(`projects/${requireProject(ctx)}/issues`, {
    method: "POST",
    rawFields,
    fields,
    ctx,
  });
  return renderOutput([
    renderDetail(
      "created",
      { iid: issue.iid, title: issue.title, url: issue.web_url },
      [field("iid"), field("title"), field("url")],
    ),
    renderHelp(
      getSuggestions({
        domain: "issue",
        action: "create",
        id: issue.iid,
        repo: ctx,
      }),
    ),
  ]);
}

async function issueEdit(args: string[], ctx?: RepoContext): Promise<string> {
  const title = takeFlag(args, "--title");
  const body = takeBody(args, DESCRIPTION_FLAGS);
  const label = takeFlag(args, "--label");
  const milestone = takeFlag(args, "--milestone");
  const assignee = takeFlag(args, "--assignee");
  const iid = takeNumber(args, "issue");

  const rawFields: string[] = [];
  const fields: string[] = [];
  if (title) rawFields.push(`title=${title}`);
  if (body !== undefined) rawFields.push(`description=${body}`);
  if (label) rawFields.push(`labels=${label}`);
  if (milestone)
    fields.push(`milestone_id=${await resolveMilestoneId(milestone, ctx)}`);
  if (assignee)
    fields.push(`assignee_ids=${await resolveUserId(assignee, ctx)}`);

  if (rawFields.length === 0 && fields.length === 0) {
    throw new AxiError("No update flags provided", "VALIDATION_ERROR", [
      "Pass at least one of --title, --body, --label, --assignee, --milestone",
    ]);
  }

  const result = await glApi<Json>(issuePath(ctx, iid), {
    method: "PUT",
    rawFields,
    fields,
    ctx,
  });
  return renderOutput([
    renderDetail(
      "updated",
      { iid: result.iid, title: result.title, state: result.state },
      [field("iid"), field("title"), lower("state")],
    ),
    renderHelp(
      getSuggestions({ domain: "issue", action: "edit", id: iid, repo: ctx }),
    ),
  ]);
}

async function issueClose(args: string[], ctx?: RepoContext): Promise<string> {
  const iid = takeNumber(args, "issue");
  const issue = await glApi<Json>(issuePath(ctx, iid), { ctx });
  if ((issue.state ?? "") === "closed") {
    return renderOutput([
      renderDetail("issue", { iid, state: "closed", already: true }, [
        field("iid"),
        field("state"),
        field("already"),
      ]),
      renderHelp(
        getSuggestions({
          domain: "issue",
          action: "close",
          id: iid,
          repo: ctx,
        }),
      ),
    ]);
  }
  const result = await glApi<Json>(issuePath(ctx, iid), {
    method: "PUT",
    fields: ["state_event=close"],
    ctx,
  });
  return renderOutput([
    renderDetail(
      "closed",
      { iid: result.iid ?? iid, state: result.state ?? "closed" },
      [field("iid"), lower("state")],
    ),
    renderHelp(
      getSuggestions({ domain: "issue", action: "close", id: iid, repo: ctx }),
    ),
  ]);
}

async function issueReopen(args: string[], ctx?: RepoContext): Promise<string> {
  const iid = takeNumber(args, "issue");
  const issue = await glApi<Json>(issuePath(ctx, iid), { ctx });
  if ((issue.state ?? "") === "opened") {
    return renderOutput([
      renderDetail("issue", { iid, state: "opened", already: true }, [
        field("iid"),
        field("state"),
        field("already"),
      ]),
      renderHelp(
        getSuggestions({
          domain: "issue",
          action: "reopen",
          id: iid,
          repo: ctx,
        }),
      ),
    ]);
  }
  const result = await glApi<Json>(issuePath(ctx, iid), {
    method: "PUT",
    fields: ["state_event=reopen"],
    ctx,
  });
  return renderOutput([
    renderDetail(
      "reopened",
      { iid: result.iid ?? iid, state: result.state ?? "opened" },
      [field("iid"), lower("state")],
    ),
    renderHelp(
      getSuggestions({ domain: "issue", action: "reopen", id: iid, repo: ctx }),
    ),
  ]);
}

async function issueComment(
  args: string[],
  ctx?: RepoContext,
): Promise<string> {
  const body = takeBody(args, { required: true });
  const iid = takeNumber(args, "issue");
  await glApi<Json>(issuePath(ctx, iid, "/notes"), {
    method: "POST",
    rawFields: [`body=${body}`],
    ctx,
  });
  return renderOutput([
    renderDetail("commented", { iid, status: "ok" }, [
      field("iid"),
      field("status"),
    ]),
    renderHelp(
      getSuggestions({
        domain: "issue",
        action: "comment",
        id: iid,
        repo: ctx,
      }),
    ),
  ]);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export async function issueCommand(
  args: string[],
  ctx?: RepoContext,
): Promise<string> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "list":
      return issueList(rest, ctx);
    case "view":
      return issueView(rest, ctx);
    case "links":
      return issueLinks(rest, ctx);
    case "link":
      return issueLink(rest, ctx);
    case "create":
      return issueCreate(rest, ctx);
    case "edit":
    case "update":
      return issueEdit(rest, ctx);
    case "close":
      return issueClose(rest, ctx);
    case "reopen":
      return issueReopen(rest, ctx);
    case "comment":
      return issueComment(rest, ctx);
    case "--help":
    case "-h":
    case "help":
    case undefined:
      return ISSUE_HELP;
    default:
      return refuseSubcommand("issue", sub, ISSUE_HELP);
  }
}
