import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
      if (!ctx)
        throw new Error("Could not determine the target GitLab project");
      return encodeURIComponent(ctx.project);
    },
  };
});

// Mock stdin so the piped-content fallback is deterministic and never reads fd 0.
vi.mock("../src/stdin.js", () => ({ readStdin: vi.fn(() => "") }));

import { repoCommand, REPO_HELP } from "../src/commands/repo.js";
import { glApi, glApiResult } from "../src/gl.js";
import { readStdin } from "../src/stdin.js";
import type { RepoContext } from "../src/context.js";

const glApiMock = glApi as unknown as ReturnType<typeof vi.fn>;
const glApiResultMock = glApiResult as unknown as ReturnType<typeof vi.fn>;
const readStdinMock = readStdin as unknown as ReturnType<typeof vi.fn>;
const ctx: RepoContext = {
  host: "gitlab.example.com",
  project: "group/project",
  source: "flag",
};
const PID = encodeURIComponent("group/project");
const NOT_FOUND = { stdout: "", stderr: "HTTP 404 Not Found", exitCode: 22 };
const FOUND = { stdout: "{}", stderr: "", exitCode: 0 };

beforeEach(() => {
  glApiMock.mockReset();
  glApiResultMock.mockReset();
  readStdinMock.mockReset();
  readStdinMock.mockReturnValue("");
});

/** GET /projects/:id - the default-branch lookup behind --branch/--ref. */
function projectWithDefaultBranch(branch: string | null = "main") {
  return {
    id: 1,
    path_with_namespace: "group/project",
    default_branch: branch,
  };
}

