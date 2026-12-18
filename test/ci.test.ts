import {
  readFileSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  chmodSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock the gl executor so no real glab/network is touched.
vi.mock("../src/gl.js", () => {
  const glApi = vi.fn();
  return {
    glApi,
    // `glApiList` is `glApi` plus GitLab's X-Total header. Delegate so the path
    // and rendering assertions below stay meaningful, and override it per-test
    // to exercise the total. Real header parsing is covered in gl.test.ts.
    glApiList: vi.fn(async (path: string, opts?: unknown) => ({
      data: (await glApi(path, opts)) ?? [],
      total: null,
    })),
    glRaw: vi.fn(),
    glApiResult: vi.fn(),
    projectId: (ctx?: { project: string }) =>
      ctx ? encodeURIComponent(ctx.project) : "{project}",
    scopeBase: (ctx?: { project?: string; group?: string }) =>
      ctx?.group
        ? `groups/${encodeURIComponent(ctx.group)}`
        : `projects/${encodeURIComponent(ctx?.project ?? "")}`,
    requireGroup: (ctx?: { group?: string }) => {
      if (!ctx?.group) throw new Error("no group");
      return encodeURIComponent(ctx.group);
    },
    requireProject: (ctx?: { project: string }) => {
      if (!ctx) throw new Error("no project");
      return encodeURIComponent(ctx.project);
    },
    errorBody: (result: { stderr: string; stdout: string }) =>
      [result.stderr, result.stdout].filter(Boolean).join("\n"),
  };
});

// Mock the delay so `ci watch` polls instantly instead of waiting real seconds.
vi.mock("../src/sleep.js", () => ({
  sleep: vi.fn().mockResolvedValue(undefined),
}));

import { ciCommand } from "../src/commands/ci.js";
import { glApi, glRaw, glApiResult } from "../src/gl.js";
import { LIST_ALL_MAX_ROWS } from "../src/paging.js";
import type { RepoContext } from "../src/context.js";

const glApiMock = glApi as unknown as ReturnType<typeof vi.fn>;
const glRawMock = glRaw as unknown as ReturnType<typeof vi.fn>;
const glApiResultMock = glApiResult as unknown as ReturnType<typeof vi.fn>;

/** A runner-list response for the stuck check: `n` online runners matched. */
const runners = (n: number) => ({
  stdout: JSON.stringify(Array.from({ length: n }, (_, i) => ({ id: i + 1 }))),
  stderr: "",
  exitCode: 0,
});
const ctx: RepoContext = {
  host: "gitlab.example.com",
  project: "group/project",
  source: "flag",
};
const PID = encodeURIComponent("group/project");
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

beforeEach(() => {
  glApiMock.mockReset();
  glRawMock.mockReset();
  // Default: a runner is available, so a pending job is queued, not stuck.
  glApiResultMock.mockReset();
  glApiResultMock.mockResolvedValue(runners(1));
  // `ci watch` signals a failed pipeline via process.exitCode; keep tests isolated.
  process.exitCode = 0;
});

afterEach(() => {
  process.exitCode = 0;
});

function pipeline(overrides: Record<string, unknown> = {}) {
  return {
    id: 12345,
    iid: 7,
    status: "failed",
    ref: "main",
    sha: "abcdef0123456789abcdef0123456789abcdef01",
    source: "push",
    web_url: "https://gitlab.example.com/group/project/-/pipelines/12345",
    created_at: "2026-06-20T00:00:00Z",
    updated_at: "2026-06-21T00:00:00Z",
    ...overrides,
  };
}

function job(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: "build",
    status: "success",
    stage: "build",
    allow_failure: false,
    web_url: "https://gitlab.example.com/group/project/-/jobs/1",
    ...overrides,
  };
}

// A mixed job set that exercises every branch of classifyJob.
function mixedJobs() {
  return [
    job({ id: 1, name: "compile", status: "success" }),
    job({ id: 2, name: "lint", status: "failed", allow_failure: false }),
    job({ id: 3, name: "flaky", status: "failed", allow_failure: true }),
    job({ id: 4, name: "deploy", status: "canceled" }),
    job({ id: 5, name: "test", status: "running" }),
    job({ id: 6, name: "package", status: "pending" }),
    job({ id: 7, name: "release", status: "manual" }),
    job({ id: 8, name: "docs", status: "skipped" }),
  ];
}

describe("ci list", () => {
  it("requests pipelines with default limit and renders a TOON list", async () => {
    glApiMock.mockResolvedValueOnce([pipeline(), pipeline({ id: 12346 })]);
    const out = await ciCommand(["list"], ctx);
    const path = glApiMock.mock.calls[0][0] as string;
    expect(path).toContain(`projects/${PID}/pipelines`);
    expect(path).toContain("per_page=20");
    expect(path).toContain("order_by=id");
    expect(out).toContain("count: 2");
    expect(out).toContain("pipelines[2]");
  });

  // Regression: `order_by=updated_at` 500s on projects with a huge pipelines
  // table (verified live against gitlab-org/gitlab), i.e. exactly the projects
  // with the most CI history. The sibling issue/mr list endpoints are NOT
  // affected and deliberately keep their own ordering.
  it("never orders pipelines by updated_at", async () => {
    glApiMock.mockResolvedValueOnce([pipeline()]);
    await ciCommand(["list"], ctx);
    const path = glApiMock.mock.calls[0][0] as string;
    expect(path).not.toContain("updated_at");
  });

  it("renders an 8-char short sha (custom slice)", async () => {
    glApiMock.mockResolvedValueOnce([pipeline()]);
    const out = await ciCommand(["list"], ctx);
    expect(out).toContain("abcdef01");
    expect(out).not.toContain("abcdef0123456789");
  });

  it("passes --ref and --status as query params", async () => {
    glApiMock.mockResolvedValueOnce([pipeline()]);
    await ciCommand(["list", "--ref", "feature-1", "--status", "failed"], ctx);
    const path = glApiMock.mock.calls[0][0] as string;
    expect(path).toContain("ref=feature-1");
    expect(path).toContain("status=failed");
  });

  it("gives a definitive empty state", async () => {
    glApiMock.mockResolvedValueOnce([]);
    const out = await ciCommand(["list"], ctx);
    expect(out).toContain("0 pipelines found");
  });

  it("falls back to default limit on non-numeric --limit", async () => {
    glApiMock.mockResolvedValueOnce([]);
    await ciCommand(["list", "--limit", "abc"], ctx);
    const path = glApiMock.mock.calls[0][0] as string;
    expect(path).toContain("per_page=20");
    expect(path).not.toContain("per_page=NaN");
  });
});

