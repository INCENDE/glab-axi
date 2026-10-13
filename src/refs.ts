import type { Json } from "./gl.js";

/**
 * How to name an issue (`#`) or merge request (`!`) listed beside another item:
 * the short form when it lives in the same project, the full path when it does
 * not, since the bare number then names a different item. A payload with no
 * `references` (`closes_issues` omits them) falls back to the project id.
 */
function itemRef(item: Json, homeProjectId: unknown, sigil: string): string {
  if (item?.project_id === homeProjectId) return `${sigil}${item.iid}`;
  return (
    item?.references?.full ?? `project ${item?.project_id}${sigil}${item?.iid}`
  );
}

/** The compact rows for a list of linked issues or merge requests. */
export function linkedRows(
  items: Json[] | undefined,
  homeProjectId: unknown,
  sigil: string,
): Array<{ ref: string; title: string; state: string }> {
  return (items ?? []).map((item) => ({
    ref: itemRef(item, homeProjectId, sigil),
    title: item?.title ?? "",
    state: typeof item?.state === "string" ? item.state.toLowerCase() : "",
  }));
}
