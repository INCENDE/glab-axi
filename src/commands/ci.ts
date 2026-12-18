import { readFileSync } from "node:fs";
import { encode } from "@toon-format/toon";
import {
  glApi,
  glApiList,
  glApiResult,
  glRaw,
  errorBody,
  requireProject,
  type Json,
} from "../gl.js";
import { listAll, LIST_ALL_MAX_ROWS } from "../paging.js";
import { AxiError, scrubTool } from "../errors.js";
import type { RepoContext } from "../context.js";
import { formatCountLine } from "../format.js";
import { getSuggestions, repoFlag } from "../suggestions.js";
import { refuseSubcommand } from "../refusals.js";
import { resolveDefaultBranch } from "./repo.js";
import {
  takeFlag,
  takeBoolFlag,
  takeAllFlags,
  takeNumber,
  requireNumber,
  parseLimit,
  getPositional,
} from "../args.js";
import { sleep } from "../sleep.js";
import { spillText } from "../spill.js";
import {
  field,
  lower,
  custom,
  relativeTime,
  renderList,
  renderDetail,
  renderHelp,
  renderOutput,
  formatRelativeTime,
  type FieldDef,
} from "../toon.js";

// ---------------------------------------------------------------------------
// Job status bucketing
// ---------------------------------------------------------------------------

type Bucket = "passed" | "failed" | "running" | "neutral";

/**
 * Classify a single job into one of four buckets. This is the load-bearing
 * GetChecks contract: an allowed failure counts as a pass, a canceled job
 * counts as a failure, and manual/skipped jobs are neutral (never failures).
 */
function classifyJob(job: Json): Bucket {
  const status = job.status;
  switch (status) {
    case "success":
      return "passed";
    case "failed":
      return job.allow_failure === true ? "passed" : "failed";
    case "canceled":
      return "failed";
    case "running":
    case "pending":
    case "created":
    case "preparing":
    case "waiting_for_resource":
    case "scheduled":
      return "running";
    case "manual":
    case "skipped":
      return "neutral";
    default:
      return "neutral";
  }
}

/** Parse a `--field KEY=value` pipeline variable. The value may contain "=". */
function parseVariable(raw: string): { key: string; value: string } {
  const eq = raw.indexOf("=");
  if (eq <= 0) {
    throw new AxiError(
      `--field must be KEY=value: ${raw}`,
      "VALIDATION_ERROR",
      ["Run `glab-axi ci run --ref main --field DEPLOY_ENV=staging`"],
    );
  }
  return { key: raw.slice(0, eq), value: raw.slice(eq + 1) };
}

// ---------------------------------------------------------------------------
// Pipeline terminal-state detection (for `ci watch`)
// ---------------------------------------------------------------------------

/**
 * Pipeline statuses that mean "still going". We list the ACTIVE set rather than
 * the terminal set on purpose: any status we don't recognize is then treated as
 * terminal, so `ci watch` can never spin forever on a status GitLab adds later.
 */
const ACTIVE_PIPELINE_STATUSES = new Set([
  "created",
  "waiting_for_resource",
  "preparing",
  "pending",
  "running",
  "scheduled",
]);

function isPipelineTerminal(status: unknown): boolean {
  return typeof status !== "string" || !ACTIVE_PIPELINE_STATUSES.has(status);
}

interface JobSummary {
  passed: number;
  failed: number;
  running: number;
  neutral: number;
  verdict: "failing" | "running" | "passing" | "no jobs";
}

function summarizeJobs(jobs: Json[]): JobSummary {
  let passed = 0;
  let failed = 0;
  let running = 0;
  let neutral = 0;
  for (const job of jobs) {
    switch (classifyJob(job)) {
      case "passed":
        passed++;
        break;
      case "failed":
        failed++;
        break;
      case "running":
        running++;
        break;
      case "neutral":
        neutral++;
        break;
    }
  }
  let verdict: JobSummary["verdict"];
  if (failed > 0) verdict = "failing";
  else if (running > 0) verdict = "running";
  else if (passed > 0) verdict = "passing";
  else verdict = "no jobs";
  return { passed, failed, running, neutral, verdict };
}

// ---------------------------------------------------------------------------
// Stuck-job detection
// ---------------------------------------------------------------------------

/**
 * A pending job that no active runner can ever pick up is STUCK: it is blocked,
 * not queued, and will never start on its own. From the pipeline's own status a
 * poller cannot tell the two apart, so it waits forever on something that needs
 * a human - the failure this section exists to prevent.
 *
 * The REST job payload carries no `stuck` flag (only GraphQL's `CiJob.stuck`
 * does, and it carries no reason), so the condition is derived from the two
 * things REST does expose: the job's `tag_list`, and the project's runner list
 * filtered by those tags. GitLab's `?tag_list=` filter is AND semantics - a
 * runner matches only when it carries every listed tag - which is exactly its
 * own job-to-runner matching rule, so the answer is the server's, not a guess.
 */
interface StuckJob {
  id: Json;
  name: Json;
  reason: string;
}

