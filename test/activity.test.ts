import { describe, it, expect, vi, beforeEach } from "vitest";

// Each query as one URL, so a test reads it the way the server receives it.
const paginate = vi.hoisted(() => vi.fn());
vi.mock("../src/paging.js", () => ({
  listAll: vi.fn(async (path: string, params: URLSearchParams) =>
    paginate(`${path}?${params.toString()}`),
  ),
  LIST_ALL_MAX_ROWS: 5000,
}));

vi.mock("../src/gl.js", () => {
  return {
    projectId: (ctx?: { project: string }) =>
      ctx ? encodeURIComponent(ctx.project) : "{project}",
    requireProject: (ctx?: { project?: string }) => {
      if (!ctx?.project) throw new Error("no project");
      return encodeURIComponent(ctx.project);
    },
    scopeBase: (ctx?: { project?: string; group?: string }) => {
      if (ctx?.group) return `groups/${encodeURIComponent(ctx.group)}`;
      if (!ctx?.project) throw new Error("no project");
      return `projects/${encodeURIComponent(ctx.project)}`;
    },
  };
});

import {
  activityCommand,
  foldBulkUpdates,
  subtractByIid,
  tagsWithoutRelease,
} from "../src/commands/activity.js";
import type { RepoContext } from "../src/context.js";

const ctx: RepoContext = {
  host: "gitlab.example.com",
  project: "group/project",
  source: "git",
};
const PID = encodeURIComponent("group/project");
const WINDOW = [
  "--since",
  "2026-08-01",
  "--until",
  "2026-08-31",
  "--tz",
  "+08:00",
];

beforeEach(() => {
  paginate.mockReset();
});

/** Answer each query by path so the test reads as "what the server holds". */
function serve(routes: Record<string, unknown[]>) {
  paginate.mockImplementation(async (path: string) => {
    for (const [needle, rows] of Object.entries(routes)) {
      if (path.includes(needle)) return { data: rows, truncated: false };
    }
    return { data: [], truncated: false };
  });
}

