import {
  glApiList,
  type GlApiOptions,
  type GlListResult,
  type Json,
} from "./gl.js";

/** GitLab's hard ceiling for `per_page`; a larger value is silently clamped. */
export const PAGE_SIZE = 100;

/**
 * Fetch up to `limit` rows of a list endpoint, walking `page=` as needed.
 *
 * GitLab clamps `per_page` at 100 and says nothing, so `--limit 200` against a
 * single request returns 100 rows that read as the whole answer. This walks
 * pages of 100 until `limit` is met or a page comes back short, and slices to
 * `limit` so the caller never renders more than it asked for.
 *
 * `params` must already hold every filter; `per_page` and `page` are owned
 * here. `per_page` is set in place so a caller that seeded it keeps its query
 * order stable (URLSearchParams.set preserves the position of an existing key).
 *
 * The total comes from the first page's X-Total header, which describes the
 * whole result set regardless of paging, so it stays meaningful past page 1.
 */
export async function listUpTo<T = Json>(
  path: string,
  params: URLSearchParams,
  limit: number,
  opts: GlApiOptions = {},
): Promise<GlListResult<T>> {
  const perPage = Math.min(limit, PAGE_SIZE);
  params.set("per_page", String(perPage));
  const first = await glApiList<T>(`${path}?${params.toString()}`, opts);
  const data = [...first.data];
  let page = 1;
  while (
    data.length < limit &&
    data.length === page * perPage &&
    (first.total === null || data.length < first.total)
  ) {
    page += 1;
    params.set("page", String(page));
    const next = await glApiList<T>(`${path}?${params.toString()}`, opts);
    if (next.data.length === 0) break;
    data.push(...next.data);
  }
  return { data: data.slice(0, limit), total: first.total };
}

/**
 * Rows `listAll` fetches before it stops and says so: 50 full pages. Enough
 * for any period a digest should summarise and any pipeline's jobs, and a
 * bound on how many requests one command can make.
 */
export const LIST_ALL_MAX_ROWS = 5000;

export interface ListAllResult<T> {
  data: T[];
  /** True when more rows matched than the cap: `data` is a floor, not the set. */
  truncated: boolean;
}

/**
 * Every row of a list endpoint, up to `LIST_ALL_MAX_ROWS`. For "everything
 * matching" (`activity`, a pipeline's jobs) rather than a caller's `--limit`.
 *
 * It walks `page=` through `listUpTo`, asking for one row past the cap so a
 * result of exactly the cap is not reported as cut short. The walk stops
 * there: rows past the cap are never fetched, so a huge result costs at most
 * 51 page requests, each one page of output.
 */
export async function listAll<T = Json>(
  path: string,
  params: URLSearchParams,
  opts: GlApiOptions = {},
): Promise<ListAllResult<T>> {
  const { data } = await listUpTo<T>(path, params, LIST_ALL_MAX_ROWS + 1, opts);
  return data.length > LIST_ALL_MAX_ROWS
    ? { data: data.slice(0, LIST_ALL_MAX_ROWS), truncated: true }
    : { data, truncated: false };
}
