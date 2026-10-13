import { requireProject, type Json } from "../gl.js";
import type { RepoContext } from "../context.js";
import { formatCountLine } from "../format.js";
import { listUpTo } from "../paging.js";
import { repoFlag } from "../suggestions.js";
import { refuseSubcommand } from "../refusals.js";
import { takeFlag, parseLimit } from "../args.js";
import {
  field,
  lower,
  relativeTime,
  renderList,
  renderHelp,
  renderOutput,
  type FieldDef,
} from "../toon.js";

// ---------------------------------------------------------------------------
// package: read-only listing of the project's package registry, newest first.
// A pipeline that publishes a generic package is how a build gets handed to a
// deploy, so "is the package for this commit there yet" is the question.
// ---------------------------------------------------------------------------

export const PACKAGE_HELP = `usage: glab-axi package <subcommand> [flags]
subcommands[1]:
  list
flags{list}:
  --name <text> (GitLab matches it anywhere in the name), --version <v> (exact), --type <generic|npm|maven|pypi|conan|nuget|composer|helm|golang|terraform_module|...>, --limit <n> (default 30)
notes:
  list is project-scoped and newest first (by created_at). --name is GitLab's fuzzy filter, so it can match a longer name that contains it; check the name column.
examples:
  glab-axi package list --type generic --name app-bundle --limit 5
  glab-axi package list --name app-bundle --version 1.4.0`;

const listSchema: FieldDef[] = [
  field("id"),
  field("name"),
  field("version"),
  field("package_type", "type"),
  lower("status"),
  relativeTime("created_at", "created"),
];

async function packageList(args: string[], ctx?: RepoContext): Promise<string> {
  const name = takeFlag(args, "--name");
  const version = takeFlag(args, "--version");
  const type = takeFlag(args, "--type");
  const limit = parseLimit(takeFlag(args, "--limit"), 30);

  const params = new URLSearchParams();
  params.set("order_by", "created_at");
  params.set("sort", "desc");
  if (name) params.set("package_name", name);
  if (version) params.set("package_version", version);
  if (type) params.set("package_type", type);

  const { data: items, total: totalCount } = await listUpTo<Json>(
    `projects/${requireProject(ctx)}/packages`,
    params,
    limit,
    { ctx },
  );
  const r = repoFlag({ domain: "package", action: "list", repo: ctx });
  if (items.length === 0) {
    return renderOutput([
      "packages: 0 matching packages found",
      renderHelp([
        `Run \`glab-axi package list${r}\` without filters to see what the registry holds`,
      ]),
    ]);
  }
  return renderOutput([
    formatCountLine({ count: items.length, limit, totalCount }),
    renderList("packages", items, listSchema),
    renderHelp([
      `Run \`glab-axi api "projects/{project}/packages/<id>/package_files"${r}\` to list a package's files`,
    ]),
  ]);
}

export async function packageCommand(
  args: string[],
  ctx?: RepoContext,
): Promise<string> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "list":
      return packageList(rest, ctx);
    case "--help":
    case "-h":
    case "help":
    case undefined:
      return PACKAGE_HELP;
    default:
      return refuseSubcommand("package", sub, PACKAGE_HELP);
  }
}