const stuckSchema: FieldDef[] = [field("id"), field("name"), field("reason")];

/** The job's required runner tags, normalized and sorted for cache keying. */
function jobTags(job: Json): string[] {
  const tags = Array.isArray(job.tag_list) ? job.tag_list : [];
  return tags.filter((t: unknown) => typeof t === "string" && t).sort();
}

/**
 * Ask GitLab whether any active runner available to this project can take a job
 * with these tags. Returns the failure reason instead of a verdict when the
 * question could not be asked - never a bare `false`, which would report a
 * stuck pipeline the server never confirmed.
 */
async function hasActiveRunner(
  tags: string[],
  ctx?: RepoContext,
): Promise<boolean | { unavailable: string }> {
  const params = new URLSearchParams();
  params.set("status", "online");
  params.set("paused", "false");
  params.set("per_page", "1");
  if (tags.length > 0) params.set("tag_list", tags.join(","));
  const result = await glApiResult(
    `projects/${requireProject(ctx)}/runners?${params.toString()}`,
    { ctx },
  );
  if (result.exitCode !== 0) {
    return {
      unavailable: scrubTool(errorBody(result)) || "could not list runners",
    };
  }
  try {
    const runners: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(runners)) return { unavailable: "unexpected response" };
    return runners.length > 0;
  } catch {
    return { unavailable: "unexpected response" };
  }
}

/**
 * The `stuck` section: one row per pending job no runner can pick up, or
 * nothing at all when the pipeline has no pending jobs (the common case, and
 * the only one that costs no extra request).
 */
async function renderStuck(jobs: Json[], ctx?: RepoContext): Promise<string> {
  const pending = jobs.filter((job) => job.status === "pending");
  if (pending.length === 0) return "";

  // One lookup per distinct tag set, not per job: a pipeline's pending jobs
  // usually share one.
  const answers = new Map<string, boolean | { unavailable: string }>();
  const stuck: StuckJob[] = [];
  for (const job of pending) {
    const tags = jobTags(job);
    const key = tags.join(",");
    if (!answers.has(key)) answers.set(key, await hasActiveRunner(tags, ctx));
    const answer = answers.get(key)!;
    if (answer === true) continue;
    if (answer !== false) return `stuck: unavailable - ${answer.unavailable}`;
    stuck.push({
      id: job.id,
      name: job.name,
      // ponytail: an untagged job also needs a runner that accepts untagged
      // work, which the runner LIST endpoint does not expose (`run_untagged`
      // is detail-only, and reading it needs per-runner admin access). So an
      // instance whose runners are all tag-only under-reports here. That is a
      // missed detection, never a false one.
      reason: tags.length
        ? `no active runner matching tags [${tags.join(" ")}]`
        : "no active runner available",
    });
  }
  if (stuck.length === 0) return "";
  return renderList("stuck", stuck, stuckSchema);
}

/**
 * Render the at-a-glance summary + verdict lines (the GetChecks header), plus
 * the `stuck` section when one applies.
 *
 * `verdict` deliberately keeps its existing three values: a stuck pipeline IS
 * still running, and pollers already branch on that field. The new state is
 * additive - a poller learns "escalate instead of waiting" from the presence of
 * a `stuck` section, without any existing field changing shape or meaning.
 *
 * A job list cut short by the row cap says so here, since every count above it
 * is then a floor and the verdict may be missing the job that decides it.
 */
