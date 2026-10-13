import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/gl.js", () => {
  const glApi = vi.fn();
  return {
    glApi,
    glApiList: vi.fn(async (path: string, opts?: unknown) => ({
      data: (await glApi(path, opts)) ?? [],
      total: null,
    })),
    requireGroup: (ctx?: { group?: string }) => {
      if (!ctx?.group) throw new Error("no group");
      return encodeURIComponent(ctx.group);
    },
  };
});

import { epicCommand } from "../src/commands/epic.js";
import { glApi } from "../src/gl.js";
import { AxiError } from "../src/errors.js";
import type { RepoContext } from "../src/context.js";

const glApiMock = glApi as unknown as ReturnType<typeof vi.fn>;
const ctx: RepoContext = {
  host: "gitlab.example.com",
  group: "my-org/platform",
  source: "flag",
};
const GID = encodeURIComponent("my-org/platform");

beforeEach(() => glApiMock.mockReset());

function epic(overrides: Record<string, unknown> = {}) {
  return {
    iid: 7,
    title: "Test Coverage",
    state: "opened",
    author: { username: "alice" },
    labels: ["quality"],
    start_date: null,
    due_date: "2026-12-31",
    parent_iid: null,
    description: "Why we need tests",
    web_url: "https://gitlab.example.com/groups/my-org/platform/-/epics/7",
    updated_at: "2026-06-02T00:00:00Z",
    created_at: "2026-06-01T00:00:00Z",
    ...overrides,
  };
}

describe("epic list", () => {
  it("lists a group's open epics with plain-string labels", async () => {
    glApiMock.mockResolvedValueOnce([epic()]);
    const out = await epicCommand(["list"], ctx);
    const path = String(glApiMock.mock.calls[0][0]);
    expect(path).toContain(`groups/${GID}/epics?`);
    expect(path).toContain("state=opened");
    expect(path).toContain("per_page=30");
    expect(out).toContain("epics[1]{iid,title,state,labels,updated}");
    expect(out).toContain("7,Test Coverage,opened,quality,");
    expect(out).toContain("epic view <iid> --issues --group my-org/platform");
  });

  it("--state all drops the filter and --fields adds due and url", async () => {
    glApiMock.mockResolvedValueOnce([epic()]);
    const out = await epicCommand(
      ["list", "--state", "all", "--fields", "due,url"],
      ctx,
    );
    expect(String(glApiMock.mock.calls[0][0])).not.toContain("state=");
    expect(out).toContain("{iid,title,state,labels,updated,due,url}");
    expect(out).toContain("2026-12-31");
  });

  it("gives a definitive empty state", async () => {
    glApiMock.mockResolvedValueOnce([]);
    const out = await epicCommand(["list"], ctx);
    expect(out).toContain("epics: 0 matching epics found");
    expect(out).toContain("epic list --state all --group my-org/platform");
  });

  it("an empty --state closed suggests every state, not closed epics again", async () => {
    glApiMock.mockResolvedValueOnce([]);
    const out = await epicCommand(["list", "--state", "closed"], ctx);
    expect(out).toContain(
      "epic list --state all --group my-org/platform` to search epics in every state",
    );
    expect(out).not.toContain("include closed epics");
  });

  it("does not suggest --state all when that is the empty list it ran", async () => {
    glApiMock.mockResolvedValueOnce([]);
    const out = await epicCommand(["list", "--state", "all"], ctx);
    expect(out).toContain("epics: 0 matching epics found");
    expect(out).not.toContain("epic list --state all");
  });

  it("requires a group, never a project", async () => {
    await expect(
      epicCommand(["list"], {
        host: "gitlab.example.com",
        project: "g/p",
        source: "flag",
      }),
    ).rejects.toThrow(/no group/);
  });

  it("adds the tier hint to a 404, since a Free tier answers the same way", async () => {
    glApiMock.mockRejectedValueOnce(
      new AxiError("Not found", "NOT_FOUND", ["Check the path"]),
    );
    try {
      await epicCommand(["list"], ctx);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(AxiError);
      expect((err as AxiError).code).toBe("NOT_FOUND");
      expect((err as AxiError).suggestions).toEqual([
        "Check the path",
        expect.stringContaining("Premium"),
      ]);
    }
  });

  it("leaves other failures alone", async () => {
    glApiMock.mockRejectedValueOnce(new AxiError("boom", "RATE_LIMITED"));
    await expect(epicCommand(["list"], ctx)).rejects.toMatchObject({
      code: "RATE_LIMITED",
      suggestions: [],
    });
  });
});

