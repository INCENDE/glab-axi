import { describe, it, expect, vi, beforeEach } from "vitest";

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
    runJq: vi.fn(),
    MAX_BUFFER_BYTES: 20 * 1024 * 1024,
    errorBody: (result: { stderr: string; stdout: string }) =>
      [result.stderr, result.stdout].filter(Boolean).join("\n"),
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
  };
});

import { issueCommand } from "../src/commands/issue.js";
import { glApi, glApiList, glApiResult, runJq } from "../src/gl.js";
import type { RepoContext } from "../src/context.js";

const glApiMock = glApi as unknown as ReturnType<typeof vi.fn>;
const glApiResultMock = glApiResult as unknown as ReturnType<typeof vi.fn>;
const runJqMock = runJq as unknown as ReturnType<typeof vi.fn>;
const ctx: RepoContext = {
  host: "gitlab.example.com",
  project: "group/project",
  source: "flag",
};
const PID = encodeURIComponent("group/project");

beforeEach(() => {
  glApiMock.mockReset();
  glApiResultMock.mockReset();
  runJqMock.mockReset();
});

function issue(overrides: Record<string, unknown> = {}) {
  return {
    iid: 42,
    title: "Fix the bug",
    state: "opened",
    author: { username: "alice" },
    labels: ["bug", "p1"],
    milestone: { title: "v1.0" },
    assignees: [{ username: "bob" }],
    user_notes_count: 3,
    description: "Issue body",
    web_url: "https://gitlab.example.com/group/project/-/issues/42",
    created_at: "2026-06-01T00:00:00Z",
    updated_at: "2026-06-02T00:00:00Z",
    ...overrides,
  };
}

