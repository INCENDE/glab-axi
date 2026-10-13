import type { Json } from "./gl.js";
import {
  field,
  renderList,
  renderDetail,
  renderHelp,
  renderOutput,
} from "./toon.js";

// ---------------------------------------------------------------------------
// Diff helpers (mr diff, repo compare)
// ---------------------------------------------------------------------------

/** Classify a changed file from its GitLab MR change flags. */
function changeStatus(c: Json): string {
  if (c.new_file) return "added";
  if (c.deleted_file) return "deleted";
  if (c.renamed_file) return "renamed";
  return "modified";
}

/** Display path: `old -> new` for a rename, otherwise the file's path. */
function changePath(c: Json): string {
  if (c.renamed_file && c.old_path && c.old_path !== c.new_path) {
    return `${c.old_path} -> ${c.new_path}`;
  }
  return c.new_path ?? c.old_path ?? "";
}

/** Count +/- lines in a hunk body (the `+++`/`---` guards are defensive). */
function countDiffLines(diff: unknown): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  if (typeof diff === "string") {
    for (const line of diff.split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) additions++;
      else if (line.startsWith("-") && !line.startsWith("---")) deletions++;
    }
  }
  return { additions, deletions };
}

/**
 * Reconstruct a complete per-file unified diff. GitLab's `changes[].diff` is
 * only the hunk body (starts at `@@`), so we prepend the git/`---`/`+++` header
 * lines it omits, mapping new/deleted files to /dev/null.
 */
function fileDiff(c: Json): string {
  const oldp = c.old_path ?? c.new_path ?? "";
  const newp = c.new_path ?? c.old_path ?? "";
  const lines = [`diff --git a/${oldp} b/${newp}`];
  if (c.new_file) lines.push(`new file mode ${c.b_mode ?? "100644"}`);
  if (c.deleted_file) lines.push(`deleted file mode ${c.a_mode ?? "100644"}`);
  if (c.renamed_file) lines.push(`rename from ${oldp}`, `rename to ${newp}`);
  const body = typeof c.diff === "string" ? c.diff : "";
  if (c.renamed_file && body === "") return lines.join("\n");
  lines.push(c.new_file ? "--- /dev/null" : `--- a/${oldp}`);
  lines.push(c.deleted_file ? "+++ /dev/null" : `+++ b/${newp}`);
  return `${lines.join("\n")}\n${body}`;
}

export interface DiffRender {
  /** TOON label of the `--full` envelope, e.g. `merge_request_diff`. */
  label: string;
  /** Identity fields that lead the `--full` envelope (iid, or from/to). */
  head: Record<string, Json>;
  /** GitLab change objects: `changes[]` of an MR, `diffs[]` of a compare. */
  changes: Json[];
  /** Whether the server cut the diff short; `overflowNote` says why. */
  overflow: boolean;
  overflowNote: string;
  full: boolean;
  emptyLine: string;
  /** The runnable command that shows the complete unified diff. */
  fullCommand: string;
  nextSteps: string[];
}

/**
 * The one diff presentation shared by `mr diff` and `repo compare`: a bounded
 * per-file summary (path, status, +/- counts) plus totals by default, the
 * complete reconstructed unified diff under `--full`.
 */
export function renderDiff(opts: DiffRender): string {
  const { changes, overflow, full, nextSteps } = opts;
  if (changes.length === 0) {
    return renderOutput([opts.emptyLine, renderHelp(nextSteps)]);
  }

  let additions = 0;
  let deletions = 0;
  const files = changes.map((c) => {
    const counts = countDiffLines(c.diff);
    additions += counts.additions;
    deletions += counts.deletions;
    return { path: changePath(c), status: changeStatus(c), ...counts };
  });
  const plural = files.length === 1 ? "" : "s";
  const summary = `diff: ${files.length} file${plural} changed, +${additions} -${deletions}${overflow ? ` (${opts.overflowNote})` : ""}`;

  if (full) {
    const patch = changes.map(fileDiff).join("\n");
    const envelope: Record<string, Json> = {
      ...opts.head,
      files_changed: files.length,
      additions,
      deletions,
      diff: patch,
    };
    if (overflow) envelope.truncated = true;
    return renderOutput([
      renderDetail(opts.label, envelope, [
        ...Object.keys(opts.head).map((k) => field(k)),
        field("files_changed"),
        field("additions"),
        field("deletions"),
        ...(overflow ? [field("truncated")] : []),
        field("diff"),
      ]),
      renderHelp(nextSteps),
    ]);
  }

  return renderOutput([
    summary,
    renderList("files", files, [
      field("path"),
      field("status"),
      field("additions"),
      field("deletions"),
    ]),
    renderHelp([
      `Run \`${opts.fullCommand}\` for the complete unified diff`,
      ...nextSteps,
    ]),
  ]);
}