describe("epic view", () => {
  it("renders the epic with a truncated body and a comments hint", async () => {
    glApiMock.mockResolvedValueOnce(epic());
    const out = await epicCommand(["view", "7"], ctx);
    expect(glApiMock.mock.calls[0][0]).toBe(`groups/${GID}/epics/7`);
    expect(out).toContain("epic:");
    expect(out).toContain("iid: 7");
    expect(out).toContain("due: 2026-12-31");
    expect(out).toContain("comments: use --comments to read them");
    expect(out).toContain("epic view 7 --issues --group my-org/platform");
  });

  it("--issues lists the issues under it with their project", async () => {
    glApiMock.mockResolvedValueOnce(epic()).mockResolvedValueOnce([
      {
        project_id: 12,
        iid: 3,
        title: "Add tests",
        state: "opened",
        labels: [],
      },
    ]);
    const out = await epicCommand(["view", "7", "--issues"], ctx);
    expect(glApiMock.mock.calls[1][0]).toBe(
      `groups/${GID}/epics/7/issues?per_page=100`,
    );
    expect(out).toContain("issues[1]{project,iid,title,state,labels}");
    expect(out).toContain("12,3,Add tests,opened,none");
  });

  it("--issues with nothing linked says so", async () => {
    glApiMock.mockResolvedValueOnce(epic()).mockResolvedValueOnce([]);
    const out = await epicCommand(["view", "7", "--issues"], ctx);
    expect(out).toContain("issues: none under this epic");
  });

  it("--issues still suggests --comments", async () => {
    glApiMock.mockResolvedValueOnce(epic()).mockResolvedValueOnce([]);
    const out = await epicCommand(["view", "7", "--issues"], ctx);
    expect(out).not.toContain("epic view 7 --issues");
    expect(out).toContain("epic view 7 --comments --group my-org/platform");
  });

  it("--comments still suggests --issues", async () => {
    glApiMock.mockResolvedValueOnce(epic()).mockResolvedValueOnce([]);
    const out = await epicCommand(["view", "7", "--comments"], ctx);
    expect(out).not.toContain("epic view 7 --comments");
    expect(out).toContain("epic view 7 --issues --group my-org/platform");
  });

  it("does not suggest the --issues or --comments view it already is", async () => {
    glApiMock
      .mockResolvedValueOnce(epic())
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const out = await epicCommand(["view", "7", "--issues", "--comments"], ctx);
    expect(out).not.toContain("epic view 7 --issues");
    expect(out).not.toContain("epic view 7 --comments");
  });

  it("--comments drops system notes", async () => {
    glApiMock.mockResolvedValueOnce(epic()).mockResolvedValueOnce([
      {
        system: true,
        body: "changed the description",
        author: { username: "x" },
      },
      {
        body: "Looks good",
        author: { username: "bob" },
        created_at: "2026-06-03T00:00:00Z",
      },
    ]);
    const out = await epicCommand(["view", "7", "--comments"], ctx);
    expect(glApiMock.mock.calls[1][0]).toBe(
      `groups/${GID}/epics/7/notes?per_page=100&sort=asc`,
    );
    expect(out).toContain("Looks good");
    expect(out).not.toContain("changed the description");
  });
});

describe("epic router", () => {
  it("prints help with no subcommand", async () => {
    const out = await epicCommand([], ctx);
    expect(out).toContain("usage: glab-axi epic");
  });
  it("refuses an unknown subcommand", async () => {
    await expect(epicCommand(["create"], ctx)).rejects.toThrow();
  });
});