describe("repo create-file", () => {
  it("requires a file path", async () => {
    await expect(
      repoCommand(["create-file", "--content", "hi"], ctx),
    ).rejects.toThrow("Missing file path");
  });

  it("requires content", async () => {
    await expect(
      repoCommand(["create-file", "README.md"], ctx),
    ).rejects.toThrow("File content is required");
  });

  it("rejects two content sources at once", async () => {
    await expect(
      repoCommand(
        ["create-file", "README.md", "--content", "hi", "--content-file", "f"],
        ctx,
      ),
    ).rejects.toThrow("Use only one content source");
  });

  it("POSTs the URL-encoded file path with branch, content, and message", async () => {
    glApiResultMock.mockResolvedValueOnce(NOT_FOUND); // GET-first
    glApiMock.mockResolvedValueOnce({
      file_path: "src/app.ts",
      branch: "feat",
    });

    const out = await repoCommand(
      [
        "create-file",
        "src/app.ts",
        "--branch",
        "feat",
        "--content",
        "export const a = 1;",
        "--message",
        "Add app",
      ],
      ctx,
    );

    const encoded = encodeURIComponent("src/app.ts");
    expect(glApiMock.mock.calls[0][0]).toBe(
      `projects/${PID}/repository/files/${encoded}`,
    );
    const opts = glApiMock.mock.calls[0][1];
    expect(opts.method).toBe("POST");
    expect(opts.rawFields).toContain("branch=feat");
    expect(opts.rawFields).toContain("content=export const a = 1;");
    expect(opts.rawFields).toContain("commit_message=Add app");
    expect(out).toContain("created");
    expect(out).toContain("file: src/app.ts");
    expect(out).toContain("branch: feat");
  });

  it("defaults the commit message to Add <path>", async () => {
    glApiResultMock.mockResolvedValueOnce(NOT_FOUND);
    glApiMock.mockResolvedValueOnce({ file_path: "README.md", branch: "feat" });

    await repoCommand(
      ["create-file", "README.md", "--branch", "feat", "--content", "# hi"],
      ctx,
    );

    expect(glApiMock.mock.calls[0][1].rawFields).toContain(
      "commit_message=Add README.md",
    );
  });

  it("defaults --branch to the project's default branch", async () => {
    glApiMock.mockResolvedValueOnce(projectWithDefaultBranch("trunk")); // GET /projects/:id
    glApiResultMock.mockResolvedValueOnce(NOT_FOUND);
    glApiMock.mockResolvedValueOnce({
      file_path: "README.md",
      branch: "trunk",
    });

    const out = await repoCommand(
      ["create-file", "README.md", "--content", "# hi"],
      ctx,
    );

    expect(glApiMock.mock.calls[0][0]).toBe(`projects/${PID}`);
    expect(glApiResultMock.mock.calls[0][0]).toContain("ref=trunk");
    expect(glApiMock.mock.calls[1][1].rawFields).toContain("branch=trunk");
    expect(out).toContain("branch: trunk");
  });

  it("asks for --branch when the repository is empty", async () => {
    glApiMock.mockResolvedValueOnce(projectWithDefaultBranch(null));
    await expect(
      repoCommand(["create-file", "README.md", "--content", "# hi"], ctx),
    ).rejects.toThrow("no default branch");
  });

  it("reads content from stdin when no content flag is given", async () => {
    readStdinMock.mockReturnValue("piped body\n");
    glApiResultMock.mockResolvedValueOnce(NOT_FOUND);
    glApiMock.mockResolvedValueOnce({ file_path: "a.txt", branch: "feat" });

    await repoCommand(["create-file", "a.txt", "--branch", "feat"], ctx);

    // The trailing newline belongs to the file and is preserved.
    expect(glApiMock.mock.calls[0][1].rawFields).toContain(
      "content=piped body\n",
    );
  });

  it("is a no-op when the file already exists on that branch (no POST)", async () => {
    glApiResultMock.mockResolvedValueOnce(FOUND);

    const out = await repoCommand(
      ["create-file", "README.md", "--branch", "feat", "--content", "# hi"],
      ctx,
    );

    const encoded = encodeURIComponent("README.md");
    expect(glApiResultMock.mock.calls[0][0]).toBe(
      `projects/${PID}/repository/files/${encoded}?ref=feat`,
    );
    expect(out).toContain("already: true");
    expect(out).toContain("file: README.md");
    expect(glApiMock.mock.calls.length).toBe(0);
  });

  it("suggests branching and checking the triggered pipeline", async () => {
    glApiResultMock.mockResolvedValueOnce(NOT_FOUND);
    glApiMock.mockResolvedValueOnce({ file_path: "README.md", branch: "feat" });

    const out = await repoCommand(
      ["create-file", "README.md", "--branch", "feat", "--content", "# hi"],
      ctx,
    );

    expect(out).toContain("repo create-branch <name> --ref feat");
    expect(out).toContain("ci list --ref feat");
    expect(out).toContain("-R gitlab.example.com/group/project");
  });

  it("throws an actionable error when the project is unresolved", async () => {
    await expect(
      repoCommand(["create-file", "README.md", "--content", "# hi"]),
    ).rejects.toThrow("Could not determine the target GitLab project");
  });

  it("passes binary-rejection options through to readStdin", async () => {
    readStdinMock.mockReturnValue("piped body\n");
    glApiResultMock.mockResolvedValueOnce(NOT_FOUND);
    glApiMock.mockResolvedValueOnce({ file_path: "a.txt", branch: "feat" });

    await repoCommand(["create-file", "a.txt", "--branch", "feat"], ctx);

    expect(readStdinMock.mock.calls[0][0]).toMatchObject({
      rejectBinaryMessage: expect.stringContaining(
        "Binary content is not supported",
      ),
    });
  });
});

describe("repo create-file binary content rejection", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "glab-axi-repo-test-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("rejects a --content-file containing invalid UTF-8 bytes", async () => {
    const filePath = join(dir, "binary.dat");
    writeFileSync(filePath, Buffer.from([0xff, 0xfe, 0x00, 0x01]));

    await expect(
      repoCommand(
        [
          "create-file",
          "binary.dat",
          "--branch",
          "feat",
          "--content-file",
          filePath,
        ],
        ctx,
      ),
    ).rejects.toThrow("Binary content is not supported");
    expect(glApiMock.mock.calls.length).toBe(0);
  });

  it("accepts a --content-file that legitimately contains a U+FFFD character", async () => {
    const filePath = join(dir, "replacement-char.txt");
    writeFileSync(filePath, Buffer.from("hello � world", "utf8"));
    glApiResultMock.mockResolvedValueOnce(NOT_FOUND);
    glApiMock.mockResolvedValueOnce({
      file_path: "replacement-char.txt",
      branch: "feat",
    });

    const out = await repoCommand(
      [
        "create-file",
        "replacement-char.txt",
        "--branch",
        "feat",
        "--content-file",
        filePath,
      ],
      ctx,
    );

    expect(out).toContain("created");
    expect(glApiMock.mock.calls[0][1].rawFields).toContain(
      "content=hello � world",
    );
  });
});

