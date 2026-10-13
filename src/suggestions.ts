import type { RepoContext } from "./context.js";

export interface SuggestionCtx {
  domain: string;
  action: string;
  id?: string | number;
  state?: string;
  isEmpty?: boolean;
  repo?: RepoContext;
  branch?: string;
  /** Path a large payload was spilled to, when one was written. */
  logFile?: string;
  /** Chars rendered, and the total available, for a truncated payload. */
  shown?: number;
  total?: number;
  /**
   * View flags the command already ran with. A hint must never suggest the
   * exact run that produced it, so a line that only adds one is dropped.
   */
  ran?: { full?: boolean; issues?: boolean; comments?: boolean };
}

/**
 * Reconstruct the explicit target selector for carry-forward in suggestions.
 *
 * Append this at the END of a suggested command, never straight after the
 * binary name: target flags must follow the command word, and the pre-command form
 * (`glab-axi -R host/group/project issue list`) is rejected by our own parser.
 * A suggestion that errors is worse than no suggestion at all.
 */
export function repoFlag(c: SuggestionCtx): string {
  const r = c.repo;
  if (r?.group) {
    const host = r.hostSource === "flag" && r.host ? ` --host ${r.host}` : "";
    return ` --group ${r.group}${host}`;
  }
  if (r && r.source === "flag") {
    // A host-only context (--host, no project) carries its host forward as
    // --host, never as a `-R host/undefined` that our own parser would reject.
    if (!r.project) return r.host ? ` --host ${r.host}` : "";
    const target = r.host ? `${r.host}/${r.project}` : r.project;
    return ` -R ${target}`;
  }
  if (r?.hostSource === "flag" && r.host) return ` --host ${r.host}`;
  return "";
}

/** `line` when `cond` holds, else nothing: spread into an entry's lines. */
function when(cond: boolean, line: string): string[] {
  return cond ? [line] : [];
}

interface Entry {
  match: (c: SuggestionCtx) => boolean;
  lines: (c: SuggestionCtx) => string[];
}