describe("ci bucketing / summary + verdict", () => {
  it("buckets a mixed job set exactly per the GetChecks contract", async () => {
    glApiMock.mockResolvedValueOnce(pipeline()); // pipeline
    glApiMock.mockResolvedValueOnce(mixedJobs()); // jobs
    const out = await ciCommand(["view", "12345"], ctx);
    // success + allow_failure failed => 2 passed
    // failed(not allowed) + canceled => 2 failed
    // running + pending => 2 running
    // manual + skipped => neutral (excluded from passed/failed/running)
    expect(out).toContain("checks: 2 passed, 2 failed, 2 running");
    expect(out).toContain("verdict: failing");
  });

  it("counts GitLab's other in-progress statuses (preparing/scheduled/waiting_for_resource) as running", async () => {
    glApiMock.mockResolvedValueOnce([
      job({ id: 1, status: "success" }),
      job({ id: 2, status: "preparing" }),
      job({ id: 3, status: "waiting_for_resource" }),
      job({ id: 4, status: "scheduled" }),
    ]);
    const out = await ciCommand(["jobs", "12345"], ctx);
    expect(out).toContain("checks: 1 passed, 0 failed, 3 running");
    expect(out).toContain("verdict: running");
  });

  it("verdict is passing when only passes (incl. allowed failures) and neutrals", async () => {
    glApiMock.mockResolvedValueOnce([
      job({ id: 1, status: "success" }),
      job({ id: 2, status: "failed", allow_failure: true }),
      job({ id: 3, status: "manual" }),
      job({ id: 4, status: "skipped" }),
    ]);
    const out = await ciCommand(["jobs", "12345"], ctx);
    expect(out).toContain("checks: 2 passed, 0 failed");
    expect(out).not.toContain("running");
    expect(out).toContain("verdict: passing");
  });

  it("verdict is running when no failures but some running and omits passed-only edge", async () => {
    glApiMock.mockResolvedValueOnce([
      job({ id: 1, status: "success" }),
      job({ id: 2, status: "running" }),
      job({ id: 3, status: "created" }),
    ]);
    const out = await ciCommand(["jobs", "12345"], ctx);
    expect(out).toContain("checks: 1 passed, 0 failed, 2 running");
    expect(out).toContain("verdict: running");
  });

  it("verdict is no jobs when only neutral jobs exist", async () => {
    glApiMock.mockResolvedValueOnce([
      job({ id: 1, status: "manual" }),
      job({ id: 2, status: "skipped" }),
    ]);
    const out = await ciCommand(["jobs", "12345"], ctx);
    expect(out).toContain("checks: 0 passed, 0 failed");
    expect(out).toContain("verdict: no jobs");
  });

  it("canceled counts as a failure", async () => {
    glApiMock.mockResolvedValueOnce([job({ id: 1, status: "canceled" })]);
    const out = await ciCommand(["jobs", "12345"], ctx);
    expect(out).toContain("checks: 0 passed, 1 failed");
    expect(out).toContain("verdict: failing");
  });
});

describe("ci stuck detection", () => {
  const pendingTagged = job({
    id: 7,
    name: "build",
    status: "pending",
    tag_list: ["docker"],
  });

  it("reports a pending job no runner carries the tags for, with the reason", async () => {
    glApiMock.mockResolvedValueOnce([pendingTagged]);
    glApiResultMock.mockResolvedValue(runners(0));
    const out = await ciCommand(["jobs", "12345"], ctx);
    expect(out).toContain("stuck[1]{id,name,reason}:");
    expect(out).toContain("no active runner matching tags [docker]");
    // The pipeline has not finished, so the pre-existing verdict is unchanged:
    // the stuck signal is purely additive for existing consumers.
    expect(out).toContain("verdict: running");
  });

  it("asks GitLab for online, unpaused runners carrying every one of the job's tags", async () => {
    glApiMock.mockResolvedValueOnce([
      job({ id: 7, status: "pending", tag_list: ["ubuntu", "docker"] }),
    ]);
    glApiResultMock.mockResolvedValue(runners(0));
    await ciCommand(["jobs", "12345"], ctx);
    const path = glApiResultMock.mock.calls[0][0] as string;
    expect(path).toContain(`projects/${PID}/runners?`);
    expect(path).toContain("status=online");
    expect(path).toContain("paused=false");
    expect(path).toContain("tag_list=docker%2Cubuntu");
  });

  it("stays silent when a matching runner exists (queued, not stuck)", async () => {
    glApiMock.mockResolvedValueOnce([pendingTagged]);
    glApiResultMock.mockResolvedValue(runners(1));
    const out = await ciCommand(["jobs", "12345"], ctx);
    expect(out).not.toContain("stuck");
    expect(out).toContain("verdict: running");
  });

  it("costs no runner lookup when nothing is pending", async () => {
    glApiMock.mockResolvedValueOnce([job({ id: 1, status: "running" })]);
    const out = await ciCommand(["jobs", "12345"], ctx);
    expect(glApiResultMock).not.toHaveBeenCalled();
    expect(out).not.toContain("stuck");
  });

  it("says unavailable rather than claiming stuck when the runner list cannot be read", async () => {
    glApiMock.mockResolvedValueOnce([pendingTagged]);
    glApiResultMock.mockResolvedValue({
      stdout: '{"message":"403 Forbidden"}',
      stderr: "",
      exitCode: 1,
    });
    const out = await ciCommand(["jobs", "12345"], ctx);
    expect(out).toContain("stuck: unavailable -");
    expect(out).not.toContain("stuck[");
  });

  it("names the untagged case separately", async () => {
    glApiMock.mockResolvedValueOnce([
      job({ id: 7, status: "pending", tag_list: [] }),
    ]);
    glApiResultMock.mockResolvedValue(runners(0));
    const out = await ciCommand(["jobs", "12345"], ctx);
    expect(out).toContain("no active runner available");
    expect(glApiResultMock.mock.calls[0][0]).not.toContain("tag_list");
  });

  it("looks a shared tag set up once across several pending jobs", async () => {
    glApiMock.mockResolvedValueOnce([
      job({ id: 7, name: "build", status: "pending", tag_list: ["docker"] }),
      job({ id: 8, name: "test", status: "pending", tag_list: ["docker"] }),
    ]);
    glApiResultMock.mockResolvedValue(runners(0));
    const out = await ciCommand(["jobs", "12345"], ctx);
    expect(glApiResultMock).toHaveBeenCalledTimes(1);
    expect(out).toContain("stuck[2]{id,name,reason}:");
  });
});

