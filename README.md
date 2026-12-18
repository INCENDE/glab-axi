# glab-axi

![Bar chart: answering seven GitLab questions costs an agent 56,503 tokens with glab api, 22,016 with upstream glab-axi 0.7.0, and 2,312 with this fork](docs/token-comparison.svg)

<details>
<summary>The seven questions</summary>

Each was answered three ways: raw `glab api`, upstream `glab-axi` 0.7.0 (falling back to its `api` command where it has no verb), and this fork. Tokens were counted with `@anthropic-ai/tokenizer`.

| Question | glab api | upstream | this fork |
|---|---:|---:|---:|
| Which issues does this MR close? | 3,634 | 1,905 | 771 |
| Which MRs are linked to this issue? | 5,028 | 3,549 | 423 |
| Is this job waiting for a manual start? | 19,807 | 380 | 92 |
| How does this project merge (squash, pipeline gate)? | 1,966 | 1,624 | 166 |
| Is there already an issue about this? | 16,428 | 9,240 | 535 |
| What is the latest version of this package? | 788 | 452 | 118 |
| Which open MRs are waiting on my review? | 8,852 | 4,866 | 207 |

</details>

`glab-axi` lets an AI coding agent (Claude Code, Codex, OpenCode, and others) work with GitLab from the shell: list and file issues, review and merge merge requests, chase failed pipelines, read files and diffs without cloning, and summarise what a team shipped in a given week.