describe("repo create-branch", () => {
  it("requires a branch name", async () => {
    await expect(repoCommand(["create-branch"], ctx)).rejects.toThrow(
      "Missing branch name",
    );
  });

  it("POSTs branch and ref, and reports the head commit", async () => {
    glApiResultMock.mockResolvedValueOnce(NOT_FOUND); // GET-first
    glApiMock.mockResolvedValueOnce({
      name: "feature-x",
      commit: { id: "abc123def456", short_id: "abc123d" },
    });

    const out = await repoCommand(
      ["create-branch", "feature-x", "--ref", "main"],
      ctx,
    );

    expect(glApiMock.mock.calls[0][0]).toBe(
      `projects/${PID}/repository/branches`,
    );
    const opts = glApiMock.mock.calls[0][1];
    expect(opts.method).toBe("POST");
    expect(opts.rawFields).toEqual(["branch=feature-x", "ref=main"]);
    expect(out).toContain("created");
    expect(out).toContain("branch: feature-x");
    expect(out).toContain("ref: main");
    expect(out).toContain("commit: abc123d");
  });

  it("defaults --ref to the project's default branch", async () => {
    glApiMock.mockResolvedValueOnce(projectWithDefaultBranch("trunk"));
    glApiResultMock.mockResolvedValueOnce(NOT_FOUND);
    glApiMock.mockResolvedValueOnce({ name: "feature-x", commit: {} });

    const out = await repoCommand(["create-branch", "feature-x"], ctx);

    expect(glApiMock.mock.calls[0][0]).toBe(`projects/${PID}`);
    expect(glApiMock.mock.calls[1][1].rawFields).toContain("ref=trunk");
    expect(out).toContain("ref: trunk");
  });

  it("points at seeding a file when the repository is empty", async () => {
    glApiMock.mockResolvedValueOnce(projectWithDefaultBranch(null));
    await expect(
      repoCommand(["create-branch", "feature-x"], ctx),
    ).rejects.toThrow("no default branch");
  });

  it("URL-encodes the branch name in the existence check", async () => {
    glApiResultMock.mockResolvedValueOnce(FOUND);
    await repoCommand(["create-branch", "feat/x", "--ref", "main"], ctx);
    expect(glApiResultMock.mock.calls[0][0]).toBe(
      `projects/${PID}/repository/branches/${encodeURIComponent("feat/x")}`,
    );
  });

  it("is a no-op when the branch already exists (no POST)", async () => {
    glApiResultMock.mockResolvedValueOnce(FOUND);

    const out = await repoCommand(
      ["create-branch", "feature-x", "--ref", "main"],
      ctx,
    );

    expect(out).toContain("already: true");
    expect(out).toContain("branch: feature-x");
    expect(glApiMock.mock.calls.length).toBe(0);
  });

  it("suggests adding a file and opening a merge request", async () => {
    glApiResultMock.mockResolvedValueOnce(NOT_FOUND);
    glApiMock.mockResolvedValueOnce({ name: "feature-x", commit: {} });

    const out = await repoCommand(
      ["create-branch", "feature-x", "--ref", "main"],
      ctx,
    );

    expect(out).toContain("repo create-file <path> --branch feature-x");
    expect(out).toContain("mr create --source-branch feature-x");
  });
});

describe("repo router", () => {
  it("returns help for no subcommand", async () => {
    const out = await repoCommand([], ctx);
    expect(out).toBe(REPO_HELP);
    expect(out).toContain("usage: glab-axi repo");
  });

  it("errors on an unknown subcommand", async () => {
    await expect(repoCommand(["bogus"], ctx)).rejects.toThrow(
      "Unknown repo subcommand",
    );
  });
});