describe("ci view", () => {
  it("fetches the pipeline and its jobs and renders detail + jobs list", async () => {
    glApiMock.mockResolvedValueOnce(pipeline());
    glApiMock.mockResolvedValueOnce([job(), job({ id: 2, name: "test" })]);
    const out = await ciCommand(["view", "12345"], ctx);
    expect(glApiMock.mock.calls[0][0]).toBe(`projects/${PID}/pipelines/12345`);
    expect(glApiMock.mock.calls[1][0]).toBe(
      `projects/${PID}/pipelines/12345/jobs?per_page=100`,
    );
    expect(out).toContain("pipeline");
    expect(out).toContain("jobs[2]");
    expect(out).toContain("bucket");
  });
});

describe("ci status", () => {
  it("--mr uses head_pipeline when present", async () => {
    glApiMock.mockResolvedValueOnce({
      head_pipeline: {
        id: 999,
        status: "running",
        ref: "main",
        sha: "x",
        web_url: "u",
      },
    });
    glApiMock.mockResolvedValueOnce([job({ status: "running" })]);
    const out = await ciCommand(["status", "--mr", "42"], ctx);
    expect(glApiMock.mock.calls[0][0]).toBe(
      `projects/${PID}/merge_requests/42`,
    );
    expect(glApiMock.mock.calls[1][0]).toBe(
      `projects/${PID}/pipelines/999/jobs?per_page=100`,
    );
    expect(out).toContain("verdict: running");
  });

  it("--mr falls back to /pipelines when head_pipeline is null", async () => {
    glApiMock.mockResolvedValueOnce({ head_pipeline: null });
    glApiMock.mockResolvedValueOnce([pipeline({ id: 555 })]);
    glApiMock.mockResolvedValueOnce([job({ status: "success" })]);
    const out = await ciCommand(["status", "--mr", "42"], ctx);
    expect(glApiMock.mock.calls[1][0]).toBe(
      `projects/${PID}/merge_requests/42/pipelines`,
    );
    expect(glApiMock.mock.calls[2][0]).toBe(
      `projects/${PID}/pipelines/555/jobs?per_page=100`,
    );
    expect(out).toContain("verdict: passing");
  });

  it("--branch uses ref + per_page=1 then fetches jobs", async () => {
    glApiMock.mockResolvedValueOnce([pipeline({ id: 777 })]);
    glApiMock.mockResolvedValueOnce([job({ status: "success" })]);
    await ciCommand(["status", "--branch", "feature-1"], ctx);
    const path = glApiMock.mock.calls[0][0] as string;
    expect(path).toContain("ref=feature-1");
    expect(path).toContain("per_page=1");
    expect(glApiMock.mock.calls[1][0]).toBe(
      `projects/${PID}/pipelines/777/jobs?per_page=100`,
    );
  });

  it("--branch gives a definitive empty state when no pipeline", async () => {
    glApiMock.mockResolvedValueOnce([]);
    const out = await ciCommand(["status", "--branch", "ghost"], ctx);
    expect(out).toContain("no pipeline found for branch ghost");
  });

  it("throws when neither --mr nor --branch is given", async () => {
    await expect(ciCommand(["status"], ctx)).rejects.toThrow(/--mr|--branch/);
  });
});

describe("ci watch", () => {
  it("blocks through running polls, returns on a terminal state, exits 0 on success", async () => {
    glApiMock
      .mockResolvedValueOnce(pipeline({ status: "running" })) // poll 1
      .mockResolvedValueOnce(pipeline({ status: "running" })) // poll 2
      .mockResolvedValueOnce(pipeline({ status: "success" })) // poll 3: terminal
      .mockResolvedValueOnce([job({ status: "success" })]); // final jobs
    const out = await ciCommand(["watch", "12345"], ctx);

    // Polled the pipeline 3 times, then fetched jobs once.
    expect(glApiMock.mock.calls.length).toBe(4);
    expect(glApiMock.mock.calls[0][0]).toBe(`projects/${PID}/pipelines/12345`);
    expect(glApiMock.mock.calls[3][0]).toBe(
      `projects/${PID}/pipelines/12345/jobs?per_page=100`,
    );
    expect(out).toContain("status: success");
    expect(out).toContain("verdict: passing");
    expect(process.exitCode).toBe(0);
  });

  it("returns immediately when the pipeline is already terminal", async () => {
    glApiMock
      .mockResolvedValueOnce(pipeline({ status: "failed" }))
      .mockResolvedValueOnce([job({ status: "failed", allow_failure: false })]);
    const out = await ciCommand(["watch", "12345"], ctx);
    expect(glApiMock.mock.calls.length).toBe(2);
    expect(out).toContain("verdict: failing");
    expect(process.exitCode).toBe(1);
  });

  it("exit code follows the pipeline status, not the job verdict", async () => {
    // A canceled pipeline whose recorded jobs all passed still exits non-zero.
    glApiMock
      .mockResolvedValueOnce(pipeline({ status: "canceled" }))
      .mockResolvedValueOnce([job({ status: "success" })]);
    const out = await ciCommand(["watch", "12345"], ctx);
    expect(out).toContain("verdict: passing");
    expect(process.exitCode).toBe(1);
  });

  it("times out after the bounded number of polls and never spins forever", async () => {
    // interval 5s / timeout 10s => at most 2 polls, both still running.
    glApiMock
      .mockResolvedValueOnce(pipeline({ status: "running" }))
      .mockResolvedValueOnce(pipeline({ status: "running" }));
    await expect(
      ciCommand(["watch", "12345", "--interval", "5", "--timeout", "10"], ctx),
    ).rejects.toThrow(/Timed out/);
    expect(glApiMock.mock.calls.length).toBe(2);
  });
});