It wraps the official GitLab CLI, [`glab`](https://gitlab.com/gitlab-org/cli), and turns its verbose output into a compact, agent-friendly form ([AXI](https://agentskills.io) style, [TOON](https://toonformat.dev/) output). It is the GitLab twin of [`gh-axi`](https://github.com/kunchenguid/gh-axi).

This repository is a fork of [karotkriss/glab-axi](https://github.com/karotkriss/glab-axi) with extra commands (`activity`, `epic`, `mr threads`, `repo commits`/`file`/`compare`, group scoping) that are not yet in the npm release, so it is installed from source. Follow the steps below.

## Contents

- [Getting started](#getting-started) - install and verify in about ten minutes
- [Keeping it up to date](#keeping-it-up-to-date)
- [Troubleshooting](#troubleshooting)
- [Why glab-axi](#why-glab-axi)
- [About the npm package](#about-the-npm-package)
- [Usage](#usage) - command reference
- [Development](#development), [Releasing](#releasing), [License](#license)

## Getting started

Five steps. Each one ends with a check, so you always know whether it worked before moving on.
Wherever you see `gitlab.example.com`, replace it with your team's GitLab host (the domain you see in the browser when you open a merge request).

### Before you start

You need three things on your machine:

| Need | Check with | If missing |
|------|-----------|------------|
| Node.js 20 or newer | `node --version` | Install from [nodejs.org](https://nodejs.org/) or with your version manager (`mise`, `nvm`, `fnm`) |
| git | `git --version` | Install from [git-scm.com](https://git-scm.com/) |
| An AI coding agent | e.g. `claude --version` | Any agent that supports the [Agent Skills](https://agentskills.io) format works |

### Step 1 - Install the GitLab CLI (`glab`)

`glab-axi` drives `glab` under the hood, so `glab` has to be installed first.

```sh
# macOS
brew install glab

# other platforms: see https://gitlab.com/gitlab-org/cli#installation
```

**Check:** `glab --version` prints a version number.

### Step 2 - Log in to your GitLab

You need a personal access token:

1. In GitLab, click your avatar (top left) -> **Preferences** -> **Access tokens** -> **Add new token**.
2. Give it a name (for example `glab-cli`) and tick the scopes **`api`** and **`write_repository`**.
3. Click **Create** and copy the token. You will not be able to see it again.

Then log in, pointing `glab` at your host:

```sh
glab auth login --hostname gitlab.example.com
```

Choose **Token** when asked how to authenticate, paste the token, and accept the defaults for the remaining prompts.

**Check:** `glab auth status` says you are logged in to your host.

### Step 3 - Install glab-axi from this repository

Clone the repository, build it, and link the `glab-axi` command onto your `PATH`:

```sh
git clone <this repository's clone URL> glab-axi
cd glab-axi
npm install
npm run build
npm link
```

`npm link` makes the global `glab-axi` command point at this clone, so updating later is just a `git pull` and a rebuild (see [Keeping it up to date](#keeping-it-up-to-date)).

**Check:** run both of these from any directory.

```sh
glab-axi --version      # prints a version, e.g. 0.6.0
glab-axi auth status    # shows your host with token: present and your username under account
```

### Step 4 - Teach your agent to use it

Agents learn tools through *skills*: a `SKILL.md` file the agent loads on demand. Install the skill for every project on your machine, from inside the clone:

```sh
npx skills add . --skill glab-axi -g
```

- `-g` installs for all projects (`~/.claude/skills/` for Claude Code, and the equivalent directory for other agents). Drop it to install into the current project only.
- `--skill glab-axi` picks just the tool skill. The repository also ships `glab-axi-release`, which is only for maintainers cutting a release.

The skill is not a slash command. You do not type anything special: ask your agent for anything GitLab-related (file an issue, review MR 42, why did the pipeline fail) and it loads the skill by itself. It costs no tokens until it is needed.

**Check:** `ls ~/.claude/skills/glab-axi/SKILL.md` exists (adjust the path for other agents). Restart your agent session so it sees the new skill.

### Step 5 - Try it

Open a terminal inside any repository whose `origin` remote is on your GitLab, then run the command with no arguments:

```sh
glab-axi
```

You get a dashboard of that project: open issues, open merge requests, and suggested next commands. Then try a few reads:

```sh
glab-axi issue list --state opened
glab-axi mr list
glab-axi ci status --branch main
```

Finally, start your agent in the same directory and ask it something like *"summarise the open merge requests in this project"*. It should run `glab-axi` for you.

**Check:** the dashboard shows `project: <group>/<project>`, not `project: none`. If it shows `none`, see [Troubleshooting](#troubleshooting).

### Optional - a project dashboard at the start of every session

If you want the agent to open every session already knowing the current project's open issues and MRs, install the session hook:

```sh
glab-axi setup hooks
```

This adds an idempotent `SessionStart` hook for Claude Code, Codex, and OpenCode. Restart your agent afterwards. Re-running the command is safe and repairs the hook's path after a reinstall.

## Keeping it up to date

Because Step 3 used `npm link`, the `glab-axi` command always runs whatever is built in your clone. To update:

```sh
cd glab-axi
git pull
npm install
npm run build
```

If the skill changed (the `skills/glab-axi/SKILL.md` file shows up in `git pull`'s output), re-run the Step 4 command to refresh the installed copy.

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| `glab-axi: command not found` after Step 3 | npm's global `bin` directory is not on your `PATH` | Run `npm prefix -g`, add `<that path>/bin` to your `PATH`, open a new terminal |
| `glab-axi --version` works but `node --version` is below 20 | Node too old | Upgrade Node, then repeat Step 3 |
| Error mentions the GitLab CLI is not installed | Step 1 skipped, or `glab` not on `PATH` | Repeat Step 1; `which glab` should print a path |
| `code: AUTH_REQUIRED` or a 401 | Not logged in to that host, or the token expired | Repeat Step 2 for that host: `glab auth login --hostname gitlab.example.com` |
| Dashboard shows `project: none` | You are not inside a git repository whose `origin` is on a GitLab host `glab` knows about | `cd` into such a repository, or name the project explicitly: `glab-axi issue list -R gitlab.example.com/group/project` |
| A command answers about the wrong GitLab instance | The default host is not the one you meant | Add `--host gitlab.example.com` after the command, or set `GITLAB_HOST=gitlab.example.com` |
| The agent does not use `glab-axi` | Skill not installed where the agent looks, or the session predates the install | Check the Step 4 path, then restart the agent session |
| The agent's `npx -y glab-axi@X.Y.Z` call lacks a command that `glab-axi` has locally | Your local build is on a different version than the skill pins, so `npx` fetched the (older) npm release | Rebuild and re-link (Step 3) and re-install the skill (Step 4) so the two versions match; see [About the npm package](#about-the-npm-package) |
| Epic commands return 403 or 404 | Epics need GitLab Premium | Nothing to fix on your side; the error says so |

Every error `glab-axi` prints is structured and ends with a hint about what to do next. Read the `help:` lines before searching further.

## Why glab-axi

Agents drive CLIs by reading stdout. Raw `glab`/REST output is verbose JSON full of fields an agent will never use, mutations error on already-satisfied state, and failures leak stack traces. `glab-axi` fixes all of that:

- **TOON, not JSON** - ~40% fewer tokens, still readable.
- **Minimal schemas** - lists default to 3-5 fields; ask for more with `--fields a,b,c`.
- **Pre-computed aggregates** - pipeline views report `checks: N passed, M failed, K running` and an at-a-glance verdict, so an agent never has to count jobs.
- **Stuck pipelines are named, not just slow** - a pending job no active runner can take is reported in a `stuck` section with the reason, so a poller can tell "blocked, escalate" from "still running, keep waiting".
- **Real totals, not guesses** - list output reads GitLab's own count (`count: 30 of 847 total`) instead of restating the `--limit` it was just given.
- **Bounded, greppable CI logs** - `ci log` strips ANSI noise and truncates to a token-safe tail; a truncated trace also spills the full log to a local file the agent can grep instead of paying for it in context.
- **Idempotent edits, updates, and deletes** - re-running one after the target state is satisfied is a no-op with exit 0. POST creates make another resource when retried.
- **Definitive empty states** and **contextual `help[]` suggestions** on every list and mutation.
- **Structured errors on stdout** - actionable, and they never leak the underlying tool's name.
- **Fails loud on a typo** - an unrecognized flag or subcommand exits 2 naming what was wrong and listing the valid set, rather than being dropped. A silently ignored `--stat closed` would hand back open issues at exit 0, and an agent cannot tell that from the filtered result it asked for.

## About the npm package

The upstream project is published to npm as `glab-axi`, and the generated skill tells agents to run it as `npx -y glab-axi@X.Y.Z`, pinned to the version in `package.json`. Two things follow for users of this fork:

- **The npm release is behind this fork.** Installing with `npm install -g glab-axi` or running an unpinned `npx -y glab-axi` gives you the upstream version without the fork's extra commands. Install from source as in [Step 3](#step-3---install-glab-axi-from-this-repository) instead.
- **The skill still runs your local build.** When a global `glab-axi` exists whose version matches the pin exactly, `npx` runs that copy and never contacts the registry. That is why Step 3 and Step 4 must come from the same checkout: the linked command and the installed skill then carry the same version. If they drift apart, `npx` fetches the npm release instead, which is the last row of the [Troubleshooting](#troubleshooting) table.

To see what each path would run:

```sh
glab-axi --version                                   # your local build
grep -o 'glab-axi@[0-9.]*' ~/.claude/skills/glab-axi/SKILL.md | head -1   # what the skill pins
npm view glab-axi version                            # what npm has
```

## Usage

Run with no arguments for a dashboard of the current project (open issues, open merge requests, suggested next commands):

```sh
glab-axi
```

If no GitLab project resolves, it prints `project: none` with a hint instead of guessing. If a request to the server fails, the affected section renders `unavailable - <reason>` rather than a false `0 open` - a real zero and "could not ask the server" are different facts.

Drill in command-first:

```sh
glab-axi issue list --state opened
glab-axi issue view 12 --comments
glab-axi issue links 12
glab-axi mr view 42 --full
glab-axi mr view 42 --reviews
glab-axi mr diff 42
glab-axi mr threads 42 --unresolved
glab-axi activity --since 2026-08-01 --until 2026-08-31 --tz +08:00
glab-axi epic list --group my-org/platform
glab-axi repo file CLAUDE.md
glab-axi ci status --branch main
glab-axi ci log 46450 --full
```

Every response ends with `help:` hints for logical next steps. Run `glab-axi --help` for global flags, or `glab-axi <command> --help` for per-command usage.

### Commands

| Command   | What it does |
|-----------|--------------|
| (none)    | Dashboard of the current project |
| `issue`   | list / view / links / link / create / edit / close / reopen / comment (`list` takes `--search`, `--since`/`--until`/`--tz` and `--group`, and pages past 100 rows; `view --full` lists the MRs that mention or close it; `link` relates two issues idempotently) |
| `mr`      | list / view / create / update / merge / approve / unapprove / checks / diff / comment / threads / resolve / unresolve (by IID; `view`, `merge`, `checks`, and `diff` also take a full MR URL). `checks` and `view --reviews` report whether a red pipeline actually blocks merge; `comment --file --line` posts an inline diff thread; `create --approvals-required <n>` sets the MR's approval rule at creation; `merge` follows the MR's own squash setting and waits out GitLab's mergeability check |
| `epic`    | list / view (group-scoped; always takes `--group`; requires GitLab Premium) |
| `activity`| one-call digest of a date window: merged and open MRs, issues created / closed / touched, releases, tags (see [Group scope and activity digests](#group-scope-and-activity-digests)) |
| `ci`      | list / view / status / jobs / job / play / watch / log / lint / run / retry / cancel (pipelines and their jobs; `watch` blocks until a pipeline, or with `--job` one job, finishes and exits non-zero if it did not succeed; `play` starts a manual job idempotently; `lint` validates a `.gitlab-ci.yml` and exits non-zero when invalid) |
| `project` | view / list / create / delete (`view` includes the numeric id and the merge settings; `delete` names its target and requires `--yes`) |
| `repo`    | commits / file / compare (read the project's git contents without cloning) / create-file / create-branch (write them) |
| `label`   | list / create / edit / delete |
| `variable`| list / get / set / delete (plain, unmasked CI/CD variables; `list` hides values unless `--show-values` is passed) |
| `secret`  | list / set / delete (masked & protected CI/CD variables; `list` never reveals values) |
| `release` | list / view / create / edit / delete |
| `package` | list (the project's package registry, newest first; filter by name, version, and type) |
| `snippet` | list / view / create / edit / delete (multi-file personal snippets by global id, host-scoped; an explicit `-R [host/]group/project` targets that project's snippets) |
| `upload`  | upload a file and return its embed markdown/url/alt (binary-safe; for embedding evidence in issues and MRs) |
| `runner`  | list / view (introspect the runners that serve a project; executor type is not exposed by the API) |
| `search`  | issues / mrs / projects (`--group` narrows to a group) |
| `api`     | raw GitLab REST passthrough with a `{project}` (or `:id`) placeholder |
| `auth`    | status / git-credential (host-scoped credentials and install introspection - see [Credentials](#credentials)) |
| `config`  | get (read-only configuration introspection; refuses credential keys) |
| `setup`   | install agent SessionStart hooks |

Issues and merge requests are addressed by their project-scoped **IID** (the number in the URL).

### Targeting a project

`glab-axi` is fully generic - it works against gitlab.com or any self-hosted GitLab. The target project is resolved in priority order:

1. `-R [host/]group/project` placed **after** the command (e.g. `glab-axi mr list -R gitlab.example.com/group/project`). A two-segment value is always `group/project`, even when the group name contains a dot (e.g. `firstname.lastname`, the standard username shape on LDAP/SSO instances); only a 3+-segment value can lead with a host, and then only when it's a host `glab` is already configured for or (as a last resort) contains a dot. Nested group paths are supported.
2. The `origin` git remote of the current repository.

A git remote only resolves to a project when its host is one the `glab` CLI is actually configured for, or when `GITLAB_HOST` explicitly names that host. A remote on a different forge (GitHub, Bitbucket, etc.) resolves to no project rather than a guess.

When `-R group/project` omits the host, the current repository's GitLab remote supplies it while the named project stays unchanged. Outside a GitLab repository, specify the host with `-R host/group/project`, `--host`, or `GITLAB_HOST`; the command errors instead of guessing an instance.

The HOST layers on top of that project resolution, in priority order: `--host <host>` placed **after** the command (an explicit selector that always wins) > `GITLAB_HOST` > the host carried by `-R`/the remote. `--host` alone (no `-R`) targets a self-hosted instance for host-level operations that have no project - `search projects`, `project list`, `api user` - without a project in scope; a project-scoped command still fails loud if no project resolved. A host-only `-R <host>` (naming a host but no group/project) is rejected with a `VALIDATION_ERROR` pointing at `--host`, rather than silently falling through to the default host.

`mr view`, `mr merge`, `mr checks`, and `mr diff` also accept a full merge request URL in place of the IID (e.g. `glab-axi mr view https://gitlab.example.com/group/project/-/merge_requests/42`); the URL's own host/project target the request, unless an explicit `-R` flag overrides it.

`mr view --reviews` adds approval state (who approved, approvals given/required) and discussion-thread resolution counts. `mr threads <iid> [--unresolved] [--full]` lists each discussion thread with its id, resolved state, `file:line` position, and comments; `mr comment <iid> --file <path> --line <n> [--side new|old]` opens an inline thread on a line the MR adds (`new`, the default) or removes (`old`) - GitLab rejects any other position, and the error says how to pick a valid line; `mr resolve` / `mr unresolve <iid> <thread-id>` are idempotent (`already: yes` when nothing changed). `mr diff` prints a bounded per-file summary (path, status, `+`/`-` line counts) by default; `--full` emits the complete reconstructed unified diff. `mr merge --auto` sets GitLab's merge-when-pipeline-succeeds, gated on a pipeline for the MR's current head: when the project has CI/CD turned on and the MR or the project has run pipelines before, or the project requires one, it waits up to 30 seconds for a pipeline on that head (a fresh push has none yet) and fails with `TIMEOUT` without merging if none appears (for an MR whose CI rules run no pipeline, the error offers a deliberate merge pinned with `--sha <head>`), then pins the merge to that head and reports `gated_pipeline` and `gated_sha`. It merges immediately if that pipeline already passed or the project has CI/CD turned off or has never run a pipeline and does not require one, otherwise it defers and reports the scheduled state instead of a merge commit SHA; it cannot combine with `--rebase`. `mr merge --sha <commit>` pins the merge to the head commit you verified: if a push moved the source branch since, GitLab refuses it and the command fails with `CONFLICT` instead of merging unverified code; an already-merged MR counts as done only when its merged head matches the pin, otherwise it also fails with `CONFLICT` (it also cannot combine with `--rebase`, which replaces the head). When GitLab refuses a merge, the error names the specific cause (conflicts, a draft MR, unresolved discussions, missing approvals, a pipeline that hasn't passed, and so on) plus the command that clears it, instead of GitLab's opaque "Branch cannot be merged". `mr list` and `mr view` accept the same `--jq`/`--json` escape hatches as `api` (see below).

```sh
# explicit host + project
glab-axi issue list -R gitlab.example.com/group/subgroup/project

# project from the git remote, host overridden by env
GITLAB_HOST=gitlab.example.com glab-axi mr list

# host-level op on a self-hosted instance, no project involved
glab-axi search projects backend --host gitlab.example.com
```

### Group scope and activity digests

`--group <group[/subgroup]>`, placed after the command, scopes `issue list`, `mr list`, `project list`, `search`, `activity`, and `epic` to a whole group (subgroups included). It cannot be combined with `-R`: two scopes have no defined precedence, so the pair is a `VALIDATION_ERROR`. The host comes from `--host`, `GITLAB_HOST`, or the current directory's GitLab remote, in that order. A single-project command given only `--group` fails loud and names the `-R` it needs rather than picking a project.

`epic` is group-level only. `epic list --group <g> [--state opened|closed|all] [--label] [--search]` and `epic view <iid> --group <g> [--comments] [--issues] [--full]` address epics by their group-scoped IID. Epics are a GitLab Premium feature: a 403 or 404 on an epic path is reported with that hint rather than as an opaque failure.

`activity` replaces the hand-written "paginate five endpoints and filter each on the right timestamp" recipe that progress reports and changelogs usually spell out in prose:

```sh
glab-axi activity --since 2026-08-01 --until 2026-08-31 --tz +08:00
glab-axi activity --since 2026-08-01 --group my-org/platform --sections merged_mrs,releases
```

It renders one block per section - `merged_mrs`, `open_mrs`, `issues_created`, `issues_closed`, `issues_touched`, `releases`, `tags` - each with its own count line, and states the resolved `window:` so the range can be audited. Every section is re-checked client-side on the timestamp that defines it (`merged_at`, `created_at`, `closed_at`, `released_at`): GitLab's `updated_after` only narrows the fetch, and a rebase or a label pass bumps `updated_at` without being work. `issues_touched` excludes issues already listed as created or closed, and folds a burst of issues updated within seconds of each other (a bulk relabel or milestone pass) into a single `bulk_update` row with a count instead of listing each one. Authors are omitted by default; ask for them with `--fields author`. An empty section says so explicitly, and any page failing aborts the whole command - a partial digest that reads as a quiet period is worse than an error.

Dates are `YYYY-MM-DD` (expanded to inclusive whole days in `--tz`, defaulting to the machine's offset) or a full ISO 8601 timestamp passed through unchanged. `issue list`, `mr list`, and `repo commits` accept the same `--since`/`--until`/`--tz` flags, and a `--limit` above 100 pages transparently (`count: 200 of 229 total`).

### Projects and their repositories

`project` addresses the project entity; `repo` reads and writes its git contents.
Together they cover a project's whole lifecycle without dropping to `api`.

```sh
# read without cloning
glab-axi repo commits --ref main --since 2026-09-01 --path backend --limit 20
glab-axi repo file backend/.env.example --ref main
glab-axi repo compare --from v1.2.0 --to main
glab-axi repo compare --from v1.2.0 --to main --full
```

`repo commits` lists newest-first with short sha, title, author, and the commit date in `--tz`; `--fields url,message,full_sha` adds detail. `repo file` decodes the file at `--ref` (default branch when omitted); a long file is head-truncated and the complete text is spilled to a local file reported as `full_file`, so an agent greps it instead of paying for the whole thing in context (`--full` inlines everything). A binary file is rejected with the `api` download command to use instead. `repo compare` prints a per-file summary (path, status, `+`/`-` counts) plus the commit count, and `--full` the reconstructed unified diff, mirroring `mr diff`; a server-side compare timeout is reported as truncation rather than as a complete diff.

```sh
# create a project, seed its default branch, and open a feature branch with a diff
glab-axi project create my-group/my-service --readme
glab-axi repo create-file .gitlab-ci.yml -R my-group/my-service --content-file ci.yml
glab-axi repo create-branch feature-x -R my-group/my-service
glab-axi repo create-file src/app.ts -R my-group/my-service --branch feature-x --content "export const app = 1;"

# tear it down again
glab-axi project delete my-group/my-service --yes
```

`repo create-file` commits a single file directly to `--branch` (defaulting to the project's default branch), creating that branch when the repository is still empty.
Content comes from `--content`, `--content-file`, or piped stdin.
`repo create-branch` branches from `--ref` (also defaulting to the default branch).
Both are idempotent: an existing file or branch is a no-op (`already: true`), never an overwrite.
`repo create-file` writes UTF-8 text only; binary content (images, compiled assets) is rejected with an actionable error rather than silently corrupted.

`project delete` is destructive, so it takes its target as an explicit positional (a numeric project id, or a `[host/]group/project` path) rather than falling back to the resolved project, and it requires `--yes` - it never prompts.
Deleting an already-absent project is a no-op (`already_absent: true`).
The reported outcome is read back from the server, not assumed: on instances with delayed project deletion enabled the project isn't purged immediately, it's renamed and marked for deletion, so the response reports `status: scheduled` plus `purge_after` instead of `status: ok` (deleting an already-scheduled project again is also a no-op, `already: true`).

### Raw API passthrough

Anything the dedicated commands do not cover, reach via `api`. The `{project}` placeholder is replaced with the resolved, URL-encoded project id:

```sh
glab-axi api projects/{project}/members
glab-axi api POST projects/{project}/labels --raw-field name=urgent --raw-field color=#d9534f
glab-axi api projects/{project}/pipelines --paginate
```

To send an array parameter (`scopes`, `assignee_ids`, `iids`, `labels`, ...), name the key with `[]` and repeat it.
A GET carries every value in the query string; any other method sends all the parameters as a JSON body in which each `key[]` becomes a real array, and `--field` values keep their inferred types:

```sh
glab-axi api PUT projects/{project}/issues/7 --field "assignee_ids[]=12" --field "assignee_ids[]=34"
glab-axi api projects/{project}/issues --field "iids[]=1" --field "iids[]=2"
```

A name with brackets, such as `position[base_sha]`, is sent as a nested JSON object on every method except GET and HEAD (those keep the name in the query string). `--raw-field` values stay strings. `--field` infers numbers, booleans, and null, and a value that starts with `{` or `[` is parsed as JSON. A complete JSON body goes through `--input <file>`, or `--input -` to read stdin. The `graphql` path keeps the wrapped CLI's encoding, with fields becoming `variables`. Do not combine `--input` with `--field` or `--raw-field`.

```sh
glab-axi api POST projects/{project}/merge_requests/5/draft_notes --input note.json
```

By default `api` emits TOON with noisy fields stripped. To pull a single field or feed the response to your own tooling, use `--jq` or `--raw`, which both operate on the raw, unmodified JSON:

```sh
glab-axi api projects/{project}/merge_requests/5 --jq .state          # -> opened
glab-axi api projects/{project}/merge_requests/5 --jq .sha             # head SHA
glab-axi api projects/{project} --raw | jq .default_branch
```

`--jq <expr>` applies a jq expression (raw output, like `jq -r`) and needs the `jq` binary on `PATH`; `--raw` (alias `--json`) writes the response body byte for byte and needs nothing. When both are passed, `--jq` wins.

Because `--raw` does not decode the body, a binary response such as a CI job artifact comes through intact when you redirect stdout to a file:

```sh
glab-axi api projects/{project}/jobs/123/artifacts/app.aab --raw > app.aab
```

The GitLab CLI's own short flags work too (`-X POST`, `-F key=value`, `-f key=value`, `-H 'Key: value'`), and `:id` fills in like `{project}`, honouring `-R`. Any other flag, or a stray positional after the path, is rejected rather than dropped: a parameter that silently goes missing answers for the wrong query at exit 0.

`mr list`, `mr view` and `issue view` expose the same `--jq`/`--json` flags, operating on GitLab's raw response and bypassing schema flags like `--full`/`--comments`/`--reviews`:

```sh
glab-axi mr view 42 --jq .detailed_merge_status
glab-axi mr list --state opened --jq '.[].iid'
glab-axi issue view 12 --jq .description > issue.md   # the full body, for editing
```

### Credentials

Cloning or pushing a private project over HTTPS needs a credential.
`auth` reads the one the GitLab CLI already manages, so nothing has to parse its config file - an internal detail that can change without warning.

A credential is **host-scoped**, so `auth` is host-addressed like the other host-level operations: pass `--host <host>`, or let a `-R host/group/project` or the git remote supply it.

`auth status` answers whether a working credential exists, and never prints it:

```sh
glab-axi auth status
```

```
install:
  bin: /usr/bin/glab
  version: 1.53.0
  config_file: ~/.config/glab-cli/config.yml
  default_host: gitlab.com
hosts[2]{host,token,account}:
  gitlab.com,absent,no credential
  gitlab.example.com,present,someuser
help[3]:
  Default host gitlab.com has no working credential, so any command omitting --host targets it - pass `--host <host>` explicitly, or change the default
  ...
```

`account` is who the credential actually authenticated as, not merely what is on disk - a stale token reports `unavailable - <reason>` rather than a misleading green.
`token` reports **presence only**, never any part of a value.

Pass `--host <host>` to scope the report to one host; without it, every configured host is reported.

#### Diagnosing setup

The `install` block answers a question nothing else on the agent surface can: **which binary is this actually driving, and which configuration is it reading**.

That matters because the answer is not always the one you expect.
A machine with two installs of the GitLab CLI on `PATH` - say an OS package early and a much newer snap late - silently drives whichever comes first, with its own config file and its own default host.
When more than one is found, a `shadowed` section names them all:

```
shadowed[2]{path,version,active}:
  /usr/bin/glab,1.36.0,yes
  /snap/bin/glab,1.108.0,no
```

The section only appears when there is a genuine conflict, so seeing it at all *is* the finding.
One binary reachable through several `PATH` entries (`/usr/bin` and `/bin` on a merged-`usr` system) is one install, not a conflict, and is not reported as one.

`default_host` is the other half.
It is the host a command that omits `--host` lands on, so a default pointing at an instance you never authenticated against means a single call that forgets the flag aims at a dead account.
When that host has no working credential, `auth status` says so in `help[]` rather than leaving it to be inferred.

`auth git-credential` is a [git credential helper](https://git-scm.com/docs/gitcredentials): it speaks git's `key=value` protocol on stdin and stdout, so it can be handed straight to git.

```sh
git -c credential.helper='!glab-axi auth git-credential' \
  clone https://gitlab.example.com/group/project.git
```

Two things to know about it:

- **It is the only surface that emits a password**, because that is what the git protocol requires. It is meant for git to consume, not for an agent to read, and whatever invokes it owns keeping that output out of logs, transcripts, and status lines. Use `auth status` whenever the question is "do I have a credential" rather than "give me the credential".
- **It does not emit TOON, and stays silent on failure.** git parses its stdout as credential fields and treats anything else as malformed, so a structured error would break the operation the verb exists to serve. The exit code carries the outcome; `auth status` is where a readable diagnosis lives.

Reading is all it does - `store` and `erase` pass through untouched, and nothing here writes, rotates, or caches a credential.

Note that `GITLAB_TOKEN`, when set, answers for **every** host and overrides the per-host store, so a credential reported under one host may be that environment token rather than an entry for that host.

### Configuration

`config get` reads the GitLab CLI's own configuration, reporting which scope answered:

```sh
glab-axi config get host                                  # global
glab-axi config get api_host --host gitlab.example.com    # per-host
```

```
config:
  key: host
  value: gitlab.com
  scope: global
```

A key that is genuinely unset reads `value: unset`; a read that *failed* errors instead, because "unset" and "could not read" are opposite facts.

**Credential keys are refused.** Any key whose name contains `token` is rejected before the read happens - the underlying CLI will happily print a live token, and this one never does.
Use `auth status` for the question that actually needs answering: whether a credential is present and still works.

`config` is read-only; `config set` and `config list` are deliberately refused, the latter because a bulk dump would carry the per-host token to stdout.

## Development

```sh
npm install
npm run dev -- issue list      # run from source via tsx
npm run build                  # tsc -> dist/
npm test                       # vitest (unit tests mock the glab layer; no network)
npm run lint
npm run format:check
npm run skill:check            # fail if SKILL.md is stale
```

The skill installed in [Step 4](#step-4---teach-your-agent-to-use-it) is generated from the CLI's own help (`npm run skill:build`), and CI fails if it has drifted - commit the regenerated file.

Architecture notes live in [`AGENTS.md`](./AGENTS.md). The short version: every shell-out goes through `src/gl.ts`, which targets GitLab via `glab api` (REST passthrough) - the host through `--hostname`, the project through its URL-encoded path. `GITLAB_HOST` is also set for compatibility, but it is not authoritative when the current directory has an authenticated remote on another host. `src/commands/mr.ts` is the reference template for the per-domain command files.

## Releasing

Every notable change is recorded under `## [Unreleased]` in [`CHANGELOG.md`](./CHANGELOG.md), following the [Keep a Changelog](https://keepachangelog.com/) convention.

Publishing is automated. When a **GitHub release is published**, [`.github/workflows/release.yml`](./.github/workflows/release.yml) builds, runs the test suite, and then runs `npm publish`. Nothing publishes on a plain push or tag - only on a published release, and only if the tests pass. The release's notes are sourced from the matching `CHANGELOG.md` section, which is the single source of truth for what shipped.

The full step-by-step (move Unreleased to a new version, bump `package.json`, tag, create the release, verify the publish) lives in the `glab-axi-release` skill under [`skills/glab-axi-release/`](./skills/glab-axi-release/SKILL.md).

Auth is [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers) (OIDC). There is **no npm token** in this repo and none is needed: the registry mints a short-lived credential from the workflow's GitHub Actions identity, which is why the job requests `id-token: write`. Provenance is signed automatically, so the workflow passes no `--provenance` flag.

> **One-time setup (required):** register the trusted publisher on npmjs.com under Packages -> `glab-axi` -> Settings -> Trusted publishing -> GitHub Actions, matching this repo exactly: organization `karotkriss` (no leading `@`), repository `glab-axi`, workflow filename `release.yml`, environment `npm-publish`. The match is exact - renaming the workflow file or changing the job's environment breaks publishing until the registration is updated. Full details are in the [`glab-axi-release` skill](./skills/glab-axi-release/SKILL.md).

### Testing the publish pipeline without publishing

The workflow has a manual `workflow_dispatch` trigger whose `dry_run` input defaults to **true**:

```sh
gh workflow run release.yml -f dry_run=true
gh run watch "$(gh run list --workflow=release.yml --limit 1 --json databaseId --jq '.[0].databaseId')"
```

(Or use the Actions tab -> Release -> Run workflow.) A dry run does the full checkout, install, build, and test, checks that the resolved Node and npm meet the trusted-publishing floors, then runs `npm publish --dry-run` to pack and validate the tarball. **It never uploads anything.** A real publish happens only when a GitHub release is published.

A dry run **does not verify auth**. `npm publish --dry-run` never contacts the registry for credentials, so it passes the same whether the trusted publisher is registered correctly or not at all. Only a real publish exercises the OIDC handshake; treat a green dry run as "it builds, tests pass, and the tarball is well-formed" and nothing more.

## License

[MIT](./LICENSE) (c) Christopher McKay