describe("repo commits", () => {
  const commit = (overrides: Record<string, unknown> = {}) => ({
    id: "9a9759ea514f613012b42086fcd11dae2f4d71c6",
    short_id: "9a9759ea",
    title: "feat: add guidance files",
    message: "feat: add guidance files\n\nLonger body",
    author_name: "Alice",
    committed_date: "2026-07-23T18:30:00.000+00:00",
    web_url: "https://gitlab.example.com/group/project/-/commit/9a9759ea",
    ...overrides,
  });

  it("lists commits newest-first with the date in --tz", async () => {
    glApiMock.mockResolvedValueOnce([commit()]);
    const out = await repoCommand(
      ["commits", "--tz", "+08:00", "--since", "2026-07-01"],
      ctx,
    );
    const path = String(glApiMock.mock.calls[0][0]);
    expect(path).toContain(`projects/${PID}/repository/commits?`);
    expect(path).toContain("since=2026-07-01T00%3A00%3A00%2B08%3A00");
    expect(path).toContain("per_page=30");
    expect(out).toContain("commits[1]{sha,title,author,date}");
    // 18:30Z is the next calendar day in +08:00
    expect(out).toContain(
      '9a9759ea,"feat: add guidance files",Alice,2026-07-24',
    );
    expect(out).toContain("repo compare --from <older sha> --to <newer sha>");
  });

  it("passes --ref and --path through and --fields adds url and message", async () => {
    glApiMock.mockResolvedValueOnce([commit()]);
    const out = await repoCommand(
      [
        "commits",
        "--ref",
        "release/1.2",
        "--path",
        "backend",
        "--fields",
        "url,message",
      ],
      ctx,
    );
    const path = String(glApiMock.mock.calls[0][0]);
    expect(path).toContain("ref_name=release%2F1.2");
    expect(path).toContain("path=backend");
    expect(out).toContain("{sha,title,author,date,url,message}");
    expect(out).toContain("Longer body");
    expect(out).toContain("repo file <path> --ref release/1.2");
  });

  it("gives a definitive empty state", async () => {
    glApiMock.mockResolvedValueOnce([]);
    const out = await repoCommand(["commits", "--since", "2026-09-01"], ctx);
    expect(out).toContain("commits: 0 matching commits found");
    expect(out).toContain("--since <earlier date>");
  });

  it("rejects an unknown --fields name", async () => {
    await expect(
      repoCommand(["commits", "--fields", "email"], ctx),
    ).rejects.toThrow(/Unknown field/);
  });
});

describe("repo file", () => {
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

  it("reads a text file at the default branch, decoded from base64", async () => {
    glApiMock
      .mockResolvedValueOnce({ default_branch: "main" })
      .mockResolvedValueOnce({ content: b64("# Title\nbody\n"), size: 13 });
    const out = await repoCommand(["file", "README.md"], ctx);
    expect(glApiMock.mock.calls[0][0]).toBe(`projects/${PID}`);
    expect(glApiMock.mock.calls[1][0]).toBe(
      `projects/${PID}/repository/files/README.md?ref=main`,
    );
    expect(out).toContain("file:");
    expect(out).toContain("path: README.md");
    expect(out).toContain("ref: main");
    expect(out).toContain("size: 13");
    expect(out).toContain("truncated: false");
    expect(out).toContain('content: "# Title\\nbody\\n"');
    expect(out).toContain("repo commits --path README.md --ref main");
  });

  it("--ref skips the default-branch lookup and encodes the path", async () => {
    glApiMock.mockResolvedValueOnce({ content: b64("x"), size: 1 });
    await repoCommand(["file", "src/a b.ts", "--ref", "feat/x"], ctx);
    expect(glApiMock).toHaveBeenCalledTimes(1);
    expect(glApiMock.mock.calls[0][0]).toBe(
      `projects/${PID}/repository/files/src%2Fa%20b.ts?ref=feat%2Fx`,
    );
  });

  it("truncates a large file to its head and spills the whole file", async () => {
    const big = "line\n".repeat(6000); // 30,000 chars
    glApiMock.mockResolvedValueOnce({ content: b64(big), size: big.length });
    const out = await repoCommand(["file", "big.txt", "--ref", "main"], ctx);
    expect(out).toContain("truncated: true");
    expect(out).toContain("original_length: 30000");
    expect(out).toMatch(/full_file: .*big\.txt/);
    expect(out).toContain("Output shows the first 20000 of 30000 chars");
    expect(out).toContain("repo file big.txt --ref main --full");
    const contentLine = out
      .split("\n")
      .find((l) => l.startsWith("  content:"))!;
    // 20,000 chars of "line\n" renders as 4,000 escaped lines, not 6,000.
    expect((contentLine.match(/line/g) ?? []).length).toBe(4000);
  });

  it("--full returns everything inline", async () => {
    const big = "line\n".repeat(6000);
    glApiMock.mockResolvedValueOnce({ content: b64(big), size: big.length });
    const out = await repoCommand(
      ["file", "big.txt", "--ref", "main", "--full"],
      ctx,
    );
    expect(out).toContain("truncated: false");
    expect(out).not.toContain("full_file");
  });

  it("refuses a binary file with a download hint", async () => {
    const png = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00,
    ]).toString("base64");
    glApiMock.mockResolvedValueOnce({ content: png, size: 7 });
    await expect(
      repoCommand(["file", "logo.png", "--ref", "main"], ctx),
    ).rejects.toThrow(/not UTF-8 text/);
  });

  it("requires a path", async () => {
    await expect(repoCommand(["file"], ctx)).rejects.toThrow(
      /Missing file path/,
    );
  });
});