describe("ci jobs", () => {
  it("GETs the pipeline jobs and renders summary + list", async () => {
    glApiMock.mockResolvedValueOnce([job(), job({ id: 2 })]);
    const out = await ciCommand(["jobs", "12345"], ctx);
    expect(glApiMock.mock.calls[0][0]).toBe(
      `projects/${PID}/pipelines/12345/jobs?per_page=100`,
    );
    expect(out).toContain("jobs[2]");
    expect(out).toContain("checks:");
  });

  // Regression: the jobs endpoint pages at 20 by default, so a 20-row answer
  // read as the whole pipeline and every later job (and its verdict) vanished.
  it("walks every page so jobs past the first 20 are listed and counted", async () => {
    const many = Array.from({ length: 137 }, (_, i) =>
      job({ id: i + 1, name: `job-${i + 1}` }),
    );
    many[136] = job({ id: 137, name: "job-137", status: "failed" });
    glApiMock.mockResolvedValueOnce(many.slice(0, 100));
    glApiMock.mockResolvedValueOnce(many.slice(100));
    const out = await ciCommand(["jobs", "12345"], ctx);
    expect(glApiMock.mock.calls.map((c) => c[0])).toEqual([
      `projects/${PID}/pipelines/12345/jobs?per_page=100`,
      `projects/${PID}/pipelines/12345/jobs?per_page=100&page=2`,
    ]);
    expect(out).toContain("jobs[137]");
    expect(out).toContain("job-137");
    expect(out).toContain("checks: 136 passed, 1 failed");
    expect(out).toContain("verdict: failing");
  });

  // The walk must stop at the cap rather than fetch every page and drop the
  // rest: a pipeline's whole jobs body could pass the output buffer first.
  it("stops the walk at the row cap and says the counts are floors", async () => {
    const page = Array.from({ length: 100 }, (_, i) => job({ id: i + 1 }));
    glApiMock.mockResolvedValue(page);
    const out = await ciCommand(["jobs", "12345"], ctx);
    expect(glApiMock).toHaveBeenCalledTimes(LIST_ALL_MAX_ROWS / 100 + 1);
    expect(out).toContain(`jobs[${LIST_ALL_MAX_ROWS}]`);
    expect(out).toContain(
      `truncated: jobs (hit the ${LIST_ALL_MAX_ROWS}-row cap; counts above are floors)`,
    );
  });

  it("ci view lists every job through the same page walk", async () => {
    glApiMock.mockResolvedValueOnce(pipeline());
    glApiMock.mockResolvedValueOnce(
      Array.from({ length: 45 }, (_, i) => job({ id: i + 1 })),
    );
    const out = await ciCommand(["view", "12345"], ctx);
    expect(glApiMock.mock.calls[1][0]).toBe(
      `projects/${PID}/pipelines/12345/jobs?per_page=100`,
    );
    expect(out).toContain("jobs[45]");
    expect(out).not.toContain("truncated");
  });
});

