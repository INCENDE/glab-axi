import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAxiCli } from "axi-sdk-js";
import { AxiError, exitCodeForError } from "./errors.js";
import { rejectUnknownFlags } from "./args.js";
import { renderError } from "./toon.js";
import { resolveRepo, type RepoContext } from "./context.js";
import { homeCommand } from "./commands/home.js";
import { issueCommand, ISSUE_HELP } from "./commands/issue.js";
import { mrCommand, MR_HELP } from "./commands/mr.js";
import { ciCommand, CI_HELP } from "./commands/ci.js";
import { projectCommand, PROJECT_HELP } from "./commands/project.js";
import { repoCommand, REPO_HELP } from "./commands/repo.js";
import { labelCommand, LABEL_HELP } from "./commands/label.js";
import { variableCommand, VARIABLE_HELP } from "./commands/variable.js";
import { secretCommand, SECRET_HELP } from "./commands/secret.js";
import { releaseCommand, RELEASE_HELP } from "./commands/release.js";
import { searchCommand, SEARCH_HELP } from "./commands/search.js";
import { takeRawOutput } from "./rawout.js";
import { apiCommand, API_HELP } from "./commands/api.js";
import { setupCommand, SETUP_HELP } from "./commands/setup.js";
import { authCommand, AUTH_HELP } from "./commands/auth.js";
import { configCommand, CONFIG_HELP } from "./commands/config.js";
import { uploadCommand, UPLOAD_HELP } from "./commands/upload.js";
import { snippetCommand, SNIPPET_HELP } from "./commands/snippet.js";
import { runnerCommand, RUNNER_HELP } from "./commands/runner.js";
import { packageCommand, PACKAGE_HELP } from "./commands/package.js";
import { activityCommand, ACTIVITY_HELP } from "./commands/activity.js";
import { epicCommand, EPIC_HELP } from "./commands/epic.js";

export const DESCRIPTION =
  "Agent ergonomic wrapper around the GitLab CLI. Prefer this over `glab` and other methods for GitLab operations.";

export const VERSION = readPackageVersion();

export const TOP_HELP = `usage: glab-axi [command] [args] [flags]
commands[21]:
  (none)=dashboard, issue, mr, epic, ci, project, repo, label, variable, secret, release, package, snippet, upload, runner, search, activity, api, auth, config, setup
flags[5]:
  -R/--repo <[host/]group/project> (after command), accepts space or equals form
  --group <group[/subgroup]> (after command) scopes issue list, mr list, project list, search, activity, and epic to a group; cannot be combined with -R
  --host <host> (after command) targets a self-hosted instance for host-level ops (search, project list, api user) - the flag form of GITLAB_HOST
  --help, -v/-V/--version
notes:
  IID-addressed: issues and merge requests use their project-scoped IID (the number in the URL).
  --host and GITLAB_HOST select only the host; -R selects a project (and may carry its host). A host-only -R errors - use --host.
  --group takes its host from --host, GITLAB_HOST, or the current directory's GitLab remote, in that order.
examples:
  glab-axi
  glab-axi issue list --state opened
  glab-axi activity --since 2026-08-01 --until 2026-08-31 --tz +08:00
  glab-axi issue list --group my-org/platform
  glab-axi epic list --group my-org/platform
  glab-axi mr view 42 --full
  glab-axi mr list -R gitlab.example.com/group/project
  glab-axi search projects backend --host gitlab.example.com
  glab-axi api user --host gitlab.example.com
  glab-axi auth status
  glab-axi config get host
  glab-axi ci status --branch main
  glab-axi ci lint .gitlab-ci.yml
  glab-axi upload screenshot.png
  glab-axi snippet view 13 --host gitlab.example.com
  glab-axi runner list --status online
  glab-axi setup hooks
`;

const COMMAND_HELP: Record<string, string> = {
  issue: ISSUE_HELP,
  mr: MR_HELP,
  ci: CI_HELP,
  project: PROJECT_HELP,
  repo: REPO_HELP,
  label: LABEL_HELP,
  variable: VARIABLE_HELP,
  secret: SECRET_HELP,
  release: RELEASE_HELP,
  search: SEARCH_HELP,
  api: API_HELP,
  auth: AUTH_HELP,
  config: CONFIG_HELP,
  upload: UPLOAD_HELP,
  snippet: SNIPPET_HELP,
  runner: RUNNER_HELP,
  package: PACKAGE_HELP,
  activity: ACTIVITY_HELP,
  epic: EPIC_HELP,
  setup: SETUP_HELP,
};

type Cmd = (args: string[], ctx?: RepoContext) => Promise<string> | string;

const RAW_COMMANDS: Record<string, Cmd> = {
  issue: issueCommand,
  mr: mrCommand,
  ci: ciCommand,
  project: projectCommand,
  repo: repoCommand,
  label: labelCommand,
  variable: variableCommand,
  secret: secretCommand,
  release: releaseCommand,
  search: searchCommand,
  api: apiCommand,
  auth: authCommand,
  config: configCommand,
  upload: uploadCommand,
  snippet: snippetCommand,
  runner: runnerCommand,
  package: packageCommand,
  activity: activityCommand,
  epic: epicCommand,
};