export async function renderSummary(
  { jobs, truncated }: PipelineJobs,
  ctx?: RepoContext,
): Promise<string> {
  const s = summarizeJobs(jobs);
  let checks = `checks: ${s.passed} passed, ${s.failed} failed`;
  if (s.running > 0) checks += `, ${s.running} running`;
  return renderOutput([
    checks,
    `verdict: ${s.verdict}`,
    truncated
      ? `truncated: jobs (hit the ${LIST_ALL_MAX_ROWS}-row cap; counts above are floors)`
      : undefined,
    await renderStuck(jobs, ctx),
  ]);
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const listSchema: FieldDef[] = [
  field("id"),
  lower("status"),
  field("ref"),
  custom("sha", (p) => (typeof p.sha === "string" ? p.sha.slice(0, 8) : "")),
  relativeTime("updated_at", "updated"),
];

const pipelineDetailSchema: FieldDef[] = [
  field("id"),
  lower("status"),
  field("ref"),
  field("sha"),
  field("web_url"),
];

const jobSchema: FieldDef[] = [
  field("id"),
  field("name"),
  lower("status"),
  field("stage"),
  custom("bucket", (job) => classifyJob(job)),
];

function renderJobs(jobs: Json[]): string {
  return renderList("jobs", jobs, jobSchema);
}

const jobDetailSchema: FieldDef[] = [
  field("id"),
  field("name"),
  lower("status"),
  field("stage"),
  field("ref"),
  custom("pipeline", (j) => j.pipeline?.id ?? null),
  custom("allow_failure", (j) => (j.allow_failure === true ? "yes" : "no")),
  custom("failure_reason", (j) => j.failure_reason ?? "none"),
  custom("duration", (j) =>
    typeof j.duration === "number" ? `${Math.round(j.duration)}s` : "none",
  ),
  custom("started", (j) =>
    j.started_at ? formatRelativeTime(j.started_at) : "not started",
  ),
  custom("finished", (j) =>
    j.finished_at ? formatRelativeTime(j.finished_at) : "not finished",
  ),
  field("web_url", "url"),
];

function jobPath(
  ctx: RepoContext | undefined,
  jobId: number,
  suffix = "",
): string {
  return `projects/${requireProject(ctx)}/jobs/${jobId}${suffix}`;
}

/** Statuses a play can start: a manual job, or a delayed one run early. */
const PLAYABLE_JOB_STATUSES = new Set(["manual", "scheduled"]);

/** Statuses a job only reaches by being started: playing it again changes nothing. */
const STARTED_JOB_STATUSES = new Set([
  "pending",
  "preparing",
  "waiting_for_resource",
  "running",
  "success",
  "failed",
  "canceled",
]);

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

export const CI_HELP = `usage: glab-axi ci <subcommand> [flags]
subcommands[12]:
  list, view <id>, status, jobs <pipeline-id>, job <job-id>, play <job-id>, watch <pipeline-id>, log <job-id>, lint [path], run, retry <pipeline-id>, cancel <pipeline-id>
flags{list}:
  --ref <branch>, --sha <full-sha> (pipelines for one commit), --status <created|pending|running|success|failed|canceled|skipped|manual>, --limit <n> (default 20)
flags{jobs}:
  --name <job-name> (only the jobs with this exact name, without the pipeline's checks and verdict)
flags{lint}:
  --merged! (also print the fully-expanded merged YAML), --ref <branch> (validate as if on this ref); path defaults to .gitlab-ci.yml, or pass - to read the config from stdin
flags{status}:
  --mr <iid> (pipeline for a merge request), --branch <b> (latest pipeline on a branch)
flags{watch}:
  --job <job-id> (watch one job instead of a pipeline), --interval <seconds> (default 8), --timeout <seconds> (default 1800)
flags{log}:
  --full! (return the entire trace instead of the last 20000 chars)
flags{run}:
  --ref <branch|tag> (default: the project's default branch), --field <KEY=value> (pipeline variable, repeatable)
notes:
  watch blocks until the pipeline finishes, prints the final verdict, and exits non-zero if it did not succeed. With --job it waits for one job the same way; a manual job counts as finished, since it will not start until someone plays it.
  job shows one job's status, stage, pipeline, failure reason, and timing.
  play starts a manual job (or runs a delayed one now). It is idempotent: a job that has already started reports already: true with its status instead of being played again.
  lint validates a .gitlab-ci.yml against the project (POST /projects/:id/ci/lint) without running a pipeline, so a config whose jobs only run post-merge can be proven valid on a branch. It reports valid: yes/no with any errors and warnings, and exits non-zero when invalid so a script can gate on it. --merged also prints the expanded YAML with includes/extends resolved.
  run triggers a new pipeline from the project's .gitlab-ci.yml on --ref. GitLab has no workflow entity to select or dispatch (the ref determines what runs), so there is no workflow list/enable/disable here.
  cancel is a no-op (already: true) on a pipeline that already finished.
  status, view and jobs (and mr checks) add a stuck section listing any pending job no active runner can take, with the reason (e.g. no runner carries its tags). Such a job is blocked and will never start on its own, so a poller should escalate rather than keep waiting. verdict stays running, since the pipeline has not finished.
  jobs, view, status and watch list every job of the pipeline, walking all pages up to ${LIST_ALL_MAX_ROWS} jobs; past that the walk stops and says truncated: jobs, since the counts are then floors and the verdict may miss a job.
  log prints the trace as plain text lines under log[N]:, after a job_log header. It strips ANSI escapes and keeps only the final state of a line a progress meter redrew with carriage returns (what a terminal shows), before measuring; a truncated log shows only whole lines from the tail and also spills the full trace to a local temp file (full_log) to grep instead of paying for --full.
examples:
  glab-axi ci list --ref main --status failed
  glab-axi ci view 12345
  glab-axi ci status --mr 42
  glab-axi ci status --branch feature-1
  glab-axi ci list --sha 0123456789abcdef0123456789abcdef01234567
  glab-axi ci jobs 12345
  glab-axi ci jobs 12345 --name deploy-staging
  glab-axi ci job 67890
  glab-axi ci play 67890
  glab-axi ci watch 12345
  glab-axi ci watch --job 67890
  glab-axi ci log 67890
  glab-axi ci run --ref main --field DEPLOY_ENV=staging
  glab-axi ci lint
  glab-axi ci lint .gitlab-ci.yml --merged
  glab-axi ci retry 12345
  glab-axi ci cancel 12345`;

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

async function ciList(args: string[], ctx?: RepoContext): Promise<string> {
  const ref = takeFlag(args, "--ref");
  const sha = takeFlag(args, "--sha");
  const status = takeFlag(args, "--status");
  const limit = parseLimit(takeFlag(args, "--limit"), 20);

  const params = new URLSearchParams();
  params.set("per_page", String(limit));
  // `order_by=updated_at` 500s on projects with a huge pipelines table (no
  // index backs that sort there), so it fails on exactly the projects with the
  // most CI history. `id` is GitLab's own default for this endpoint and sorts
  // newest-created first, which is the "latest pipeline" `ci list` promises.
  params.set("order_by", "id");
  if (ref) params.set("ref", ref);
  if (sha) params.set("sha", sha);
  if (status) params.set("status", status);

  const { data: items, total: totalCount } = await glApiList<Json>(
    `projects/${requireProject(ctx)}/pipelines?${params.toString()}`,
    { ctx },
  );
  const isEmpty = items.length === 0;
  if (isEmpty) {
    return renderOutput([
      "pipelines: 0 pipelines found",
      renderHelp(
        getSuggestions({ domain: "ci", action: "list", isEmpty, repo: ctx }),
      ),
    ]);
  }
  return renderOutput([
    formatCountLine({ count: items.length, limit, totalCount }),
    renderList("pipelines", items, listSchema),
    renderHelp(
      getSuggestions({ domain: "ci", action: "list", isEmpty, repo: ctx }),
    ),
  ]);
}

async function ciView(args: string[], ctx?: RepoContext): Promise<string> {
  const pid = takeNumber(args, "pipeline");
  const base = `projects/${requireProject(ctx)}/pipelines/${pid}`;
  const pipeline = await glApi<Json>(base, { ctx });
  const jobs = await fetchJobs(pid, ctx);

  return renderOutput([
    renderDetail("pipeline", pipeline, pipelineDetailSchema),
    await renderSummary(jobs, ctx),
    renderJobs(jobs.jobs),
    renderHelp(
      getSuggestions({ domain: "ci", action: "view", id: pid, repo: ctx }),
    ),
  ]);
}

export interface PipelineJobs {
  jobs: Json[];
  /** True when the pipeline has more jobs than the row cap: `jobs` is a floor. */
  truncated: boolean;
}

/**
 * Every job of a pipeline, walking all pages up to the row cap. The endpoint
 * pages at 20 by default, and a single page reads as the whole pipeline: the
 * verdict and the job list then silently omit whatever sorted past it.
 */
export async function fetchJobs(
  pid: number,
  ctx?: RepoContext,
): Promise<PipelineJobs> {
  const { data, truncated } = await listAll<Json>(
    `projects/${requireProject(ctx)}/pipelines/${pid}/jobs`,
    new URLSearchParams(),
    { ctx },
  );
  return { jobs: data, truncated };
}

/**
 * Resolve the pipeline for a merge request: its head pipeline when present,
 * otherwise the most recent pipeline the MR ran. Returns undefined when the MR
 * has no pipeline at all. Shared by `ci status --mr` and `mr checks`.
 */
export async function resolveMrPipeline(
  mrIid: string | number,
  ctx?: RepoContext,
): Promise<Json | undefined> {
  const mr = await glApi<Json>(
    `projects/${requireProject(ctx)}/merge_requests/${mrIid}`,
    { ctx },
  );
  if (mr.head_pipeline) return mr.head_pipeline;
  const pipes = await glApi<Json[]>(
    `projects/${requireProject(ctx)}/merge_requests/${mrIid}/pipelines`,
    { ctx },
  );
  return pipes?.[0];
}

async function ciStatus(args: string[], ctx?: RepoContext): Promise<string> {
  const mrIid = takeFlag(args, "--mr");
  const branch = takeFlag(args, "--branch");

  let pipeline: Json | undefined;

  if (mrIid) {
    pipeline = await resolveMrPipeline(mrIid, ctx);
    if (!pipeline) {
      return renderOutput([
        `pipeline: no pipeline found for merge request ${mrIid}`,
        renderHelp(
          getSuggestions({ domain: "ci", action: "status", repo: ctx }),
        ),
      ]);
    }
  } else if (branch) {
    const params = new URLSearchParams();
    params.set("ref", branch);
    params.set("per_page", "1");
    const pipes = await glApi<Json[]>(
      `projects/${requireProject(ctx)}/pipelines?${params.toString()}`,
      { ctx },
    );
    pipeline = pipes?.[0];
    if (!pipeline) {
      return renderOutput([
        `pipeline: no pipeline found for branch ${branch}`,
        renderHelp(
          getSuggestions({ domain: "ci", action: "status", repo: ctx }),
        ),
      ]);
    }
  } else {
    throw new AxiError(
      "ci status needs a target: pass --mr <iid> or --branch <branch>",
      "VALIDATION_ERROR",
      ["glab-axi ci status --mr <iid>", "glab-axi ci status --branch <branch>"],
    );
  }

  const jobs = await fetchJobs(pipeline.id, ctx);
  return renderOutput([
    renderDetail("pipeline", pipeline, pipelineDetailSchema),
    await renderSummary(jobs, ctx),
    renderJobs(jobs.jobs),
    renderHelp(
      getSuggestions({
        domain: "ci",
        action: "status",
        id: pipeline.id,
        repo: ctx,
      }),
    ),
  ]);
}

const DEFAULT_WATCH_INTERVAL_SEC = 8;
const DEFAULT_WATCH_TIMEOUT_SEC = 1800;

/**
 * Block until a pipeline reaches a terminal state, then print the same verdict
 * aggregate `ci status` produces. Mirrors gh-axi `run watch`: a pipeline that
 * did not succeed is a real failure the caller must act on, so we signal it with
 * a non-zero exit code. The AXI SDK's only non-zero channel is a thrown error
 * (which would replace the verdict output), so a failed-but-completed pipeline
 * sets `process.exitCode` directly and still returns the verdict on stdout.
 */
async function ciWatch(args: string[], ctx?: RepoContext): Promise<string> {
  const intervalSec = parseLimit(
    takeFlag(args, "--interval"),
    DEFAULT_WATCH_INTERVAL_SEC,
  );
  const timeoutSec = parseLimit(
    takeFlag(args, "--timeout"),
    DEFAULT_WATCH_TIMEOUT_SEC,
  );
  const jobFlag = takeFlag(args, "--job");
  if (jobFlag !== undefined) {
    if (getPositional(args, 0) !== undefined) {
      throw new AxiError(
        "Pass either a pipeline id or --job <job-id>, not both",
        "VALIDATION_ERROR",
      );
    }
    return watchJob(
      requireNumber(jobFlag, "job"),
      intervalSec,
      timeoutSec,
      ctx,
    );
  }
  const pid = takeNumber(args, "pipeline");
  const terminal = await pollUntilTerminal(
    `projects/${requireProject(ctx)}/pipelines/${pid}`,
    intervalSec,
    timeoutSec,
    ctx,
  );
  if (!terminal) {
    throw new AxiError(
      `Timed out after ~${timeoutSec}s waiting for pipeline ${pid} to finish`,
      "TIMEOUT",
      [
        `Run \`glab-axi ci view ${pid}${repoFlag({ domain: "ci", action: "watch", repo: ctx })}\` to check current status`,
        "Increase the wait with `--timeout <seconds>`",
      ],
    );
  }

  const jobs = await fetchJobs(terminal.id, ctx);
  if (terminal.status !== "success") process.exitCode = 1;

  return renderOutput([
    renderDetail("pipeline", terminal, pipelineDetailSchema),
    await renderSummary(jobs, ctx),
    renderJobs(jobs.jobs),
    renderHelp(
      getSuggestions({
        domain: "ci",
        action: "watch",
        id: terminal.id,
        repo: ctx,
      }),
    ),
  ]);
}

/**
 * GET `path` until its `status` is terminal and return that snapshot, or
 * undefined once the poll bound is spent. Pipelines and jobs share the status
 * set, so `ci watch` and `ci watch --job` share this loop.
 *
 * ponytail: bound the loop by poll count (timeout / interval), not wall-clock.
 * It can never spin forever and is deterministic to test; if a slow API pushes
 * real elapsed past the timeout, the loop still terminates.
 */
async function pollUntilTerminal(
  path: string,
  intervalSec: number,
  timeoutSec: number,
  ctx?: RepoContext,
): Promise<Json | undefined> {
  const maxPolls = Math.max(1, Math.ceil(timeoutSec / intervalSec));
  for (let poll = 0; poll < maxPolls; poll++) {
    const item = await glApi<Json>(path, { ctx });
    if (isPipelineTerminal(item?.status)) return item;
    if (poll < maxPolls - 1) await sleep(intervalSec * 1000);
  }
  return undefined;
}

/**
 * `ci watch --job`: the job-level twin of the pipeline watch, with the same
 * poll bound and exit-code rule. A manual job is not active, so it ends the
 * wait: it will never start on its own, and the help names the play.
 */
async function watchJob(
  jobId: number,
  intervalSec: number,
  timeoutSec: number,
  ctx?: RepoContext,
): Promise<string> {
  const terminal = await pollUntilTerminal(
    jobPath(ctx, jobId),
    intervalSec,
    timeoutSec,
    ctx,
  );
  if (!terminal) {
    throw new AxiError(
      `Timed out after ~${timeoutSec}s waiting for job ${jobId} to finish`,
      "TIMEOUT",
      [
        `Run \`glab-axi ci job ${jobId}${repoFlag({ domain: "ci", action: "job", repo: ctx })}\` to check current status`,
        "Increase the wait with `--timeout <seconds>`",
      ],
    );
  }
  if (terminal.status !== "success") process.exitCode = 1;
  return renderOutput([
    renderDetail("job", terminal, jobDetailSchema),
    renderHelp(
      getSuggestions({
        domain: "ci",
        action: "job",
        id: jobId,
        state: terminal.status,
        repo: ctx,
      }),
    ),
  ]);
}

async function ciJobs(args: string[], ctx?: RepoContext): Promise<string> {
  const name = takeFlag(args, "--name");
  const pid = takeNumber(args, "pipeline");
  const all = await fetchJobs(pid, ctx);
  const jobs =
    name === undefined
      ? all
      : { ...all, jobs: all.jobs.filter((job) => job.name === name) };
  const help = renderHelp(
    getSuggestions({ domain: "ci", action: "jobs", id: pid, repo: ctx }),
  );
  if (name !== undefined && jobs.jobs.length === 0) {
    return renderOutput([
      `jobs: no job named ${name} in pipeline ${pid}${all.truncated ? ` (only the first ${LIST_ALL_MAX_ROWS} jobs were read)` : ""}`,
      renderHelp([
        `Run \`glab-axi ci jobs ${pid}${repoFlag({ domain: "ci", action: "jobs", repo: ctx })}\` to see every job's name`,
      ]),
    ]);
  }
  // A name picks out a job, not a pipeline: checks and a verdict over one
  // manual job would read "no jobs". The stuck check still applies.
  return renderOutput([
    name === undefined
      ? await renderSummary(jobs, ctx)
      : await renderStuck(jobs.jobs, ctx),
    renderJobs(jobs.jobs),
    help,
  ]);
}

async function ciJob(args: string[], ctx?: RepoContext): Promise<string> {
  const jobId = takeNumber(args, "job");
  const job = await glApi<Json>(jobPath(ctx, jobId), { ctx });
  return renderOutput([
    renderDetail("job", job, jobDetailSchema),
    renderHelp(
      getSuggestions({
        domain: "ci",
        action: "job",
        id: jobId,
        state: job?.status,
        repo: ctx,
      }),
    ),
  ]);
}

async function ciPlay(args: string[], ctx?: RepoContext): Promise<string> {
  const jobId = takeNumber(args, "job");
  const r = repoFlag({ domain: "ci", action: "play", repo: ctx });

  // Idempotent: GET first. A job that has already started is reported as it
  // stands; GitLab would answer a second play with an opaque 400.
  const current = await glApi<Json>(jobPath(ctx, jobId), { ctx });
  const status = String(current?.status ?? "");
  if (STARTED_JOB_STATUSES.has(status)) {
    return renderOutput([
      renderDetail("job", { ...current, already: true }, [
        field("id"),
        field("name"),
        lower("status"),
        field("already"),
      ]),
      renderHelp(
        getSuggestions({
          domain: "ci",
          action: "play",
          id: jobId,
          state: status,
          repo: ctx,
        }),
      ),
    ]);
  }
  if (!PLAYABLE_JOB_STATUSES.has(status)) {
    throw new AxiError(
      `Job ${jobId} is ${status || "in an unknown state"}, not waiting for a manual play`,
      "VALIDATION_ERROR",
      [
        status === "created"
          ? `It becomes playable once its earlier stages finish; run \`glab-axi ci watch --job ${jobId}${r}\` to wait for that`
          : `Run \`glab-axi ci job ${jobId}${r}\` to see its state`,
      ],
    );
  }

  const played = await glApi<Json>(jobPath(ctx, jobId, "/play"), {
    method: "POST",
    ctx,
  });
  return renderOutput([
    renderDetail("played", played, [
      field("id"),
      field("name"),
      lower("status"),
      field("web_url", "url"),
    ]),
    renderHelp(
      getSuggestions({
        domain: "ci",
        action: "play",
        id: jobId,
        state: played?.status,
        repo: ctx,
      }),
    ),
  ]);
}

const LOG_TAIL_CHARS = 20000;

/**
 * Match a CSI/OSC escape sequence. GitLab job traces carry colour codes, cursor
 * control, and `\e[0K` section markers on nearly every line - all of it noise an
 * agent pays for by the token, and none of it visible as meaning.
 */
const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex -- an ANSI matcher is control chars by definition
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

/**
 * Resolve carriage returns the way a terminal shows them: each line keeps only
 * its last non-empty `\r` segment. A progress meter (curl, dpkg) redraws itself
 * with a bare `\r`, so one line carries every intermediate state, which printed
 * as is reads as those states run together; the last segment is the final one.
 *
 * An empty segment overwrites nothing, so it is skipped; that is also how the
 * `\r` of a CRLF line end goes, which the runner writes after every section
 * marker. A terminal would still show the tail of a longer earlier segment past
 * a shorter later one; meters redraw full width, so that tail is not kept.
 */
function overprint(trace: string): string {
  if (!trace.includes("\r")) return trace;
  return trace
    .split("\n")
    .map((line) => {
      const segments = line.split("\r");
      return segments.findLast((seg) => seg !== "") ?? "";
    })
    .join("\n");
}

/** Spill the whole trace beside its job id; see `spillText`. */
function spillLog(jobId: number, trace: string): string | undefined {
  return spillText(`${jobId}-trace.log`, trace);
}

/**
 * Split a trace into the lines to print. A trailing newline ends the last line
 * rather than starting an empty one.
 */
function traceLines(trace: string): string[] {
  if (trace === "") return [];
  const lines = trace.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * The `log[N]:` block: the trace as plain text lines, indented under its label
 * the way `help[]` is, so the log reads and greps as lines instead of one
 * escaped string, and no line of it can pass for a key of the envelope above.
 */
function renderLogLines(lines: string[]): string {
  if (lines.length === 0) return "log[0]:";
  return `log[${lines.length}]:\n${lines.map((l) => `  ${l}`).join("\n")}`;
}

async function ciLog(args: string[], ctx?: RepoContext): Promise<string> {
  const full = takeBoolFlag(args, "--full");
  const jobId = takeNumber(args, "job");
  // Clean before measuring: the lengths reported, the tail sliced and the
  // spilled file must all describe the log the agent is actually shown.
  const trace = overprint(
    stripAnsi(
      await glRaw(jobPath(ctx, jobId, "/trace"), {
        ctx,
      }),
    ),
  );

  const originalLength = trace.length;
  const truncated = !full && originalLength > LOG_TAIL_CHARS;
  let log = truncated ? trace.slice(originalLength - LOG_TAIL_CHARS) : trace;
  // The tail starts mid-line; drop that fragment so every printed line is
  // whole, unless the tail is one unbroken line with nothing else to show.
  if (truncated) {
    const firstBreak = log.indexOf("\n");
    if (firstBreak !== -1 && firstBreak < log.length - 1) {
      log = log.slice(firstBreak + 1);
    }
  }

  const envelope: Record<string, Json> = { job: jobId, truncated };
  let logFile: string | undefined;
  if (truncated) {
    envelope.original_length = originalLength;
    logFile = spillLog(jobId, trace);
    if (logFile) envelope.full_log = logFile;
  }

  const blocks: Array<string | undefined> = [
    encode({ job_log: envelope }),
    renderLogLines(traceLines(log)),
  ];
  if (truncated) {
    blocks.push(
      renderHelp(
        getSuggestions({
          domain: "ci",
          action: "log",
          id: jobId,
          repo: ctx,
          logFile,
          shown: log.length,
          total: originalLength,
        }),
      ),
    );
  }
  return renderOutput(blocks);
}

async function ciRetry(args: string[], ctx?: RepoContext): Promise<string> {
  const pid = takeNumber(args, "pipeline");
  const pipeline = await glApi<Json>(
    `projects/${requireProject(ctx)}/pipelines/${pid}/retry`,
    { method: "POST", ctx },
  );
  return renderOutput([
    renderDetail("pipeline", pipeline, [field("id"), lower("status")]),
    renderHelp(
      getSuggestions({ domain: "ci", action: "retry", id: pid, repo: ctx }),
    ),
  ]);
}

async function ciCancel(args: string[], ctx?: RepoContext): Promise<string> {
  const pid = takeNumber(args, "pipeline");

  // Idempotent: GET first and skip the POST when the pipeline already finished.
  // This reuses `ci watch`'s terminal-state rule rather than relying on how
  // GitLab answers a cancel on a finished pipeline, which varies by version.
  // Reporting `status` from the GET is also the honest answer - a canceled
  // pipeline says `canceled`, a passed one still says `success`.
  const current = await glApi<Json>(
    `projects/${requireProject(ctx)}/pipelines/${pid}`,
    { ctx },
  );
  if (isPipelineTerminal(current?.status)) {
    return renderOutput([
      renderDetail("pipeline", { ...current, already: true }, [
        field("id"),
        lower("status"),
        field("already"),
      ]),
      renderHelp(
        getSuggestions({ domain: "ci", action: "cancel", id: pid, repo: ctx }),
      ),
    ]);
  }

  const pipeline = await glApi<Json>(
    `projects/${requireProject(ctx)}/pipelines/${pid}/cancel`,
    { method: "POST", ctx },
  );
  return renderOutput([
    renderDetail("canceled", pipeline, [field("id"), lower("status")]),
    renderHelp(
      getSuggestions({ domain: "ci", action: "cancel", id: pid, repo: ctx }),
    ),
  ]);
}

async function ciRun(args: string[], ctx?: RepoContext): Promise<string> {
  const refFlag = takeFlag(args, "--ref");
  const variables = takeAllFlags(args, "--field").map(parseVariable);
  const ref =
    refFlag ??
    (await resolveDefaultBranch(ctx, [
      "Pass --ref <branch> to run the pipeline on a specific branch or tag",
    ]));

  // Send JSON: GitLab reads `variables` as an array of {key, value} objects,
  // which glab's flat form fields cannot express - `variables[][key]=A` reached
  // GitLab as a literal key and the jobs saw every variable unset.
  const payload: Record<string, unknown> = { ref };
  if (variables.length > 0) payload.variables = variables;

  const pipeline = await glApi<Json>(
    `projects/${requireProject(ctx)}/pipeline`,
    {
      method: "POST",
      body: {
        content: JSON.stringify(payload),
        contentType: "application/json",
      },
      ctx,
    },
  );
  return renderOutput([
    renderDetail("created", { ...pipeline, ref: pipeline?.ref ?? ref }, [
      field("id"),
      field("ref"),
      lower("status"),
      field("web_url", "url"),
    ]),
    renderHelp(
      getSuggestions({
        domain: "ci",
        action: "run",
        id: pipeline?.id,
        repo: ctx,
      }),
    ),
  ]);
}

const DEFAULT_CI_CONFIG = ".gitlab-ci.yml";

/** Read the CI config to lint: from a file path, or from stdin when path is `-`. */
function readLintContent(path: string): string {
  if (path === "-") {
    try {
      return readFileSync(0, "utf8");
    } catch {
      throw new AxiError(
        "No CI config was piped on stdin",
        "VALIDATION_ERROR",
        ["cat .gitlab-ci.yml | glab-axi ci lint -"],
      );
    }
  }
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code: unknown }).code)
        : "UNKNOWN";
    if (code === "ENOENT") {
      throw new AxiError(`CI config not found: ${path}`, "VALIDATION_ERROR", [
        `Run \`glab-axi ci lint <path>\` with the config's path, or \`glab-axi ci lint -\` to read it from stdin`,
      ]);
    }
    throw new AxiError(
      `Could not read CI config: ${path} (${code})`,
      "VALIDATION_ERROR",
    );
  }
}