describe("ci log", () => {
  it("tails the last 20000 chars by default and flags truncation", async () => {
    const big = "a".repeat(25000) + "TAIL_END";
    glRawMock.mockResolvedValueOnce(big);
    const out = await ciCommand(["log", "67890"], ctx);
    expect(glRawMock.mock.calls[0][0]).toBe(`projects/${PID}/jobs/67890/trace`);
    expect(out).toContain("truncated: true");
    expect(out).toContain(`original_length: ${big.length}`);
    expect(out).toContain("TAIL_END");
    expect(out).toContain("--full");
  });

  it("--full returns the entire trace, untruncated", async () => {
    const big = "b".repeat(25000);
    glRawMock.mockResolvedValueOnce(big);
    const out = await ciCommand(["log", "67890", "--full"], ctx);
    expect(out).toContain("truncated: false");
    expect(out).not.toContain("original_length");
  });

  it("does not truncate short logs", async () => {
    glRawMock.mockResolvedValueOnce("short log");
    const out = await ciCommand(["log", "67890"], ctx);
    expect(out).toContain("truncated: false");
    expect(out).toContain("short log");
  });

  // Regression: the trace used to render as one quoted TOON value with every
  // newline escaped, so it could be neither read nor grepped line by line.
  // The fixture is a trimmed real trace from a runner with timestamps on: the
  // 32-char `<time> <stream><O|E><+| >` prefix, colour codes, `\r\e[0K` after
  // each section marker, and a curl progress meter redrawn with bare `\r`.
  it("prints a real trace as plain text lines under the job_log header", async () => {
    const raw = readFileSync(
      join(FIXTURES, "ci-trace-timestamped.txt"),
      "utf-8",
    );
    // Guard the fixture itself: each feature the printed lines rely on.
    expect(raw).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]{15}Z \d\d[OE][ +]/);
    // eslint-disable-next-line no-control-regex -- the trace's ANSI escapes are what is being checked
    expect(raw).toMatch(/section_start:\d+:\w+\r\u001B\[0K\n/);
    expect(raw).toContain("\u001B[36;1m");
    // eslint-disable-next-line no-control-regex -- the trace's ANSI escapes are what is being checked
    expect(raw).toMatch(/\r(?!\n|\u001B\[0K)/);
    glRawMock.mockResolvedValueOnce(raw);
    const out = await ciCommand(["log", "67890"], ctx);
    expect(out).toBe(
      [
        "job_log:",
        "  job: 67890",
        "  truncated: false",
        "log[13]:",
        "  2026-09-30T10:41:01.646455Z 00O Running with gitlab-runner 19.3.2 (23a5dafc)",
        "  2026-09-30T10:41:01.646848Z 00O section_start:1790764861:prepare_executor",
        '  2026-09-30T10:41:01.646855Z 00O+Preparing the "docker-autoscaler" executor',
        "  2026-09-30T10:41:12.049131Z 00O section_end:1790764872:get_sources",
        "  2026-09-30T10:41:12.050813Z 00O+section_start:1790764872:step_script",
        '  2026-09-30T10:41:12.050826Z 00O+Executing "step_script" stage of the job script',
        "  2026-09-30T10:41:30.838072Z 01E #9 0.297   % Total    % Received % Xferd  Average Speed   Time    Time     Time  Current",
        "    0     0    0     0    0     0      0      0 --:--:-- --:--:-- --:--:--     0",
        "    8  171M    8 14.9M    0     0  30.5M      0  0:00:05 --:--:--  0:00:05 30.5M",
        "  100  171M  100  171M    0     0  54.9M      0  0:00:03  0:00:03 --:--:-- 54.9M",
        "  2026-09-30T10:41:47.672254Z 00O section_end:1790764907:step_script",
        "  2026-09-30T10:41:48.519961Z 00O section_end:1790764908:cleanup_file_variables",
        "  2026-09-30T10:41:48.537152Z 00O Job succeeded",
      ].join("\n"),
    );
  });

  // Regression: only CRLF was handled, so a meter's every redraw printed run
  // together on one line. A terminal shows the last one, and so does this.
  it("keeps only what a terminal shows of a line redrawn with bare carriage returns", async () => {
    glRawMock.mockResolvedValueOnce(
      "(Reading database ... \r(Reading database ... 50%\r(Reading database ... 100%\r\n" +
        "done\r\n" +
        "trailing redraw\r\r\n",
    );
    const out = await ciCommand(["log", "67890"], ctx);
    expect(out).toContain(
      "log[3]:\n  (Reading database ... 100%\n  done\n  trailing redraw",
    );
    expect(out).not.toContain("\r");
  });

  it("starts a truncated tail on a whole line", async () => {
    const trace = "a".repeat(25000) + "\nlast but one\nlast\n";
    glRawMock.mockResolvedValueOnce(trace);
    const out = await ciCommand(["log", "67890"], ctx);
    // The tail begins inside the run of a's; that fragment is dropped.
    expect(out).toContain("log[2]:\n  last but one\n  last");
    expect(out).toContain(`original_length: ${trace.length}`);
    expect(out).toContain("Output shows the last 18 of");
  });

  it("renders an empty trace as an empty log block", async () => {
    glRawMock.mockResolvedValueOnce("");
    const out = await ciCommand(["log", "67890"], ctx);
    expect(out).toContain("truncated: false");
    expect(out).toContain("log[0]:");
  });
});

describe("ci retry", () => {
  it("POSTs to /retry and renders pipeline id + status", async () => {
    glApiMock.mockResolvedValueOnce(pipeline({ id: 12345, status: "running" }));
    const out = await ciCommand(["retry", "12345"], ctx);
    expect(glApiMock.mock.calls[0][0]).toBe(
      `projects/${PID}/pipelines/12345/retry`,
    );
    expect(glApiMock.mock.calls[0][1].method).toBe("POST");
    expect(out).toContain("id: 12345");
    expect(out).toContain("status: running");
  });
});

describe("ci cancel", () => {
  it("POSTs cancel for a running pipeline and reports the returned status", async () => {
    glApiMock
      .mockResolvedValueOnce({ id: 12345, status: "running" })
      .mockResolvedValueOnce({ id: 12345, status: "canceled" });
    const out = await ciCommand(["cancel", "12345"], ctx);
    expect(glApiMock.mock.calls[0][0]).toBe(`projects/${PID}/pipelines/12345`);
    const [path, opts] = glApiMock.mock.calls[1];
    expect(path).toBe(`projects/${PID}/pipelines/12345/cancel`);
    expect(opts.method).toBe("POST");
    expect(out).toContain("canceled:");
    expect(out).toContain("canceled");
  });

  it("is a no-op on a pipeline that already finished", async () => {
    glApiMock.mockResolvedValueOnce({ id: 12345, status: "success" });
    const out = await ciCommand(["cancel", "12345"], ctx);
    expect(glApiMock).toHaveBeenCalledTimes(1); // no POST
    expect(out).toContain("already: true");
    // Reports the real status, not a fabricated "canceled".
    expect(out).toContain("success");
  });

  it("treats an unknown status as terminal rather than cancelling blindly", async () => {
    glApiMock.mockResolvedValueOnce({ id: 1, status: "some_future_status" });
    const out = await ciCommand(["cancel", "1"], ctx);
    expect(glApiMock).toHaveBeenCalledTimes(1);
    expect(out).toContain("already: true");
  });
});

