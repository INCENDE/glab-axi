import { glApi, projectId, type Json } from "./gl.js";
import { AxiError } from "./errors.js";
import type { RepoContext } from "./context.js";

/** The spelling that names the authenticated user in a user flag. */
const ME = "@me";

/** The authenticated user, from GET /user. */
async function currentUser(ctx?: RepoContext): Promise<Json> {
  const me = await glApi<Json>("user", { ctx });
  if (typeof me?.username !== "string" || me.username === "") {
    throw new AxiError(
      "GitLab did not name the authenticated user, so @me cannot be resolved",
      "UNKNOWN",
      ["Run `glab-axi auth status` to check the credential"],
    );
  }
  return me;
}

/**
 * A username filter as GitLab takes it, with `@me` resolved to the
 * authenticated user. GitLab's `*_username` filters match `@me` literally, so
 * passing it through finds nothing and reads as an empty result.
 */
export async function resolveUsername(
  username: string | undefined,
  ctx?: RepoContext,
): Promise<string | undefined> {
  if (username !== ME) return username;
  return (await currentUser(ctx)).username as string;
}

/** Resolve a username (or `@me`) to a numeric user id via GET /users?username=. */
export async function resolveUserId(
  username: string,
  ctx?: RepoContext,
): Promise<number> {
  if (username === ME) return (await currentUser(ctx)).id as number;
  const users = await glApi<Json[]>(
    `users?username=${encodeURIComponent(username)}`,
    { ctx },
  );
  if (!Array.isArray(users) || users.length === 0) {
    throw new AxiError(
      `No user found with username "${username}"`,
      "NOT_FOUND",
    );
  }
  return users[0].id as number;
}

/**
 * Resolve a milestone title to a numeric milestone id via
 * GET projects/:id/milestones?title=.
 */
export async function resolveMilestoneId(
  title: string,
  ctx?: RepoContext,
): Promise<number> {
  const ms = await glApi<Json[]>(
    `projects/${projectId(ctx)}/milestones?title=${encodeURIComponent(title)}`,
    { ctx },
  );
  if (!Array.isArray(ms) || ms.length === 0) {
    throw new AxiError(
      `No milestone found with title "${title}"`,
      "NOT_FOUND",
      [`Run \`glab-axi project view\` or check the milestone title`],
    );
  }
  return ms[0].id as number;
}
