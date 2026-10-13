import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/gl.js", () => ({
  glApiList: vi.fn(),
}));

import {
  listAll,
  listUpTo,
  LIST_ALL_MAX_ROWS,
  PAGE_SIZE,
} from "../src/paging.js";
import { glApiList } from "../src/gl.js";

const list = glApiList as unknown as ReturnType<typeof vi.fn>;
const rows = (from: number, n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: from + i }));

beforeEach(() => list.mockReset());

describe("listUpTo", () => {
  it("is a single request at or under GitLab's page ceiling", async () => {
    list.mockResolvedValueOnce({ data: rows(1, 30), total: 175 });
    const params = new URLSearchParams({ state: "opened", per_page: "30" });
    const out = await listUpTo("projects/1/issues", params, 30, {});
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.mock.calls[0][0]).toBe(
      "projects/1/issues?state=opened&per_page=30",
    );
    expect(out.data).toHaveLength(30);
    expect(out.total).toBe(175);
  });

  it("walks page= until the limit is met, keeping the first page's total", async () => {
    list
      .mockResolvedValueOnce({ data: rows(1, PAGE_SIZE), total: 229 })
      .mockResolvedValueOnce({ data: rows(101, PAGE_SIZE), total: 229 });
    const out = await listUpTo("g/issues", new URLSearchParams(), 200, {});
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[0][0]).toBe("g/issues?per_page=100");
    expect(list.mock.calls[1][0]).toBe("g/issues?per_page=100&page=2");
    expect(out.data).toHaveLength(200);
    expect(out.total).toBe(229);
  });

  it("slices the last page down to the limit", async () => {
    list
      .mockResolvedValueOnce({ data: rows(1, PAGE_SIZE), total: null })
      .mockResolvedValueOnce({ data: rows(101, PAGE_SIZE), total: null });
    const out = await listUpTo("g/issues", new URLSearchParams(), 150, {});
    expect(out.data).toHaveLength(150);
    expect(out.data[149]).toEqual({ id: 150 });
  });

  it("stops on a short page instead of asking for an empty one", async () => {
    list.mockResolvedValueOnce({ data: rows(1, 40), total: null });
    const out = await listUpTo("g/issues", new URLSearchParams(), 500, {});
    expect(list).toHaveBeenCalledTimes(1);
    expect(out.data).toHaveLength(40);
  });

  it("stops when the server's total says there is nothing more", async () => {
    list.mockResolvedValueOnce({ data: rows(1, PAGE_SIZE), total: 100 });
    const out = await listUpTo("g/issues", new URLSearchParams(), 500, {});
    expect(list).toHaveBeenCalledTimes(1);
    expect(out.data).toHaveLength(100);
  });

  it("keeps a caller-seeded per_page in its original position", async () => {
    list.mockResolvedValueOnce({ data: [], total: 0 });
    const params = new URLSearchParams();
    params.set("per_page", "999");
    params.set("order_by", "updated_at");
    await listUpTo("g/issues", params, 30, {});
    expect(list.mock.calls[0][0]).toBe(
      "g/issues?per_page=30&order_by=updated_at",
    );
  });
});

describe("listAll", () => {
  /** A server holding `n` rows, answering `page=` as GitLab does. */
  function serveRows(n: number) {
    list.mockImplementation(async (path: string) => {
      const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
      const from = (page - 1) * PAGE_SIZE;
      return {
        data: rows(from + 1, Math.max(0, Math.min(PAGE_SIZE, n - from))),
        total: null,
      };
    });
  }

  it("walks every page of a result under the cap", async () => {
    serveRows(237);
    const out = await listAll("projects/1/jobs", new URLSearchParams(), {});
    expect(list).toHaveBeenCalledTimes(3);
    expect(list.mock.calls[2][0]).toBe("projects/1/jobs?per_page=100&page=3");
    expect(out.data).toHaveLength(237);
    expect(out.truncated).toBe(false);
  });

  // Regression: the walk used to fetch every page and only then apply the
  // cap, so a large enough result passed the output buffer before the cap
  // could say anything.
  it("stops fetching one page past the cap and says the rows are a floor", async () => {
    serveRows(1_000_000);
    const out = await listAll("projects/1/jobs", new URLSearchParams(), {});
    expect(list).toHaveBeenCalledTimes(LIST_ALL_MAX_ROWS / PAGE_SIZE + 1);
    expect(out.data).toHaveLength(LIST_ALL_MAX_ROWS);
    expect(out.data.at(-1)).toEqual({ id: LIST_ALL_MAX_ROWS });
    expect(out.truncated).toBe(true);
  });

  it("does not call a result of exactly the cap truncated", async () => {
    serveRows(LIST_ALL_MAX_ROWS);
    const out = await listAll("projects/1/jobs", new URLSearchParams(), {});
    expect(out.data).toHaveLength(LIST_ALL_MAX_ROWS);
    expect(out.truncated).toBe(false);
  });

  it("keeps the caller's filters on every page", async () => {
    serveRows(150);
    await listAll(
      "projects/1/issues",
      new URLSearchParams({ state: "closed" }),
      {},
    );
    expect(list.mock.calls.map((c) => c[0])).toEqual([
      "projects/1/issues?state=closed&per_page=100",
      "projects/1/issues?state=closed&per_page=100&page=2",
    ]);
  });
});
