# AgentWorkspace CodeGraph

Maintained branch: `agentworkspace` at `doomsday1906/codegraph`.
`upstream` is `colbymchenry/codegraph`; this branch is based on release v1.6.7 (`1dd70eb2f9987e2110f8962557f467f6107a94ae`).

This is Andrew's Linux/WSL source checkout. The installed command is
`~/.local/bin/codegraph`; immutable runtimes live under
`~/.local/share/codegraph/releases`. Do not patch installed JavaScript or use
the global npm package as our update route. The old npm installation may remain
while existing sessions still depend on it; retire it through npm only after
checking that no live processes need its files. Keep project `.codegraph/` data.

The source keeps WAL bulk indexing safe with retained readers, supports a shared
`maxSourceFileSizeBytes` in each project's `codegraph.json`, and recovers old size
exclusions and incoming callers during sync. Our default stays at 2 MiB to preserve
already-indexed large files in existing worktrees and bound index and resolver
reads. Upstream v1.6.7 defaults to 4 MiB.
AgentWorkspace also commits an explicit 2 MiB project setting.
CLI/MCP status and explore responses expose remaining size exclusions.
`__tests__/source-indexing.test.ts` exercises these through normal `npm test`
and deployment's staged-runtime checks. `source-compatibility.test.cjs` keeps
fork-specific runtime identity, the 2 MiB compatibility default and native-kernel
installation checks.
`query-pool.test.ts` runs against the staged runtime before activation,
including idle memory retirement, regrowth, and worker teardown.
`kernel-wide-comments.test.ts` bounds native and forced-WASM parser regressions and verifies all
documentation, symbols and references survive long module and body comment runs.

Deploy a clean, pushed commit with the networked production parent:

```sh
aw run --project codegraph -- npm run deploy:local -- <full HEAD commit>
```

The parent keeps the git guards, the staged `upgrade --check` fetch and the
atomic activation. Its dependency/build/test children run through the
workstation SafeTest wrapper instead (discovered as the nearest ancestor
`scripts/safe_test.py`, override with `CODEGRAPH_SAFE_TEST`), from this
maintained source checkout as cwd; the staged install uses
`npm ci --prefix <release>/lib ...` from that same source cwd so SafeTest's
download exception applies and the install lands in the exact new release.
A child that fails leaves `current` untouched, as before.

Deployment builds the complete app, checks the source fixes, stages an independent
runtime below `~/.local/share/codegraph/releases`, and checks the staged runtime
before atomically switching `current`. `~/.local/bin/codegraph` launches that
immutable release. CLI, MCP and lifecycle use this same command. The installed
package records its source path and exact commit. Existing processes and indexes
stay untouched; new processes use the activated version. The release it replaced
remains available for rollback. Older releases are removed once no running process
was started from them.

`codegraph upgrade --check` checks the maintained branch. `codegraph upgrade`
fast-forwards the clean source checkout from `origin/agentworkspace`, then builds,
tests and installs it. `--force` rebuilds the same commit. It never installs a
stock upstream package. Updating the separate global npm package cannot replace
the maintained release or its launcher.

To incorporate an upstream release, fetch `upstream`, merge the desired release
tag into `agentworkspace`, resolve any conflicts while retaining the fixes, run
the affected tests, review the diff, commit and push. Then use `codegraph upgrade`.
A failed fetch, merge, build or regression check leaves the installed release
active. Source changes that fail checks remain available for repair in Git.

v1.6.7 discovers JavaScript and TypeScript fields when it reads the source.
Use `codegraph index <project>` once for an existing project when you need
those results. The upgrade itself does not re-index projects. Before a
re-index, let active clients finish and check `codegraph daemon` for that
project. An older daemon with active sessions retains its writer lock. New
sessions can read the existing index and retry when that daemon exits.

After activation, compare `codegraph upgrade --check` with the reviewed SHA
and run `codegraph --version`. Use an owned project to check a re-index and
query through the launcher. The previous runtime remains under `releases/`;
rolling it back also changes which version new processes start, so leave
indexes rebuilt with v1.6.7 alone until their readers are compatible.

## Commits and contributions

- Keep a commit focused on one change, with an imperative title explaining the
  fix. Commit source and its regression test together. Keep general CodeGraph
  fixes separate from our deployment code and fork/workstation instructions.
- Work on `agentworkspace` for a small owned change; use an owned topic branch
  for concurrent or larger work. Preserve unrelated changes and review every
  changed line before merging into `agentworkspace`. Use normal merges or
  fast-forwards; do not rewrite published history.
- After **every** commit, immediately push the owned branch to `origin` and
  verify that `git ls-remote origin refs/heads/<branch>` contains that commit.
  Pushing a topic branch does not install it. Deployment accepts only a clean,
  pushed `agentworkspace` commit.
- Run the smallest affected tests through the workstation wrapper:
  `python3 /home/andrew/AgentWorkspace/scripts/safe_test.py run -- <command>`.
  Runtime changes must also work through the normal CLI/MCP route. Instruction
  and documentation changes need a diff/command review, not an app rebuild.
- Leave the package version to the upstream release process; deployed fork
  identity is the exact Git commit. Do not publish npm packages or release tags
  as part of an ordinary fix.

## Upstream PRs

No upstream PRs unless Andrew asks for one.

Keep our fixes installed. Remove a fork fix only after an upstream **release**
includes it and the same regressions pass on that release. Our local deployment
integration can remain separate.