describe("ci run", () => {
  /** The JSON payload a ci run call sent (variables need a real array). */
  function sentPayload(call: number) {
    const opts = glApiMock.mock.calls[call][1];
    expect(opts.body.contentType).toBe("application/json");
    expect(opts.rawFields).toBeUndefined();
    return JSON.parse(opts.body.content);
  }

  it("POSTs a pipeline on the given ref", async () => {
    glApiMock.mockResolvedValueOnce({
      id: 999,
      ref: "main",
      status: "created",
      web_url: "https://gitlab.example.com/group/project/-/pipelines/999",
    });
    const out = await ciCommand(["run", "--ref", "main"], ctx);
    const [path, opts] = glApiMock.mock.calls[0];
    expect(path).toBe(`projects/${PID}/pipeline`);
    expect(opts.method).toBe("POST");
    expect(sentPayload(0)).toEqual({ ref: "main" });
    expect(out).toContain("created:");
    expect(out).toContain("999");
  });

  it("sends --field variables as an array of key/value objects", async () => {
    glApiMock.mockResolvedValueOnce({ id: 1, ref: "main", status: "created" });
    await ciCommand(
      ["run", "--ref", "main", "--field", "A=1", "--field", "B=2"],
      ctx,
    );
    expect(sentPayload(0)).toEqual({
      ref: "main",
      variables: [
        { key: "A", value: "1" },
        { key: "B", value: "2" },
      ],
    });
  });

  it("keeps '=' inside a --field value", async () => {
    glApiMock.mockResolvedValueOnce({ id: 1, ref: "main", status: "created" });
    await ciCommand(["run", "--ref", "main", "--field", "URL=a=b"], ctx);
    expect(sentPayload(0).variables).toEqual([{ key: "URL", value: "a=b" }]);
  });

  it("rejects a --field that is not KEY=value", async () => {
    await expect(
      ciCommand(["run", "--ref", "main", "--field", "NOPE"], ctx),
    ).rejects.toThrow("--field must be KEY=value");
    expect(glApiMock).not.toHaveBeenCalled();
  });

  it("defaults --ref to the project's default branch", async () => {
    glApiMock
      .mockResolvedValueOnce({ default_branch: "trunk" })
      .mockResolvedValueOnce({ id: 2, ref: "trunk", status: "created" });
    await ciCommand(["run"], ctx);
    expect(sentPayload(1)).toEqual({ ref: "trunk" });
  });
});

describe("ci router", () => {
  it("returns help for no subcommand", async () => {
    const out = await ciCommand([], ctx);
    expect(out).toContain("usage: glab-axi ci");
  });

  it("errors on unknown subcommand", async () => {
    await expect(ciCommand(["bogus"], ctx)).rejects.toThrow(
      "Unknown ci subcommand",
    );
  });
});

describe("ci log token efficiency (AXI clause 1)", () => {
  // GitLab wraps trace lines in colour codes and `\e[0K` section markers.
  const ESC = "\u001B";

  it("strips the ANSI escapes GitLab traces are dense with", async () => {
    glRawMock.mockResolvedValueOnce(
      `${ESC}[0KRunning with gitlab-runner${ESC}[0;m\n` +
        `${ESC}[31;1mERROR: Job failed: exit code 3${ESC}[0;m\n`,
    );
    const out = await ciCommand(["log", "48021"], ctx);
    expect(out).toContain("ERROR: Job failed: exit code 3");
    expect(out).toContain("Running with gitlab-runner");
    expect(out).not.toContain(ESC);
    expect(out).not.toContain("[0K");
    expect(out).not.toContain("31;1m");
  });

  it("spills a truncated trace to a file and points the agent at it to grep", async () => {
    const trace = `${ESC}[0K` + "x".repeat(30000) + "\nboom\n";
    glRawMock.mockResolvedValueOnce(trace);
    const out = await ciCommand(["log", "48021"], ctx);

    expect(out).toContain("truncated: true");
    const match = out.match(/full_log: (\S+)/);
    expect(match).not.toBeNull();

    // The path is only worth printing if the file is really there holding the
    // whole trace - stripped, so a grep of it matches what the agent was shown.
    const spilled = readFileSync(match![1], "utf-8");
    expect(spilled).not.toContain(ESC);
    expect(spilled).toContain("boom");
    expect(spilled.length).toBe(30000 + "\nboom\n".length);

    expect(out).toContain("grep it for earlier context");
  });

  it("reuses one stable spill file across repeat calls for the same job", async () => {
    const trace = `${ESC}[0K` + "x".repeat(30000) + "\nfirst\n";
    glRawMock.mockResolvedValueOnce(trace);
    const out1 = await ciCommand(["log", "48099"], ctx);
    const path1 = out1.match(/full_log: (\S+)/)?.[1];
    expect(path1).toBeDefined();

    const dir = dirname(path1!);
    const before = readdirSync(dir);

    const trace2 = `${ESC}[0K` + "x".repeat(30000) + "\nsecond\n";
    glRawMock.mockResolvedValueOnce(trace2);
    const out2 = await ciCommand(["log", "48099"], ctx);
    const path2 = out2.match(/full_log: (\S+)/)?.[1];

    // Same job, same path, same directory - no new mkdtemp dir was minted.
    expect(path2).toBe(path1);
    expect(readdirSync(dir)).toEqual(before);
    expect(readFileSync(path2!, "utf-8")).toContain("second");
  });

  it("spills the same carriage-return-resolved text it prints", async () => {
    const trace =
      "section_start:1:x\r\n" + "y".repeat(25000) + "\n10%\r100%\nend\n";
    glRawMock.mockResolvedValueOnce(trace);
    const out = await ciCommand(["log", "48400"], ctx);
    const spilled = readFileSync(out.match(/full_log: (\S+)/)![1], "utf-8");
    expect(spilled).toBe(
      "section_start:1:x\n" + "y".repeat(25000) + "\n100%\nend\n",
    );
    expect(out).toContain(`original_length: ${spilled.length}`);
    expect(out).toContain("  100%\n  end");
  });

  it("measures the log it actually shows, not the raw ANSI byte count", async () => {
    glRawMock.mockResolvedValueOnce(`${ESC}[0K` + "x".repeat(25000));
    const out = await ciCommand(["log", "48021"], ctx);
    expect(out).toContain("original_length: 25000");
  });

  it("falls back to a fresh temp dir when the stable spill dir is group/other-writable", async () => {
    const stableDir = join(tmpdir(), "glab-axi-logs");
    mkdirSync(stableDir, { recursive: true });
    chmodSync(stableDir, 0o777);
    try {
      const trace = `${ESC}[0K` + "x".repeat(30000) + "\nboom\n";
      glRawMock.mockResolvedValueOnce(trace);
      const out = await ciCommand(["log", "48200"], ctx);
      const match = out.match(/full_log: (\S+)/);
      expect(match).not.toBeNull();
      // Refuses to write through the unsafe pre-existing dir; falls back to a
      // fresh mkdtemp dir instead, same as the pre-planted-symlink case.
      expect(dirname(match![1])).not.toBe(stableDir);
    } finally {
      chmodSync(stableDir, 0o700);
    }
  });

  it("refuses to write through a pre-planted symlink at the stable spill dir path", async () => {
    const stableDir = join(tmpdir(), "glab-axi-logs");
    rmSync(stableDir, { recursive: true, force: true });
    const decoyDir = mkdtempSync(join(tmpdir(), "glab-axi-decoy-"));
    symlinkSync(decoyDir, stableDir);
    try {
      const trace = `${ESC}[0K` + "x".repeat(30000) + "\nboom\n";
      glRawMock.mockResolvedValueOnce(trace);
      const out = await ciCommand(["log", "48300"], ctx);
      const match = out.match(/full_log: (\S+)/);
      expect(match).not.toBeNull();
      // Falls back to a fresh mkdtemp dir instead of following the symlink and
      // writing the trace into the decoy directory it points at.
      expect(dirname(match![1])).not.toBe(decoyDir);
      expect(readdirSync(decoyDir)).toEqual([]);
    } finally {
      rmSync(stableDir, { recursive: true, force: true });
      rmSync(decoyDir, { recursive: true, force: true });
    }
  });

  it("leaves a short log untruncated with no spill file", async () => {
    glRawMock.mockResolvedValueOnce("all good\n");
    const out = await ciCommand(["log", "48021"], ctx);
    expect(out).toContain("truncated: false");
    expect(out).not.toContain("full_log");
  });
});