function shellQuote(value: string): string {
  if (value === "-") return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * `ci lint [path]` — validate a .gitlab-ci.yml against the project without
 * running a pipeline (POST /projects/:id/ci/lint). The config travels as a JSON
 * body (gl.ts's raw-body mode), since it is one field but the endpoint expects
 * JSON. An invalid config sets a non-zero exit code the way `ci watch` signals a
 * failed pipeline - a thrown error would replace the errors[] on stdout, which
 * are the whole point of the command.
 */
async function ciLint(args: string[], ctx?: RepoContext): Promise<string> {
  const merged = takeBoolFlag(args, "--merged");
  const ref = takeFlag(args, "--ref");
  const path = getPositional(args, 0) ?? DEFAULT_CI_CONFIG;
  const content = readLintContent(path);

  const payload: Record<string, unknown> = { content };
  if (ref !== undefined) {
    payload.ref = ref;
    payload.dry_run = true;
  }
  if (merged) payload.include_merged_yaml = true;

  const result = await glApi<Json>(`projects/${requireProject(ctx)}/ci/lint`, {
    method: "POST",
    body: { content: JSON.stringify(payload), contentType: "application/json" },
    ctx,
  });

  const valid = result?.valid === true;
  const errors: string[] = Array.isArray(result?.errors) ? result.errors : [];
  const warnings: string[] = Array.isArray(result?.warnings)
    ? result.warnings
    : [];

  // Signal invalidity through the exit code, keeping the errors[] on stdout.
  if (!valid) process.exitCode = 1;

  const blocks: Array<string | undefined> = [
    renderDetail(
      "lint",
      { config: path === "-" ? "(stdin)" : path, valid: valid ? "yes" : "no" },
      [field("config"), field("valid")],
    ),
  ];
  if (errors.length > 0) blocks.push(encode({ errors }));
  if (warnings.length > 0) blocks.push(encode({ warnings }));
  if (merged && typeof result?.merged_yaml === "string") {
    blocks.push(encode({ merged_yaml: result.merged_yaml }));
  }
  blocks.push(
    renderHelp(
      valid
        ? [
            `The config is valid - run \`glab-axi ci run --ref <branch>${repoFlag({ domain: "ci", action: "lint", repo: ctx })}\` to trigger a pipeline`,
          ]
        : [
            `Fix the errors above, then re-run \`glab-axi ci lint ${shellQuote(path)}${ref !== undefined ? ` --ref ${shellQuote(ref)}` : ""}${merged ? " --merged" : ""}${repoFlag({ domain: "ci", action: "lint", repo: ctx })}\` to re-validate`,
          ],
    ),
  );
  return renderOutput(blocks);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export async function ciCommand(
  args: string[],
  ctx?: RepoContext,
): Promise<string> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "list":
      return ciList(rest, ctx);
    case "view":
      return ciView(rest, ctx);
    case "status":
      return ciStatus(rest, ctx);
    case "watch":
      return ciWatch(rest, ctx);
    case "jobs":
      return ciJobs(rest, ctx);
    case "job":
      return ciJob(rest, ctx);
    case "play":
      return ciPlay(rest, ctx);
    case "log":
      return ciLog(rest, ctx);
    case "retry":
      return ciRetry(rest, ctx);
    case "cancel":
      return ciCancel(rest, ctx);
    case "run":
      return ciRun(rest, ctx);
    case "lint":
      return ciLint(rest, ctx);
    case "--help":
    case "-h":
    case "help":
    case undefined:
      return CI_HELP;
    default:
      return refuseSubcommand("ci", sub, CI_HELP);
  }
}