describe("issue list", () => {
  it("requests opened issues and renders a TOON list with a count", async () => {
    glApiMock.mockResolvedValueOnce([
      issue(),
      issue({ iid: 43, title: "Second" }),
    ]);
    const out = await issueCommand(["list"], ctx);
    const path = glApiMock.mock.calls[0][0] as string;
    expect(path).toContain(`projects/${PID}/issues`);
    expect(path).toContain("state=opened");
    expect(path).toContain("per_page=30");
    expect(path).toContain("order_by=updated_at");
    expect(out).toContain("count: 2");
    expect(out).toContain("issues[2]");
    expect(out).toContain("alice");
    expect(out).toContain("bug");
  });

  it("maps --state open to opened and all drops the filter", async () => {
    glApiMock.mockResolvedValueOnce([]);
    await issueCommand(["list", "--state", "all"], ctx);
    expect(glApiMock.mock.calls[0][0]).not.toContain("state=");
  });

  it("passes --search through as GitLab's title/description search", async () => {
    glApiMock.mockResolvedValueOnce([issue()]);
    await issueCommand(
      ["list", "--state", "all", "--search", "page not found"],
      ctx,
    );
    const path = glApiMock.mock.calls[0][0] as string;
    expect(path).toContain("search=page+not+found");
    expect(path).not.toContain("state=");
  });

  it("resolves @me to the authenticated user's username", async () => {
    glApiMock.mockResolvedValueOnce({ id: 3, username: "carol" }); // GET user
    glApiMock.mockResolvedValueOnce([issue()]);
    await issueCommand(["list", "--assignee", "@me"], ctx);
    expect(glApiMock.mock.calls[0][0]).toBe("user");
    const path = glApiMock.mock.calls[1][0] as string;
    expect(path).toContain("assignee_username=carol");
    expect(path).not.toContain("%40me");
  });

  it("passes label/author/assignee filters", async () => {
    glApiMock.mockResolvedValueOnce([issue()]);
    await issueCommand(
      ["list", "--label", "bug", "--author", "alice", "--assignee", "bob"],
      ctx,
    );
    const path = glApiMock.mock.calls[0][0] as string;
    expect(path).toContain("labels=bug");
    expect(path).toContain("author_username=alice");
    expect(path).toContain("assignee_username=bob");
  });

  it("gives a definitive empty state", async () => {
    glApiMock.mockResolvedValueOnce([]);
    const out = await issueCommand(["list"], ctx);
    expect(out).toContain("0 matching issues");
  });

  it("suggests the closed list when the default list is empty", async () => {
    glApiMock.mockResolvedValueOnce([]);
    const out = await issueCommand(["list"], ctx);
    expect(out).toContain("issue list --state closed");
  });

  it("does not suggest the closed list after an empty --state all", async () => {
    glApiMock.mockResolvedValueOnce([]);
    const out = await issueCommand(["list", "--state", "all"], ctx);
    expect(out).toContain("0 matching issues");
    expect(out).not.toContain("issue list --state closed");
  });

  it("does not suggest the closed list an empty --state closed just ran", async () => {
    glApiMock.mockResolvedValueOnce([]);
    const out = await issueCommand(["list", "--state", "closed"], ctx);
    expect(out).toContain("0 matching issues");
    expect(out).not.toContain("issue list --state closed");
  });

  it("falls back to default limit on non-numeric --limit", async () => {
    glApiMock.mockResolvedValueOnce([]);
    await issueCommand(["list", "--limit", "abc"], ctx);
    expect(glApiMock.mock.calls[0][0]).toContain("per_page=30");
    expect(glApiMock.mock.calls[0][0]).not.toContain("per_page=NaN");
  });

  it("supports --fields extras (url, assignees)", async () => {
    glApiMock.mockResolvedValueOnce([issue()]);
    const out = await issueCommand(["list", "--fields", "url,assignees"], ctx);
    expect(out).toContain("url");
    expect(out).toContain("bob");
  });

  it("accepts default columns in --fields as no-ops", async () => {
    glApiMock.mockResolvedValueOnce([issue()]);
    const out = await issueCommand(
      ["list", "--fields", "iid,title,labels,url"],
      ctx,
    );
    expect(out).toContain("issues[1]{iid,title,state,author,labels,url}");
  });

  it("names the always-shown columns when a field is unknown", async () => {
    await expect(
      issueCommand(["list", "--fields", "iid,weight"], ctx),
    ).rejects.toThrow(
      "Unknown field(s): weight. Available: assignees, created, milestone, updated, url (always shown: iid, title, state, author, labels)",
    );
  });
});