describe("ci lint", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "glab-axi-lint-test-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Write a config file and return its path. */
  function config(content: string, name = ".gitlab-ci.yml"): string {
    const p = join(dir, name);
    writeFileSync(p, content);
    return p;
  }

  it("reports valid: yes and sends the config as a JSON body to ci/lint", async () => {
    glApiMock.mockResolvedValueOnce({ valid: true, errors: [], warnings: [] });
    const path = config("build:\n  script: echo hi\n");
    const out = await ciCommand(["lint", path], ctx);
    expect(out).toContain("valid: yes");
    expect(out).toContain("-R gitlab.example.com/group/project");
    // Posts to the project's ci/lint endpoint...
    const [callPath, opts] = glApiMock.mock.calls[0];
    expect(callPath).toContain(`projects/${PID}/ci/lint`);
    expect(opts.method).toBe("POST");
    // ...with the file content as a JSON request body (not -f/-F form fields).
    expect(opts.body.contentType).toBe("application/json");
    const body = JSON.parse(opts.body.content);
    expect(body.content).toContain("script: echo hi");
    expect(body).not.toHaveProperty("dry_run");
    expect(process.exitCode).toBe(0);
  });

  it("enables dry-run pipeline simulation when validating on a ref", async () => {
    glApiMock.mockResolvedValueOnce({ valid: true, errors: [], warnings: [] });
    const path = config("build:\n  script: echo hi\n");
    await ciCommand(["lint", path, "--ref", "feature"], ctx);
    expect(JSON.parse(glApiMock.mock.calls[0][1].body.content)).toMatchObject({
      ref: "feature",
      dry_run: true,
    });
  });

  it("reports valid: no with the errors and exits non-zero", async () => {
    glApiMock.mockResolvedValueOnce({
      valid: false,
      errors: ["jobs:build config contains unknown keys: bogus"],
      warnings: [],
    });
    const path = config("build:\n  bogus: true\n", "release candidate.yml");
    const out = await ciCommand(["lint", path, "--ref", "release"], ctx);
    expect(out).toContain("valid: no");
    expect(out).toContain("unknown keys");
    expect(out).toContain("-R gitlab.example.com/group/project");
    expect(out).toContain(`glab-axi ci lint '${path}' --ref 'release'`);
    expect(process.exitCode).toBe(1);
  });

  it("prints the merged YAML only with --merged", async () => {
    glApiMock.mockResolvedValue({
      valid: true,
      errors: [],
      warnings: [],
      merged_yaml: "---\nbuild:\n  script: echo hi\n",
    });
    const path = config("build:\n  script: echo hi\n");
    const plain = await ciCommand(["lint", path], ctx);
    expect(plain).not.toContain("merged_yaml");
    const merged = await ciCommand(["lint", path, "--merged"], ctx);
    expect(merged).toContain("merged_yaml");
    expect(
      JSON.parse(glApiMock.mock.calls[0][1].body.content),
    ).not.toHaveProperty("include_merged_yaml");
    expect(JSON.parse(glApiMock.mock.calls[1][1].body.content)).toMatchObject({
      include_merged_yaml: true,
    });
  });

  it("defaults the path to .gitlab-ci.yml and errors clearly when it is missing", async () => {
    // No file at the default path in this temp dir - resolve against dir/cwd.
    await expect(
      ciCommand(["lint", join(dir, "nope.yml")], ctx),
    ).rejects.toThrow(/CI config not found/);
  });
});