describe("activity", () => {
  it("re-checks every row against the timestamp its section is named for", async () => {
    serve({
      "state=merged": [
        { iid: 1, title: "in", merged_at: "2026-08-10T02:00:00Z", labels: [] },
        // updated in window (rebase), but merged before it
        { iid: 2, title: "old", merged_at: "2026-07-01T02:00:00Z", labels: [] },
      ],
      "state=opened": [
        {
          iid: 3,
          title: "wip",
          updated_at: "2026-08-20T00:00:00Z",
          draft: true,
          labels: ["x"],
        },
      ],
      created_after: [
        {
          iid: 10,
          title: "new",
          state: "opened",
          created_at: "2026-08-05T00:00:00Z",
          labels: [],
        },
      ],
      "state=closed": [
        {
          iid: 11,
          title: "done",
          closed_at: "2026-08-06T00:00:00Z",
          labels: [],
        },
        {
          iid: 12,
          title: "stale",
          closed_at: "2026-06-06T00:00:00Z",
          labels: [],
        },
      ],
      "updated_after=2026-08-01T00%3A00%3A00%2B08%3A00&updated_before": [
        // created and closed ones must drop out of touched
        {
          iid: 10,
          title: "new",
          state: "opened",
          updated_at: "2026-08-05T00:00:00Z",
          labels: [],
        },
        {
          iid: 11,
          title: "done",
          state: "closed",
          updated_at: "2026-08-06T00:00:00Z",
          labels: [],
        },
        {
          iid: 13,
          title: "discussed",
          state: "opened",
          updated_at: "2026-08-07T00:00:00Z",
          labels: [],
        },
      ],
      releases: [
        {
          tag_name: "v1.2.0",
          name: "v1.2.0",
          released_at: "2026-08-15T00:00:00Z",
        },
        {
          tag_name: "v1.1.0",
          name: "v1.1.0",
          released_at: "2026-07-15T00:00:00Z",
        },
      ],
      "repository/tags": [
        { name: "v1.2.0", commit: { created_at: "2026-08-15T00:00:00Z" } },
        { name: "hotfix-1", commit: { created_at: "2026-08-16T00:00:00Z" } },
      ],
    });
    const out = await activityCommand([...WINDOW], ctx);
    expect(out).toContain('since: "2026-08-01T00:00:00+08:00"');
    expect(out).toContain("merged_mrs[1]{iid,title,merged,labels}");
    expect(out).toContain("1,in,2026-08-10,none");
    expect(out).not.toContain("old");
    expect(out).toContain("open_mrs[1]{iid,title,updated,draft,labels}");
    expect(out).toContain("3,wip,2026-08-20,yes,x");
    expect(out).toContain("issues_created[1]");
    expect(out).toContain("issues_closed[1]");
    expect(out).not.toContain("stale");
    expect(out).toContain("issues_touched[1]");
    expect(out).toContain("13,discussed");
    expect(out).toContain("releases[1]");
    expect(out).toContain("v1.2.0,v1.2.0,2026-08-15");
    // the released tag is dated by its release; only the bare tag is listed
    expect(out).toContain("tags[1]{name,date}");
    expect(out).toContain("hotfix-1,2026-08-16");
    expect(out).toContain("help[");
  });

  it("queries the project scope with per-section server filters", async () => {
    serve({});
    await activityCommand([...WINDOW], ctx);
    const paths = paginate.mock.calls.map((c) => c[0] as string);
    expect(paths).toHaveLength(7);
    for (const p of paths) expect(p).toMatch(new RegExp(`^projects/${PID}/`));
    expect(paths.find((p) => p.includes("state=merged"))).toContain(
      "updated_after=2026-08-01T00%3A00%3A00%2B08%3A00",
    );
    expect(paths.find((p) => p.includes("state=merged"))).not.toContain(
      "updated_before",
    );
    expect(paths.find((p) => p.includes("state=opened"))).toContain(
      "updated_before=2026-08-31T23%3A59%3A59%2B08%3A00",
    );
    expect(paths.filter((p) => p.includes("scope=all"))).toHaveLength(5);
  });

  it("renders every section, empty ones as 'none in window'", async () => {
    serve({});
    const out = await activityCommand([...WINDOW], ctx);
    for (const s of [
      "merged_mrs",
      "open_mrs",
      "issues_created",
      "issues_closed",
      "issues_touched",
      "releases",
      "tags",
    ]) {
      expect(out).toContain(`${s}: none in window`);
    }
    expect(out).toContain("to widen the window");
  });

  it("--sections narrows both the output and the queries", async () => {
    serve({});
    const out = await activityCommand(
      [...WINDOW, "--sections", "merged_mrs,releases"],
      ctx,
    );
    expect(out).toContain("merged_mrs: none in window");
    expect(out).toContain("releases: none in window");
    expect(out).not.toContain("issues_created");
    expect(out).not.toContain("tags");
    expect(paginate).toHaveBeenCalledTimes(2);
  });

  it("issues_touched still fetches created and closed to subtract them", async () => {
    serve({});
    await activityCommand([...WINDOW, "--sections", "issues_touched"], ctx);
    const paths = paginate.mock.calls.map((c) => c[0] as string);
    expect(paths.some((p) => p.includes("created_after"))).toBe(true);
    expect(paths.some((p) => p.includes("state=closed"))).toBe(true);
  });

  it("rejects an unknown section", async () => {
    await expect(
      activityCommand([...WINDOW, "--sections", "commits"], ctx),
    ).rejects.toThrow(/Unknown section\(s\): commits/);
  });

  it("rejects a positional subcommand", async () => {
    await expect(activityCommand(["list", ...WINDOW], ctx)).rejects.toThrow(
      /takes no subcommand/,
    );
  });

  it("--fields adds author and url to MR and issue rows", async () => {
    serve({
      "state=merged": [
        {
          iid: 1,
          title: "t",
          merged_at: "2026-08-10T02:00:00Z",
          labels: [],
          author: { username: "alice" },
          web_url: "https://x/1",
        },
      ],
    });
    const out = await activityCommand(
      [...WINDOW, "--fields", "author,url"],
      ctx,
    );
    expect(out).toContain("merged_mrs[1]{iid,title,merged,labels,author,url}");
    expect(out).toContain("alice");
    expect(out).toContain("https://x/1");
  });

  it("rejects an unknown --fields name", async () => {
    await expect(
      activityCommand([...WINDOW, "--fields", "reviewer"], ctx),
    ).rejects.toThrow(/Unknown field\(s\): reviewer/);
  });

  it("fails the whole digest when one query fails", async () => {
    paginate.mockImplementation(async (path: string) => {
      if (path.includes("releases")) throw new Error("HTTP 500");
      return { data: [], truncated: false };
    });
    await expect(activityCommand([...WINDOW], ctx)).rejects.toThrow(/HTTP 500/);
  });

  it("reports a section that hit the row cap as truncated", async () => {
    paginate.mockImplementation(async (path: string) => ({
      data: [],
      truncated: path.includes("state=merged"),
    }));
    const out = await activityCommand([...WINDOW], ctx);
    expect(out).toContain("truncated: merged_mrs");
  });

  it("uses the group scope and skips tags under --group", async () => {
    serve({});
    const groupCtx: RepoContext = {
      host: "gitlab.example.com",
      group: "my-org/platform",
      source: "flag",
    };
    const out = await activityCommand([...WINDOW], groupCtx);
    const paths = paginate.mock.calls.map((c) => c[0] as string);
    expect(paths).toHaveLength(6);
    for (const p of paths) {
      expect(
        p.startsWith(`groups/${encodeURIComponent("my-org/platform")}/`),
      ).toBe(true);
    }
    expect(out).toContain("scope: group my-org/platform");
    expect(out).toContain("tags: not available at group scope");
    expect(out).toContain("--group my-org/platform");
  });
});