describe("issue view", () => {
  it("renders default detail with truncated body and comment hint", async () => {
    glApiMock.mockResolvedValueOnce(issue());
    const out = await issueCommand(["view", "42"], ctx);
    expect(glApiMock.mock.calls[0][0]).toBe(`projects/${PID}/issues/42`);
    expect(out).toContain("issue");
    expect(out).toContain("use --comments to read them");
    expect(out).toContain("v1.0");
  });

  it("--jq runs over the raw issue, so a full description can be saved", async () => {
    glApiResultMock.mockResolvedValueOnce({
      stdout: JSON.stringify(issue({ description: "x".repeat(5000) })),
      stderr: "",
      exitCode: 0,
    });
    runJqMock.mockResolvedValueOnce({
      stdout: "body\n",
      stderr: "",
      exitCode: 0,
    });
    const out = await issueCommand(["view", "42", "--jq", ".description"], ctx);
    expect(glApiResultMock.mock.calls[0][0]).toBe(`projects/${PID}/issues/42`);
    expect(runJqMock.mock.calls[0][1]).toBe(".description");
    expect(out).toBe("body");
    expect(glApiMock).not.toHaveBeenCalled();
  });

  it("--full lists the merge requests that mention or close it", async () => {
    glApiMock.mockResolvedValueOnce(issue({ project_id: 1 }));
    glApiMock.mockResolvedValueOnce([
      { iid: 7, project_id: 1, title: "Fix it", state: "merged" },
      {
        iid: 3,
        project_id: 2,
        title: "Elsewhere",
        state: "opened",
        references: { full: "other/app!3" },
      },
    ]);
    const out = await issueCommand(["view", "42", "--full"], ctx);
    expect(glApiMock.mock.calls[1][0]).toBe(
      `projects/${PID}/issues/42/related_merge_requests?per_page=100`,
    );
    expect(out).toContain("related_mrs[2]{ref,title,state}:");
    expect(out).toContain("!7,Fix it,merged");
    expect(out).toContain("other/app!3,Elsewhere,opened");
  });

  it("skips the related-MR call without --full", async () => {
    glApiMock.mockResolvedValueOnce(issue());
    const out = await issueCommand(["view", "42"], ctx);
    expect(glApiMock).toHaveBeenCalledTimes(1);
    expect(out).not.toContain("related_mrs");
  });

  it("--comments fetches notes and filters system notes", async () => {
    glApiMock.mockResolvedValueOnce(issue());
    glApiMock.mockResolvedValueOnce([
      {
        author: { username: "bob" },
        body: "looks good",
        created_at: "x",
        system: false,
      },
      {
        author: { username: "sysbot" },
        body: "changed state",
        created_at: "y",
        system: true,
      },
    ]);
    const out = await issueCommand(["view", "42", "--comments"], ctx);
    expect(glApiMock.mock.calls[1][0]).toContain("/notes");
    expect(glApiMock.mock.calls[1][0]).toContain("sort=asc");
    expect(out).toContain("bob");
    expect(out).not.toContain("sysbot");
    // No duplicate `comments` field: the count hint must be replaced by the
    // expanded comments, not emitted alongside them.
    expect(out).not.toContain("use --comments to read them");
    expect(out.match(/(^|\n)\s*comments[:[]/g)?.length ?? 0).toBe(1);
  });
});

describe("issue links", () => {
  function link(overrides: Record<string, unknown> = {}) {
    return {
      iid: 7,
      title: "Blocking issue",
      state: "opened",
      link_type: "blocks",
      issue_link_id: 100,
      ...overrides,
    };
  }

  it("fetches the /links endpoint and renders relation/iid/title/state", async () => {
    glApiMock.mockResolvedValueOnce([
      link(),
      link({
        iid: 8,
        title: "Related",
        state: "closed",
        link_type: "relates_to",
      }),
      link({ iid: 9, title: "Blocked", link_type: "is_blocked_by" }),
    ]);
    const out = await issueCommand(["links", "42"], ctx);
    expect(glApiMock.mock.calls[0][0]).toBe(
      `projects/${PID}/issues/42/links?per_page=30`,
    );
    expect(out).toContain("count: 3");
    expect(out).toContain("linked_issues[3]");
    // link_type mapped to human-readable relations
    expect(out).toContain("blocks");
    expect(out).toContain("relates to");
    expect(out).toContain("is blocked by");
    // state lowercased, titles present
    expect(out).toContain("closed");
    expect(out).toContain("Related");
  });

  it("gives a definitive empty state with no linked issues", async () => {
    glApiMock.mockResolvedValueOnce([]);
    const out = await issueCommand(["links", "42"], ctx);
    expect(out).toContain("no linked issues found for issue 42");
    expect(out).not.toContain("linked_issues[");
  });

  it("bounds the request with --limit (consumed before the iid)", async () => {
    glApiMock.mockResolvedValueOnce([]);
    await issueCommand(["links", "42", "--limit", "5"], ctx);
    expect(glApiMock.mock.calls[0][0]).toBe(
      `projects/${PID}/issues/42/links?per_page=5`,
    );
  });
});

describe("issue create", () => {
  it("requires --title", async () => {
    await expect(issueCommand(["create", "--body", "x"], ctx)).rejects.toThrow(
      "--title is required",
    );
  });

  it("POSTs title/description as rawFields", async () => {
    glApiMock.mockResolvedValueOnce(issue({ iid: 7 }));
    await issueCommand(
      ["create", "--title", "T", "--body", "B", "--label", "bug"],
      ctx,
    );
    const call = glApiMock.mock.calls[0];
    expect(call[0]).toBe(`projects/${PID}/issues`);
    expect(call[1].method).toBe("POST");
    expect(call[1].rawFields).toContain("title=T");
    expect(call[1].rawFields).toContain("description=B");
    expect(call[1].rawFields).toContain("labels=bug");
  });

  it("--confidential adds a typed field", async () => {
    glApiMock.mockResolvedValueOnce(issue({ iid: 7 }));
    await issueCommand(["create", "--title", "T", "--confidential"], ctx);
    expect(glApiMock.mock.calls[0][1].fields).toContain("confidential=true");
  });

  it("resolves --milestone and --assignee to ids", async () => {
    glApiMock.mockResolvedValueOnce([{ id: 11 }]); // resolveUserId
    glApiMock.mockResolvedValueOnce([{ id: 5 }]); // resolveMilestoneId
    glApiMock.mockResolvedValueOnce(issue({ iid: 7 })); // create POST
    await issueCommand(
      ["create", "--title", "T", "--assignee", "carol", "--milestone", "v1.0"],
      ctx,
    );
    const createCall = glApiMock.mock.calls[2];
    expect(createCall[1].fields).toContain("assignee_ids=11");
    expect(createCall[1].fields).toContain("milestone_id=5");
  });
});

describe("issue link", () => {
  function linked(type: string, full: string) {
    return {
      iid: 17,
      link_type: type,
      issue_link_id: 99,
      references: { full },
    };
  }

  it("POSTs a link in the same project and reports the server's answer", async () => {
    glApiMock.mockResolvedValueOnce([]); // existing links
    glApiMock.mockResolvedValueOnce({
      source_issue: { iid: 42 },
      target_issue: { iid: 17, references: { full: "group/project#17" } },
      link_type: "blocks",
    });
    const out = await issueCommand(
      ["link", "42", "17", "--type", "blocks"],
      ctx,
    );
    // The links endpoint is not paginated: one plain GET reads them all.
    expect(glApiMock.mock.calls[0][0]).toBe(`projects/${PID}/issues/42/links`);
    const call = glApiMock.mock.calls[1];
    expect(call[0]).toBe(`projects/${PID}/issues/42/links`);
    expect(call[1].method).toBe("POST");
    expect(call[1].rawFields).toEqual([
      "target_project_id=group/project",
      "target_issue_iid=17",
      "link_type=blocks",
    ]);
    expect(out).toContain("target: group/project#17");
    expect(out).toContain("relation: blocks");
  });

  it("links to an issue in another project named as path#iid", async () => {
    glApiMock.mockResolvedValueOnce([]);
    glApiMock.mockResolvedValueOnce({ link_type: "relates_to" });
    await issueCommand(["link", "42", "other/app#5"], ctx);
    expect(glApiMock.mock.calls[1][1].rawFields).toEqual([
      "target_project_id=other/app",
      "target_issue_iid=5",
      "link_type=relates_to",
    ]);
  });

  it("reads #iid as an issue in this project", async () => {
    glApiMock.mockResolvedValueOnce([]);
    glApiMock.mockResolvedValueOnce({ link_type: "relates_to" });
    await issueCommand(["link", "42", "#17"], ctx);
    expect(glApiMock.mock.calls[1][1].rawFields[0]).toBe(
      "target_project_id=group/project",
    );
  });

  it("is a no-op when the same link already exists", async () => {
    glApiMock.mockResolvedValueOnce([linked("relates_to", "Group/Project#17")]);
    const out = await issueCommand(["link", "42", "17"], ctx);
    expect(out).toContain("already: true");
    expect(glApiMock).toHaveBeenCalledTimes(1);
  });

  it("refuses to change the type of an existing link", async () => {
    glApiMock.mockResolvedValueOnce([linked("relates_to", "group/project#17")]);
    await expect(
      issueCommand(["link", "42", "17", "--type", "blocks"], ctx),
    ).rejects.toThrow("already linked to group/project#17 as relates_to");
    expect(glApiMock).toHaveBeenCalledTimes(1);
  });

  it("rejects an unknown --type before any call", async () => {
    await expect(
      issueCommand(["link", "42", "17", "--type", "duplicates"], ctx),
    ).rejects.toThrow("--type must be one of");
    expect(glApiMock).not.toHaveBeenCalled();
  });

  it("rejects a target that is not an iid or path#iid", async () => {
    await expect(issueCommand(["link", "42", "#x"], ctx)).rejects.toThrow(
      "Invalid link target: #x",
    );
  });
});

describe("issue edit", () => {
  it("PUTs changed fields", async () => {
    glApiMock.mockResolvedValueOnce(issue({ title: "New title" }));
    await issueCommand(
      ["edit", "42", "--title", "New title", "--label", "p2"],
      ctx,
    );
    const call = glApiMock.mock.calls[0];
    expect(call[0]).toBe(`projects/${PID}/issues/42`);
    expect(call[1].method).toBe("PUT");
    expect(call[1].rawFields).toContain("title=New title");
    expect(call[1].rawFields).toContain("labels=p2");
  });

  it("requires at least one update flag", async () => {
    await expect(issueCommand(["edit", "42"], ctx)).rejects.toThrow(
      "No update flags",
    );
  });

  it("takes --description as the body, GitLab's own name for it", async () => {
    glApiMock.mockResolvedValueOnce(issue());
    await issueCommand(["edit", "42", "--description", "New body"], ctx);
    expect(glApiMock.mock.calls[0][1].rawFields).toContain(
      "description=New body",
    );
  });

  it("refuses --body and --description together", async () => {
    await expect(
      issueCommand(["edit", "42", "--body", "a", "--description", "b"], ctx),
    ).rejects.toThrow("Use only one body source: --body, --description");
  });
});

describe("issue close / reopen", () => {
  it("closes an opened issue with state_event=close", async () => {
    glApiMock.mockResolvedValueOnce(issue({ state: "opened" })); // GET
    glApiMock.mockResolvedValueOnce(issue({ state: "closed" })); // PUT
    await issueCommand(["close", "42"], ctx);
    expect(glApiMock.mock.calls[1][1].fields).toContain("state_event=close");
  });

  it("is a no-op when already closed (only one glApi call)", async () => {
    glApiMock.mockResolvedValueOnce(issue({ state: "closed" }));
    const out = await issueCommand(["close", "42"], ctx);
    expect(out).toContain("already: true");
    expect(glApiMock.mock.calls.length).toBe(1);
  });

  it("reopens a closed issue with state_event=reopen", async () => {
    glApiMock.mockResolvedValueOnce(issue({ state: "closed" })); // GET
    glApiMock.mockResolvedValueOnce(issue({ state: "opened" })); // PUT
    await issueCommand(["reopen", "42"], ctx);
    expect(glApiMock.mock.calls[1][1].fields).toContain("state_event=reopen");
  });

  it("reopen is a no-op when already opened (only one glApi call)", async () => {
    glApiMock.mockResolvedValueOnce(issue({ state: "opened" }));
    const out = await issueCommand(["reopen", "42"], ctx);
    expect(out).toContain("already: true");
    expect(glApiMock.mock.calls.length).toBe(1);
  });
});

describe("issue comment", () => {
  it("requires a body", async () => {
    await expect(issueCommand(["comment", "42"], ctx)).rejects.toThrow(
      "is required",
    );
  });

  it("POSTs a note", async () => {
    glApiMock.mockResolvedValueOnce({});
    await issueCommand(["comment", "42", "--body", "hi"], ctx);
    expect(glApiMock.mock.calls[0][0]).toContain("/notes");
    expect(glApiMock.mock.calls[0][1].rawFields).toContain("body=hi");
  });
});

describe("issue router", () => {
  it("returns help for no subcommand", async () => {
    const out = await issueCommand([], ctx);
    expect(out).toContain("usage: glab-axi issue");
  });

  it("errors on unknown subcommand", async () => {
    await expect(issueCommand(["bogus"], ctx)).rejects.toThrow(
      "Unknown issue subcommand",
    );
  });
});

describe("issue list total count (AXI clause 4)", () => {
  const glApiListMock = glApiList as unknown as ReturnType<typeof vi.fn>;

  it("answers 'how many are there' with the server's X-Total, not the page size", async () => {
    glApiListMock.mockResolvedValueOnce({
      data: [issue(), issue({ iid: 2 })],
      total: 847,
    });
    const out = await issueCommand(["list", "--limit", "2"], ctx);
    expect(out).toContain("count: 2 of 847 total");
  });

  it("falls back to the page-size phrasing when GitLab sends no total", async () => {
    glApiListMock.mockResolvedValueOnce({
      data: [issue(), issue({ iid: 2 })],
      total: null,
    });
    const out = await issueCommand(["list", "--limit", "2"], ctx);
    expect(out).toContain("count: 2");
    // A total the server never sent must not be invented from the rows in hand.
    expect(out).not.toContain("of 2 total");
  });
});

describe("issue list scope, window, and paging", () => {
  const groupCtx: RepoContext = {
    host: "gitlab.example.com",
    group: "my-org/platform",
    source: "flag",
  };

  it("--group lists across the group and carries --group in the hints", async () => {
    glApiMock.mockResolvedValueOnce([issue()]);
    const out = await issueCommand(["list"], groupCtx);
    expect(String(glApiMock.mock.calls[0][0])).toMatch(
      new RegExp(`^groups/${encodeURIComponent("my-org/platform")}/issues\\?`),
    );
    expect(out).toContain("issue view <iid> --group my-org/platform");
  });

  it("--since/--until become updated_after/updated_before in --tz", async () => {
    glApiMock.mockResolvedValueOnce([]);
    await issueCommand(
      [
        "list",
        "--since",
        "2026-08-01",
        "--until",
        "2026-08-31",
        "--tz",
        "+08:00",
      ],
      ctx,
    );
    const path = String(glApiMock.mock.calls[0][0]);
    expect(path).toContain("updated_after=2026-08-01T00%3A00%3A00%2B08%3A00");
    expect(path).toContain("updated_before=2026-08-31T23%3A59%3A59%2B08%3A00");
  });

  it("--until alone is allowed", async () => {
    glApiMock.mockResolvedValueOnce([]);
    await issueCommand(["list", "--until", "2026-08-31", "--tz", "Z"], ctx);
    const path = String(glApiMock.mock.calls[0][0]);
    expect(path).not.toContain("updated_after");
    expect(path).toContain("updated_before=2026-08-31T23%3A59%3A59%2B00%3A00");
  });

  it("rejects an inverted window before calling the API", async () => {
    await expect(
      issueCommand(
        ["list", "--since", "2026-09-01", "--until", "2026-08-01"],
        ctx,
      ),
    ).rejects.toThrow(/is after --until/);
    expect(glApiMock).not.toHaveBeenCalled();
  });

  it("--limit past 100 walks pages and reports the server total", async () => {
    const page = (from: number) =>
      Array.from({ length: 100 }, (_, i) => issue({ iid: from + i }));
    const listMock = glApiList as unknown as ReturnType<typeof vi.fn>;
    listMock.mockClear();
    listMock
      .mockResolvedValueOnce({ data: page(1), total: 229 })
      .mockResolvedValueOnce({ data: page(101), total: 229 });
    const out = await issueCommand(["list", "--limit", "200"], ctx);
    expect(String(listMock.mock.calls[0][0])).toContain("per_page=100");
    expect(String(listMock.mock.calls[1][0])).toContain("page=2");
    expect(out).toContain("count: 200 of 229 total");
    expect(out).toContain("issues[200]");
  });
});