describe("repo compare", () => {
  const compare = (overrides: Record<string, unknown> = {}) => ({
    commits: [{ id: "a" }, { id: "b" }],
    diffs: [
      {
        old_path: "src/app.ts",
        new_path: "src/app.ts",
        new_file: false,
        deleted_file: false,
        renamed_file: false,
        diff: "@@ -1,2 +1,3 @@\n a\n+b\n-c\n+d\n",
      },
      {
        old_path: "new.md",
        new_path: "new.md",
        new_file: true,
        diff: "@@ -0,0 +1 @@\n+hi\n",
      },
    ],
    compare_timeout: false,
    compare_same_ref: false,
    ...overrides,
  });

  it("summarises the range per file with commit and line totals", async () => {
    glApiMock.mockResolvedValueOnce(compare());
    const out = await repoCommand(
      ["compare", "--from", "main", "--to", "feat"],
      ctx,
    );
    expect(glApiMock.mock.calls[0][0]).toBe(
      `projects/${PID}/repository/compare?from=main&to=feat`,
    );
    expect(out).toContain("commits: 2");
    expect(out).toContain("diff: 2 files changed, +3 -1");
    expect(out).toContain("files[2]{path,status,additions,deletions}");
    expect(out).toContain("src/app.ts,modified,2,1");
    expect(out).toContain("new.md,added,1,0");
    expect(out).toContain("repo compare --from main --to feat --full");
  });

  it("--full reconstructs the unified diff under a compare envelope", async () => {
    glApiMock.mockResolvedValueOnce(compare());
    const out = await repoCommand(
      ["compare", "--from", "main", "--to", "feat", "--full"],
      ctx,
    );
    expect(out).toContain(
      "compare:\n  from: main\n  to: feat\n  commits: 2\n  files_changed: 2",
    );
    expect(out).toContain("diff --git a/new.md b/new.md");
    expect(out).toContain("--- /dev/null");
  });

  it("names a same-ref compare and an empty range", async () => {
    glApiMock.mockResolvedValueOnce(
      compare({ diffs: [], commits: [], compare_same_ref: true }),
    );
    let out = await repoCommand(
      ["compare", "--from", "main", "--to", "main"],
      ctx,
    );
    expect(out).toContain("compare: main..main are the same ref");
    glApiMock.mockResolvedValueOnce(compare({ diffs: [], commits: [] }));
    out = await repoCommand(["compare", "--from", "a", "--to", "b"], ctx);
    expect(out).toContain("compare: no file changes between a..b");
  });

  it("surfaces a server timeout as truncation", async () => {
    glApiMock.mockResolvedValueOnce(compare({ compare_timeout: true }));
    const out = await repoCommand(
      ["compare", "--from", "main", "--to", "feat"],
      ctx,
    );
    expect(out).toContain("(server timed out: range too large)");
  });

  it("requires both refs", async () => {
    await expect(
      repoCommand(["compare", "--from", "main"], ctx),
    ).rejects.toThrow(/--from and --to are both required/);
    expect(glApiMock).not.toHaveBeenCalled();
  });
});