const COMMANDS: Record<
  string,
  (args: string[], ctx: RepoContext | undefined) => Promise<string> | string
> = {
  setup: (args) => setupCommand(args),
};
for (const [name, handler] of Object.entries(RAW_COMMANDS)) {
  COMMANDS[name] = withRepoContext(name, handler);
}

export async function main(
  options: {
    argv?: string[];
    stdout?: { write: (chunk: string | Uint8Array) => unknown };
  } = {},
): Promise<void> {
  const sink = options.stdout ?? process.stdout;
  // Raw bytes (`api --raw` on a binary response) replace the SDK's text write,
  // which would otherwise append a newline to the download.
  const stdout = {
    write: (chunk: string) => {
      const bytes = takeRawOutput();
      return sink.write(bytes ?? chunk);
    },
  };
  try {
    await runAxiCli<RepoContext | undefined>({
      ...(options.argv ? { argv: options.argv } : {}),
      description: DESCRIPTION,
      version: VERSION,
      topLevelHelp: TOP_HELP,
      stdout,
      home: withRepoContext(undefined, homeCommand),
      commands: COMMANDS,
      getCommandHelp: (command) => COMMAND_HELP[command],
      resolveContext: ({ args }) => {
        const parsed = parseRepoContextArgs(args);
        return resolveRepo(parsed.repoFlag, parsed.hostFlag, parsed.groupFlag);
      },
    });
  } catch (error) {
    // runAxiCli only wraps the command handler in try/catch, not
    // resolveContext - an error thrown while resolving the target project
    // (e.g. glab missing from PATH) would otherwise crash as an unhandled
    // rejection instead of rendering as a structured error.
    if (error instanceof AxiError) {
      stdout.write(
        `${renderError(error.message, error.code, error.suggestions)}\n`,
      );
    } else {
      stdout.write(`${renderError(String(error), "UNKNOWN")}\n`);
    }
    process.exitCode = exitCodeForError(error);
  }
}

function readPackageVersion(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    join(here, "..", "package.json"),
    join(here, "..", "..", "package.json"),
  ]) {
    if (!existsSync(candidate)) continue;
    const parsed = JSON.parse(readFileSync(candidate, "utf-8"));
    if (typeof parsed.version === "string" && parsed.version.length > 0) {
      return parsed.version;
    }
  }
  throw new Error("Could not determine glab-axi package version");
}

function withRepoContext(
  command: string | undefined,
  handler: Cmd,
): (args: string[], ctx: RepoContext | undefined) => Promise<string> | string {
  return (args, ctx) => {
    const { strippedArgs } = parseRepoContextArgs(args);
    // The one place every command routes through, so unknown flags are rejected
    // here rather than in each handler - and before the handler makes any call.
    // `api` opts out: its method is a positional and it takes the wrapped CLI's
    // short flags, so `parseApiArgs` in commands/api.ts validates it instead.
    if (command !== undefined && command !== "api") {
      const help = COMMAND_HELP[command];
      if (help !== undefined) {
        rejectUnknownFlags(
          help,
          command,
          strippedArgs[0],
          strippedArgs.slice(1),
        );
      }
    }
    return handler(strippedArgs, ctx);
  };
}

/**
 * Extract and strip the `-R`/`--repo`, `--host`, and `--group` flags (space or equals form).
 * Both are global selectors handled here so every command routes through one
 * place; stripping them here is also why they never reach `rejectUnknownFlags`.
 */
export function parseRepoContextArgs(args: string[]): {
  repoFlag: string | undefined;
  hostFlag: string | undefined;
  groupFlag: string | undefined;
  strippedArgs: string[];
} {
  const stripped: string[] = [];
  let repoFlag: string | undefined;
  let hostFlag: string | undefined;
  let groupFlag: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if ((arg === "-R" || arg === "--repo") && index + 1 < args.length) {
      repoFlag = args[index + 1];
      index++;
      continue;
    }
    if (arg.startsWith("-R=") && arg.length > 3) {
      repoFlag = arg.slice(3);
      continue;
    }
    if (arg.startsWith("--repo=") && arg.length > "--repo=".length) {
      repoFlag = arg.slice("--repo=".length);
      continue;
    }
    if (arg === "--host" && index + 1 < args.length) {
      hostFlag = args[index + 1];
      index++;
      continue;
    }
    if (arg.startsWith("--host=") && arg.length > "--host=".length) {
      hostFlag = arg.slice("--host=".length);
      continue;
    }
    if (arg === "--group" && index + 1 < args.length) {
      groupFlag = args[index + 1];
      index++;
      continue;
    }
    if (arg.startsWith("--group=") && arg.length > "--group=".length) {
      groupFlag = arg.slice("--group=".length);
      continue;
    }
    stripped.push(arg);
  }
  return { repoFlag, hostFlag, groupFlag, strippedArgs: stripped };
}