describe("foldBulkUpdates", () => {
  const row = (iid: number, updated_at: string) => ({ iid, updated_at });

  it("folds a run of touches within seconds of each other", () => {
    const rows = [
      row(1, "2026-08-20T02:18:04Z"),
      row(2, "2026-08-20T02:18:07Z"),
      row(3, "2026-08-20T02:18:11Z"),
      row(4, "2026-08-20T02:18:20Z"),
      row(5, "2026-08-20T02:18:28Z"),
      row(6, "2026-08-20T02:18:37Z"),
      row(7, "2026-08-20T02:18:46Z"),
      row(9, "2026-08-25T10:00:00Z"),
    ];
    const { rows: kept, bulk } = foldBulkUpdates(rows.reverse(), 5);
    expect(bulk).toEqual([
      {
        from: "2026-08-20T02:18:04Z",
        to: "2026-08-20T02:18:46Z",
        count: 7,
        iids: "1,2,3,4,5,6,7",
      },
    ]);
    expect(kept.map((r) => r.iid)).toEqual([9]);
  });

  it("a gap longer than ten seconds splits the chain", () => {
    const rows = [
      row(1, "2026-08-20T02:18:00Z"),
      row(2, "2026-08-20T02:18:05Z"),
      row(3, "2026-08-20T02:18:30Z"),
      row(4, "2026-08-20T02:18:35Z"),
    ];
    const { rows: kept, bulk } = foldBulkUpdates(rows, 1);
    expect(bulk).toHaveLength(2);
    expect(kept).toHaveLength(0);
  });

  it("keeps a run at or under the threshold as individual rows", () => {
    const rows = [
      row(1, "2026-08-20T02:18:00Z"),
      row(2, "2026-08-20T02:18:01Z"),
    ];
    const { rows: kept, bulk } = foldBulkUpdates(rows, 5);
    expect(bulk).toEqual([]);
    expect(kept).toHaveLength(2);
  });

  it("keeps rows with no usable timestamp", () => {
    const { rows: kept } = foldBulkUpdates([
      { iid: 1 },
      { iid: 2, updated_at: "x" },
    ]);
    expect(kept).toHaveLength(2);
  });
});

describe("subtractByIid", () => {
  it("keys on project and iid so group results do not collide", () => {
    const rows = [
      { project_id: 1, iid: 5 },
      { project_id: 2, iid: 5 },
    ];
    const kept = subtractByIid(rows, [{ project_id: 1, iid: 5 }]);
    expect(kept).toEqual([{ project_id: 2, iid: 5 }]);
  });
});

describe("tagsWithoutRelease", () => {
  it("drops any tag that has a release, whatever its date", () => {
    const kept = tagsWithoutRelease(
      [{ name: "a" }, { name: "b" }],
      [{ tag_name: "a", released_at: "2020-01-01T00:00:00Z" }],
    );
    expect(kept).toEqual([{ name: "b" }]);
  });
});
