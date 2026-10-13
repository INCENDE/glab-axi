import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the gl executor so no real glab/network is touched.
vi.mock("../src/gl.js", () => {
  const glApi = vi.fn();
  return {
    glApi,
    glApiList: vi.fn(async (path: string, opts?: unknown) => ({
      data: (await glApi(path, opts)) ?? [],
      total: null,
    })),
    requireProject: (ctx?: { project: string }) => {
      if (!ctx) throw new Error("no project");
      return encodeURIComponent(ctx.project);
    },
  };
});

import { packageCommand, PACKAGE_HELP } from "../src/commands/package.js";
import { glApi } from "../src/gl.js";
import type { RepoContext } from "../src/context.js";

const glApiMock = glApi as unknown as ReturnType<typeof vi.fn>;
const ctx: RepoContext = {
  host: "gitlab.example.com",
  project: "group/project",
  source: "flag",
};
const PID = encodeURIComponent("group/project");

beforeEach(() => {
  glApiMock.mockReset();
});

describe("package list", () => {
  it("lists the project's packages newest first with the filters GitLab takes", async () => {
    glApiMock.mockResolvedValueOnce([
      {
        id: 9,
        name: "app-bundle",
        version: "1.4.0",
        package_type: "generic",
        status: "default",
        created_at: "2026-06-01T00:00:00Z",
      },
    ]);
    const out = await packageCommand(
      [
        "list",
        "--type",
        "generic",
        "--name",
        "app-bundle",
        "--version",
        "1.4.0",
        "--limit",
        "5",
      ],
      ctx,
    );
    const path = glApiMock.mock.calls[0][0] as string;
    expect(path).toContain(`projects/${PID}/packages?`);
    expect(path).toContain("order_by=created_at");
    expect(path).toContain("sort=desc");
    expect(path).toContain("package_type=generic");
    expect(path).toContain("package_name=app-bundle");
    expect(path).toContain("package_version=1.4.0");
    expect(path).toContain("per_page=5");
    expect(out).toContain("packages[1]{id,name,version,type,status,created}");
    expect(out).toContain("9,app-bundle,1.4.0,generic,default,");
  });

  it("gives a definitive empty state", async () => {
    glApiMock.mockResolvedValueOnce([]);
    const out = await packageCommand(["list", "--version", "9.9.9"], ctx);
    expect(out).toContain("packages: 0 matching packages found");
  });

  it("returns its help with no subcommand", async () => {
    expect(await packageCommand([], ctx)).toBe(PACKAGE_HELP);
  });

  it("refuses an unknown subcommand", async () => {
    await expect(packageCommand(["delete"], ctx)).rejects.toThrow(
      /Unknown package subcommand/,
    );
  });
});