const table: Entry[] = [
  // ---- home ----
  {
    match: (c) => c.domain === "home",
    lines: () => [
      "Run `glab-axi <command> <subcommand>` — commands: issue, mr, epic, ci, project, repo, label, variable, secret, release, package, snippet, upload, runner, search, activity, api, auth",
    ],
  },

  // ---- activity ----
  {
    match: (c) => c.domain === "activity" && c.isEmpty === true,
    lines: (c) => [
      `Run \`glab-axi activity --since <earlier date>${repoFlag(c)}\` to widen the window`,
      `Run \`glab-axi mr list --state all${repoFlag(c)}\` to see recent merge requests regardless of date`,
    ],
  },
  {
    match: (c) => c.domain === "activity",
    lines: (c) => [
      `Run \`glab-axi mr view <iid>${repoFlag(c)}\` or \`glab-axi issue view <iid>${repoFlag(c)}\` to read one item`,
      "Narrow with --sections merged_mrs,releases; add --fields author,url for people and links",
    ],
  },

  // ---- epic ----
  {
    match: (c) => c.domain === "epic" && c.action === "list" && !c.isEmpty,
    lines: (c) => [
      `Run \`glab-axi epic view <iid> --issues${repoFlag(c)}\` to see an epic and the issues under it`,
      `Run \`glab-axi issue list${repoFlag(c)} --since <date>\` for the group's recent issues`,
    ],
  },
  {
    match: (c) =>
      c.domain === "epic" && c.action === "list" && c.isEmpty === true,
    lines: (c) => [
      ...when(
        c.state !== "all",
        `Run \`glab-axi epic list --state all${repoFlag(c)}\` to search epics in every state`,
      ),
      `Run \`glab-axi issue list${repoFlag(c)}\` to see the group's issues instead`,
    ],
  },
  {
    match: (c) => c.domain === "epic" && c.action === "view",
    lines: (c) => [
      ...when(
        !c.ran?.issues,
        `Run \`glab-axi epic view ${c.id} --issues${repoFlag(c)}\` to list the issues under it`,
      ),
      ...when(
        !c.ran?.comments,
        `Run \`glab-axi epic view ${c.id} --comments${repoFlag(c)}\` to read the discussion`,
      ),
    ],
  },

  // ---- issue ----
  {
    match: (c) => c.domain === "issue" && c.action === "list" && !c.isEmpty,
    lines: (c) => [
      `Run \`glab-axi issue view <iid>${repoFlag(c)}\` to view details`,
      `Run \`glab-axi issue create --title "..." --body-file <path>${repoFlag(c)}\` to create`,
    ],
  },
  {
    match: (c) =>
      c.domain === "issue" && c.action === "list" && c.isEmpty === true,
    lines: (c) => [
      `Run \`glab-axi issue create --title "..." --body-file <path>${repoFlag(c)}\` to create an issue`,
      // Not when closed issues were already in the empty result.
      ...when(
        c.state !== "closed" && c.state !== "all",
        `Run \`glab-axi issue list --state closed${repoFlag(c)}\` to see closed issues`,
      ),
    ],
  },
  {
    match: (c) =>
      c.domain === "issue" && c.action === "view" && c.state === "opened",
    lines: (c) => [
      `Run \`glab-axi issue comment ${c.id} --body-file <path>${repoFlag(c)}\` to comment`,
      `Run \`glab-axi issue close ${c.id}${repoFlag(c)}\` to close`,
      `Run \`glab-axi issue edit ${c.id} --assignee <user>${repoFlag(c)}\` to assign`,
    ],
  },
  {
    match: (c) =>
      c.domain === "issue" && c.action === "view" && c.state === "closed",
    lines: (c) => [
      `Run \`glab-axi issue reopen ${c.id}${repoFlag(c)}\` to reopen`,
      `Run \`glab-axi issue comment ${c.id} --body-file <path>${repoFlag(c)}\` to comment`,
    ],
  },
  {
    match: (c) => c.domain === "issue" && c.action === "links",
    lines: (c) => [
      `Run \`glab-axi issue view <iid>${repoFlag(c)}\` to view a linked issue`,
      `Run \`glab-axi issue view ${c.id}${repoFlag(c)}\` to see the source issue`,
    ],
  },
  {
    match: (c) => c.domain === "issue" && c.action === "link",
    lines: (c) => [
      `Run \`glab-axi issue links ${c.id}${repoFlag(c)}\` to see all of its links`,
    ],
  },
  {
    match: (c) => c.domain === "issue" && c.action === "create",
    lines: (c) => [
      `Run \`glab-axi issue view ${c.id}${repoFlag(c)}\` to see the full issue`,
      `Run \`glab-axi issue edit ${c.id} --label <label>${repoFlag(c)}\` to label`,
    ],
  },
  {
    match: (c) => c.domain === "issue" && c.action === "close",
    lines: (c) => [
      `Run \`glab-axi issue reopen ${c.id}${repoFlag(c)}\` to reopen`,
    ],
  },
  {
    match: (c) => c.domain === "issue" && c.action === "reopen",
    lines: (c) => [
      `Run \`glab-axi issue close ${c.id}${repoFlag(c)}\` to close`,
    ],
  },
  {
    match: (c) =>
      c.domain === "issue" && (c.action === "edit" || c.action === "comment"),
    lines: (c) => [
      `Run \`glab-axi issue view ${c.id}${repoFlag(c)}\` to see the issue`,
    ],
  },

  // ---- mr ----
  {
    match: (c) => c.domain === "mr" && c.action === "list" && !c.isEmpty,
    lines: (c) => [
      `Run \`glab-axi mr view <iid>${repoFlag(c)}\` to view details`,
      `Run \`glab-axi mr create --title "..." --source-branch <b>${repoFlag(c)}\` to create`,
    ],
  },
  {
    match: (c) =>
      c.domain === "mr" && c.action === "list" && c.isEmpty === true,
    lines: (c) => [
      `Run \`glab-axi mr create --title "..." --source-branch <b>${repoFlag(c)}\` to create a merge request`,
      // Not when merged MRs were already in the empty result.
      ...when(
        c.state !== "merged" && c.state !== "all",
        `Run \`glab-axi mr list --state merged${repoFlag(c)}\` to see merged MRs`,
      ),
    ],
  },
  {
    match: (c) =>
      c.domain === "mr" && c.action === "view" && c.state === "opened",
    lines: (c) => [
      ...when(
        !c.ran?.full,
        `Run \`glab-axi mr view ${c.id} --full${repoFlag(c)}\` for merge status and pipeline`,
      ),
      `Run \`glab-axi mr approve ${c.id}${repoFlag(c)}\` to approve`,
      `Run \`glab-axi mr merge ${c.id}${repoFlag(c)}\` to merge`,
    ],
  },
  {
    match: (c) =>
      c.domain === "mr" && c.action === "view" && c.state === "merged",
    lines: (c) =>
      when(
        !c.ran?.full,
        `Run \`glab-axi mr view ${c.id} --full${repoFlag(c)}\` to see merge details`,
      ),
  },
  {
    match: (c) =>
      c.domain === "mr" && c.action === "view" && c.state === "closed",
    lines: (c) => [
      `Run \`glab-axi mr update ${c.id} --reopen${repoFlag(c)}\` to reopen`,
    ],
  },
  {
    match: (c) => c.domain === "mr" && c.action === "create",
    lines: (c) => [
      `Run \`glab-axi mr view ${c.id} --full${repoFlag(c)}\` to see the merge request`,
      `Run \`glab-axi ci status --mr ${c.id}${repoFlag(c)}\` to check its pipeline`,
    ],
  },
  {
    match: (c) => c.domain === "mr" && c.action === "merge",
    lines: (c) => [
      `Run \`glab-axi mr view ${c.id} --full${repoFlag(c)}\` to confirm merged state`,
    ],
  },
  {
    match: (c) => c.domain === "mr" && c.action === "checks",
    lines: (c) => [
      `Run \`glab-axi ci status --mr ${c.id}${repoFlag(c)}\` for the full pipeline and jobs`,
      `Run \`glab-axi mr view ${c.id} --full${repoFlag(c)}\` for merge status and head SHA`,
    ],
  },
  {
    match: (c) => c.domain === "mr" && c.action === "diff",
    lines: (c) => [
      `Run \`glab-axi mr view ${c.id} --reviews${repoFlag(c)}\` to see approvals and thread resolution`,
      `Run \`glab-axi mr approve ${c.id}${repoFlag(c)}\` to approve`,
    ],
  },
  {
    match: (c) => c.domain === "mr" && c.action === "comment" && !!c.state,
    lines: (c) => [
      `Run \`glab-axi mr resolve ${c.id} ${c.state}${repoFlag(c)}\` once the point is addressed`,
      `Run \`glab-axi mr threads ${c.id} --unresolved${repoFlag(c)}\` to see what is still open`,
    ],
  },
  {
    match: (c) =>
      c.domain === "mr" && c.action === "threads" && c.isEmpty === true,
    lines: (c) => [
      `Run \`glab-axi mr comment ${c.id} --file <path> --line <n> --body "..."${repoFlag(c)}\` to start an inline thread`,
      `Run \`glab-axi mr approve ${c.id}${repoFlag(c)}\` if the review is done`,
    ],
  },
  {
    match: (c) =>
      c.domain === "mr" && c.action === "threads" && c.state === "unresolved",
    lines: (c) => [
      `Run \`glab-axi mr resolve ${c.id} <thread-id>${repoFlag(c)}\` to resolve a thread`,
      ...when(
        !c.ran?.full,
        `Run \`glab-axi mr threads ${c.id} --full${repoFlag(c)}\` to read every note`,
      ),
    ],
  },
  {
    match: (c) => c.domain === "mr" && c.action === "threads",
    lines: (c) => [
      `Run \`glab-axi mr approve ${c.id}${repoFlag(c)}\` if the review is done`,
      `Run \`glab-axi mr view ${c.id} --reviews${repoFlag(c)}\` for approvals and merge readiness`,
    ],
  },
  {
    match: (c) =>
      c.domain === "mr" && (c.action === "resolve" || c.action === "unresolve"),
    lines: (c) => [
      `Run \`glab-axi mr threads ${c.id} --unresolved${repoFlag(c)}\` to see what is still open`,
    ],
  },
  {
    match: (c) =>
      c.domain === "mr" &&
      (c.action === "update" ||
        c.action === "approve" ||
        c.action === "unapprove" ||
        c.action === "comment"),
    lines: (c) => [
      `Run \`glab-axi mr view ${c.id} --full${repoFlag(c)}\` to see updated state`,
    ],
  },

  // ---- ci ----
  {
    match: (c) => c.domain === "ci" && c.action === "list" && !c.isEmpty,
    lines: (c) => [
      `Run \`glab-axi ci view <id>${repoFlag(c)}\` to see pipeline jobs`,
      `Run \`glab-axi ci status --branch <b>${repoFlag(c)}\` for the latest pipeline on a branch`,
    ],
  },
  {
    match: (c) =>
      c.domain === "ci" && c.action === "list" && c.isEmpty === true,
    lines: (c) => [
      `Run \`glab-axi ci status --branch <b>${repoFlag(c)}\` to check a branch pipeline`,
    ],
  },
  {
    match: (c) =>
      c.domain === "ci" && (c.action === "view" || c.action === "status"),
    lines: (c) => {
      const pid = c.id ?? "<pipeline-id>";
      return [
        `Run \`glab-axi ci jobs ${pid}${repoFlag(c)}\` to list jobs`,
        `Run \`glab-axi ci log <job-id>${repoFlag(c)}\` to see a job's log`,
        `Run \`glab-axi ci retry ${pid}${repoFlag(c)}\` to retry failed jobs`,
      ];
    },
  },
  {
    match: (c) => c.domain === "ci" && c.action === "watch",
    lines: (c) => {
      const pid = c.id ?? "<pipeline-id>";
      return [
        `Run \`glab-axi ci view ${pid}${repoFlag(c)}\` to inspect the finished jobs`,
        `Run \`glab-axi ci log <job-id>${repoFlag(c)}\` to see a failed job's log`,
      ];
    },
  },
  {
    match: (c) => c.domain === "ci" && c.action === "jobs",
    lines: (c) => [
      `Run \`glab-axi ci log <job-id>${repoFlag(c)}\` to see a job's log`,
      `Run \`glab-axi ci play <job-id>${repoFlag(c)}\` to start a manual job`,
    ],
  },
  {
    match: (c) =>
      c.domain === "ci" && (c.action === "job" || c.action === "play"),
    lines: (c) => {
      if (c.state === "manual" || c.state === "scheduled") {
        return [`Run \`glab-axi ci play ${c.id}${repoFlag(c)}\` to start it`];
      }
      if (c.state === "failed" || c.state === "canceled") {
        return [
          `Run \`glab-axi ci log ${c.id}${repoFlag(c)}\` to see why`,
          `Run \`glab-axi api POST "projects/{project}/jobs/${c.id}/retry"${repoFlag(c)}\` to run it again`,
        ];
      }
      if (c.state === "success") {
        return [
          `Run \`glab-axi ci log ${c.id}${repoFlag(c)}\` to read its output`,
        ];
      }
      return [
        `Run \`glab-axi ci watch --job ${c.id}${repoFlag(c)}\` to block until it finishes`,
      ];
    },
  },
  {
    match: (c) => c.domain === "ci" && c.action === "log",
    lines: (c) => {
      const lines: string[] = [];
      // Grepping the spill file is the cheap escape, so lead with it: `--full`
      // pays for the whole trace in context to answer the same question.
      if (c.logFile) {
        lines.push(
          `Output shows the last ${c.shown} of ${c.total} chars; full log saved to ${c.logFile} - grep it for earlier context`,
        );
      }
      lines.push(
        `Run \`glab-axi ci log ${c.id} --full${repoFlag(c)}\` for the complete trace`,
      );
      return lines;
    },
  },
  {
    match: (c) => c.domain === "ci" && c.action === "retry",
    lines: (c) => [
      `Run \`glab-axi ci view ${c.id}${repoFlag(c)}\` to monitor the retried pipeline`,
    ],
  },
  {
    match: (c) => c.domain === "ci" && c.action === "run",
    lines: (c) => [
      `Run \`glab-axi ci watch ${c.id}${repoFlag(c)}\` to block until the pipeline finishes`,
      `Run \`glab-axi ci jobs ${c.id}${repoFlag(c)}\` to see its jobs`,
    ],
  },
  {
    match: (c) => c.domain === "ci" && c.action === "cancel",
    lines: (c) => [
      `Run \`glab-axi ci retry ${c.id}${repoFlag(c)}\` to start it again`,
    ],
  },

  // ---- project ----
  {
    match: (c) => c.domain === "project" && c.action === "view",
    lines: (c) => [
      `Run \`glab-axi issue list${repoFlag(c)}\` to see issues`,
      `Run \`glab-axi mr list${repoFlag(c)}\` to see merge requests`,
    ],
  },
  {
    match: (c) => c.domain === "project" && c.action === "list",
    lines: () => [
      `Run \`glab-axi project view -R [host/]group/project\` to view a project`,
    ],
  },
  {
    match: (c) => c.domain === "project" && c.action === "create",
    lines: (c) => [
      `Run \`glab-axi project view -R ${c.id}\` to view the new project`,
      `Run \`glab-axi repo create-file README.md -R ${c.id} --content "..."\` to seed its repository`,
    ],
  },
  {
    match: (c) => c.domain === "project" && c.action === "delete",
    // No -R carry-forward: it would name the project that no longer exists.
    lines: () => ["Run `glab-axi project list` to see your remaining projects"],
  },

  // ---- repo ----
  {
    match: (c) =>
      c.domain === "repo" && c.action === "commits" && c.isEmpty === true,
    lines: (c) => [
      `Run \`glab-axi repo commits --since <earlier date>${repoFlag(c)}\` to widen the window`,
      `Run \`glab-axi repo commits --ref <branch>${repoFlag(c)}\` to read another branch`,
    ],
  },
  {
    match: (c) => c.domain === "repo" && c.action === "commits",
    lines: (c) => [
      `Run \`glab-axi repo compare --from <older sha> --to <newer sha>${repoFlag(c)}\` to see what a range changed`,
      `Run \`glab-axi repo file <path>${c.branch ? ` --ref ${c.branch}` : ""}${repoFlag(c)}\` to read a file at this ref`,
    ],
  },
  {
    match: (c) => c.domain === "repo" && c.action === "file",
    lines: (c) => {
      const lines: string[] = [];
      if (c.logFile) {
        lines.push(
          `Output shows the first ${c.shown} of ${c.total} chars; full file saved to ${c.logFile} - grep it for the rest`,
        );
        lines.push(
          `Run \`glab-axi repo file ${c.id} --ref ${c.branch} --full${repoFlag(c)}\` for the whole file inline`,
        );
      }
      lines.push(
        `Run \`glab-axi repo commits --path ${c.id} --ref ${c.branch}${repoFlag(c)}\` for this file's history`,
      );
      return lines;
    },
  },
  {
    match: (c) => c.domain === "repo" && c.action === "compare",
    lines: (c) => [
      `Run \`glab-axi repo commits --ref <to>${repoFlag(c)}\` to see the commits behind the change`,
    ],
  },
  {
    match: (c) => c.domain === "repo" && c.action === "create-file",
    lines: (c) => [
      `Run \`glab-axi repo create-branch <name> --ref ${c.branch}${repoFlag(c)}\` to branch from this commit`,
      `Run \`glab-axi ci list --ref ${c.branch}${repoFlag(c)}\` to see the pipeline it triggered`,
    ],
  },
  {
    match: (c) => c.domain === "repo" && c.action === "create-branch",
    lines: (c) => [
      `Run \`glab-axi repo create-file <path> --branch ${c.id} --content "..."${repoFlag(c)}\` to add a file to it`,
      `Run \`glab-axi mr create --source-branch ${c.id} --title "..."${repoFlag(c)}\` to open a merge request`,
    ],
  },

  // ---- label ----
  {
    match: (c) => c.domain === "label" && c.action === "list",
    lines: (c) => [
      `Run \`glab-axi label create --name "..." --color "#ed9121"${repoFlag(c)}\` to create a label`,
    ],
  },
  {
    match: (c) =>
      c.domain === "label" &&
      (c.action === "create" || c.action === "edit" || c.action === "delete"),
    lines: (c) => [
      `Run \`glab-axi label list${repoFlag(c)}\` to see all labels`,
    ],
  },

  // ---- variable ----
  {
    match: (c) => c.domain === "variable" && c.action === "list" && !c.isEmpty,
    lines: (c) => [
      `Run \`glab-axi variable get <name>${repoFlag(c)}\` to see a variable's value`,
      `Run \`glab-axi variable set <name> --value "..."${repoFlag(c)}\` to set one`,
    ],
  },
  {
    match: (c) =>
      c.domain === "variable" && c.action === "list" && c.isEmpty === true,
    lines: (c) => [
      `Run \`glab-axi variable set <name> --value "..."${repoFlag(c)}\` to create a variable`,
      `Run \`glab-axi secret list${repoFlag(c)}\` to see masked CI/CD variables`,
    ],
  },
  {
    match: (c) =>
      c.domain === "variable" && c.action === "get" && c.state === "masked",
    lines: (c) => [
      `Run \`glab-axi secret list${repoFlag(c)}\` to see masked variables (values are not shown)`,
      `Run \`glab-axi variable delete ${c.id}${repoFlag(c)}\` to delete it`,
    ],
  },
  {
    match: (c) => c.domain === "variable" && c.action === "get",
    lines: (c) => [
      `Run \`glab-axi variable set ${c.id} --value "..."${repoFlag(c)}\` to update it`,
      `Run \`glab-axi variable delete ${c.id}${repoFlag(c)}\` to delete it`,
    ],
  },
  {
    match: (c) => c.domain === "variable" && c.action === "set",
    lines: (c) => [
      `Run \`glab-axi variable get ${c.id}${repoFlag(c)}\` to confirm the value`,
      `Run \`glab-axi variable list${repoFlag(c)}\` to see all variables`,
    ],
  },
  {
    match: (c) => c.domain === "variable" && c.action === "delete",
    lines: (c) => [
      `Run \`glab-axi variable list${repoFlag(c)}\` to see remaining variables`,
    ],
  },

  // ---- secret ----
  {
    match: (c) => c.domain === "secret" && c.action === "list" && !c.isEmpty,
    lines: (c) => [
      `Run \`printf %s "<value>" | glab-axi secret set <name>${repoFlag(c)}\` to set a masked secret`,
    ],
  },
  {
    match: (c) =>
      c.domain === "secret" && c.action === "list" && c.isEmpty === true,
    lines: (c) => [
      `Run \`printf %s "<value>" | glab-axi secret set <name>${repoFlag(c)}\` to create a masked secret`,
      `Run \`glab-axi variable list${repoFlag(c)}\` to see plain CI/CD variables`,
    ],
  },
  {
    match: (c) => c.domain === "secret" && c.action === "set",
    lines: (c) => [
      `Run \`glab-axi secret list${repoFlag(c)}\` to see all secrets`,
    ],
  },
  {
    match: (c) => c.domain === "secret" && c.action === "delete",
    lines: (c) => [
      `Run \`glab-axi secret list${repoFlag(c)}\` to see remaining secrets`,
    ],
  },

  // ---- release ----
  {
    match: (c) => c.domain === "release" && c.action === "list" && !c.isEmpty,
    lines: (c) => [
      `Run \`glab-axi release view <tag>${repoFlag(c)}\` to view details`,
      `Run \`glab-axi release create <tag> --body-file <path>${repoFlag(c)}\` to create a release`,
    ],
  },
  {
    match: (c) =>
      c.domain === "release" && c.action === "list" && c.isEmpty === true,
    lines: (c) => [
      `Run \`glab-axi release create <tag> --body-file <path>${repoFlag(c)}\` to create a release`,
    ],
  },
  {
    match: (c) => c.domain === "release" && c.action === "view",
    lines: (c) => [
      `Run \`glab-axi release delete ${c.id}${repoFlag(c)}\` to delete this release`,
    ],
  },
  {
    match: (c) =>
      c.domain === "release" && (c.action === "create" || c.action === "edit"),
    lines: (c) => [
      `Run \`glab-axi release view ${c.id}${repoFlag(c)}\` to view the release`,
    ],
  },
  {
    match: (c) => c.domain === "release" && c.action === "delete",
    lines: (c) => [
      `Run \`glab-axi release list${repoFlag(c)}\` to see remaining releases`,
    ],
  },

  // ---- search / api ----
  { match: (c) => c.domain === "search", lines: () => [] },
  { match: (c) => c.domain === "api", lines: () => [] },
];

export function getSuggestions(ctx: SuggestionCtx): string[] {
  for (const entry of table) {
    if (entry.match(ctx)) {
      return entry.lines(ctx);
    }
  }
  return [];
}