describe("ci list --sha", () => {
  it("narrows the pipelines to one commit", async () => {
    glApiMock.mockResolvedValueOnce([pipeline()]);
    await ciCommand(["list", "--sha", "abcdef0123"], ctx);
    expect(glApiMock.mock.calls[0][0]).toContain("sha=abcdef0123");
  });
});

describe("ci jobs --name", () => {
  it("lists and counts only the jobs with that name", async () => {
    glApiMock.mockResolvedValueOnce([
      job({ id: 1, name: "build" }),
      job({ id: 2, name: "deploy", status: "manual" }),
    ]);
    const out = await ciCommand(["jobs", "12345", "--name", "deploy"], ctx);
    expect(out).not.toContain("verdict:");
    expect(out).toContain("jobs[1]");
    expect(out).toContain("2,deploy,manual");
    expect(out).not.toContain("1,build");
  });

  it("says plainly when no job has that name", async () => {
    glApiMock.mockResolvedValueOnce([job({ name: "build" })]);
    const out = await ciCommand(["jobs", "12345", "--name", "deploy"], ctx);
    expect(out).toContain("jobs: no job named deploy in pipeline 12345");
    expect(out).toContain(
      "glab-axi ci jobs 12345 -R gitlab.example.com/group/project",
    );
  });
});

describe("ci job", () => {
  it("renders one job with its pipeline and timing", async () => {
    glApiMock.mockResolvedValueOnce(
      job({
        id: 67890,
        name: "deploy",
        status: "failed",
        stage: "release",
        ref: "main",
        pipeline: { id: 12345 },
        failure_reason: "script_failure",
        duration: 41.6,
      }),
    );
    const out = await ciCommand(["job", "67890"], ctx);
    expect(glApiMock.mock.calls[0][0]).toBe(`projects/${PID}/jobs/67890`);
    expect(out).toContain("pipeline: 12345");
    expect(out).toContain("failure_reason: script_failure");
    expect(out).toContain("duration: 42s");
    expect(out).toContain("glab-axi ci log 67890");
  });

  it("points a manual job at ci play, and says it has not started", async () => {
    glApiMock.mockResolvedValueOnce(
      job({ id: 5, status: "manual", started_at: null, finished_at: null }),
    );
    const out = await ciCommand(["job", "5"], ctx);
    expect(out).toContain("glab-axi ci play 5");
    expect(out).toContain("started: not started");
    expect(out).toContain("finished: not finished");
  });
});

describe("ci play", () => {
  it("plays a manual job and reports the job the server returned", async () => {
    glApiMock.mockResolvedValueOnce(job({ id: 5, status: "manual" })); // GET
    glApiMock.mockResolvedValueOnce(
      job({ id: 5, status: "pending", web_url: "https://x/-/jobs/5" }),
    );
    const out = await ciCommand(["play", "5"], ctx);
    expect(glApiMock.mock.calls[1][0]).toBe(`projects/${PID}/jobs/5/play`);
    expect(glApiMock.mock.calls[1][1].method).toBe("POST");
    expect(out).toContain("played:");
    expect(out).toContain("status: pending");
    expect(out).toContain("glab-axi ci watch --job 5");
  });

  it("is a no-op on a job that already started", async () => {
    glApiMock.mockResolvedValueOnce(job({ id: 5, status: "running" }));
    const out = await ciCommand(["play", "5"], ctx);
    expect(out).toContain("already: true");
    expect(out).toContain("status: running");
    expect(glApiMock).toHaveBeenCalledTimes(1);
  });

  it("refuses a job still waiting on earlier stages, and says how to wait", async () => {
    glApiMock.mockResolvedValueOnce(job({ id: 5, status: "created" }));
    await expect(ciCommand(["play", "5"], ctx)).rejects.toMatchObject({
      message: "Job 5 is created, not waiting for a manual play",
      suggestions: [expect.stringContaining("glab-axi ci watch --job 5")],
    });
    expect(glApiMock).toHaveBeenCalledTimes(1);
  });
});

describe("ci watch --job", () => {
  it("polls the job until it finishes and exits non-zero on failure", async () => {
    glApiMock
      .mockResolvedValueOnce(job({ id: 5, status: "pending" }))
      .mockResolvedValueOnce(job({ id: 5, status: "running" }))
      .mockResolvedValueOnce(job({ id: 5, status: "failed" }));
    const out = await ciCommand(["watch", "--job", "5"], ctx);
    expect(glApiMock).toHaveBeenCalledTimes(3);
    expect(glApiMock.mock.calls[0][0]).toBe(`projects/${PID}/jobs/5`);
    expect(out).toContain("status: failed");
    expect(out).toContain("glab-axi ci log 5");
    expect(process.exitCode).toBe(1);
  });

  it("stops at a manual job, which will not start on its own", async () => {
    glApiMock.mockResolvedValueOnce(job({ id: 5, status: "manual" }));
    const out = await ciCommand(["watch", "--job", "5"], ctx);
    expect(glApiMock).toHaveBeenCalledTimes(1);
    expect(out).toContain("glab-axi ci play 5");
  });

  it("exits 0 when the job succeeds", async () => {
    glApiMock.mockResolvedValueOnce(job({ id: 5, status: "success" }));
    await ciCommand(["watch", "--job", "5"], ctx);
    expect(process.exitCode).toBe(0);
  });

  it("times out after the bounded number of polls", async () => {
    glApiMock.mockResolvedValue(job({ id: 5, status: "running" }));
    await expect(
      ciCommand(
        ["watch", "--job", "5", "--interval", "10", "--timeout", "30"],
        ctx,
      ),
    ).rejects.toThrow("Timed out after ~30s waiting for job 5 to finish");
    expect(glApiMock).toHaveBeenCalledTimes(3);
  });

  it("refuses a pipeline id and --job together", async () => {
    await expect(
      ciCommand(["watch", "12345", "--job", "5"], ctx),
    ).rejects.toThrow("Pass either a pipeline id or --job <job-id>, not both");
  });
});
