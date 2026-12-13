# Close out and stage it

Two flows, one difference: `stage it` stops at a green, open PR, and `close out`
merges it. Everything before that point is the same command sequence. This page
records the sequence as it actually runs in this repo, with the measured check
names and times.

Both are agent skills (`~/.agents/skills/stage-it`, `~/.agents/skills/close-out`).
The skills describe the policy. This page describes the commands.

## Stage it: the sequence

Run this from a t3 worktree checkout (`/home/jemo/.t3/worktrees/lyric-display-app/<name>`).

```bash
# 1. branch from the real base, not the stale local master
git fetch origin
git switch -c t3/<name> origin/master

# 2. the change, then one focused commit
git add <paths>
git commit -m "docs: ..."          # type(scope): outcome

# 3. dependencies and the local gate (skip step 1's install after the first run)
bun install --frozen-lockfile
bunx vitest run tests/speech/invariants.test.js
bunx vitest run tests/speech/
node --test speech-engine/

# 4. push and open the PR
git push -u origin t3/<name>
gh pr create --base master --head t3/<name> \
  --title "docs: ..." --body-file /tmp/pr-body.md

# 5. wait for the four build-on-push jobs, then read the gate
gh pr checks --watch
gh pr view <N> --json state,isDraft,mergeable,mergeStateStatus,reviewDecision
```

`mergeable: MERGEABLE` plus `mergeStateStatus: CLEAN` plus four green checks is the
ready state. Stop here: unwatch, leave the PR open.

For a full app change, `bun run test` runs the whole vitest suite instead of the
three speech-scoped commands, and `bun run build` catches Vite breaks before CI does.

## Close out: the extra steps

Same steps 1 through 5, then merge and clean up:

```bash
gh pr merge <N> --squash          # no --delete-branch, see below
git push origin --delete t3/<name>
git switch --detach origin/master # the worktree holds the branch you want gone
git branch -D t3/<name>
gh pr view <N> --json state,mergedAt
```

Read the result back. `state: MERGED` with a non-null `mergedAt` is the only
proof that the merge landed.

### Do not pass `--delete-branch` from a worktree

`gh pr merge --delete-branch` (and `gh pr close --delete-branch`) runs
`git checkout master` before deleting. In a worktree that fails:

```
failed to run git: fatal: 'master' is already used by worktree at
'/home/jemo/projects/church_things/lyric-display-app'
```

The PR still merges or closes, so the failure looks cosmetic, but the remote
branch survives. Confirmed in rehearsal: after `gh pr close 101 --delete-branch`
the PR was closed and `git ls-remote --heads origin t3/rehearsal-probe` still
returned a SHA. Delete the branch explicitly with `git push origin --delete`.

The local delete fails too, for the same reason from the other side: the
detached worktree is standing on the branch.

```
$ git branch -D t3/closeout-and-stage-flows
error: cannot delete branch 't3/closeout-and-stage-flows' used by worktree at
'/home/jemo/.t3/worktrees/lyric-display-app/t3-closeout-and-stage-f-c73a6526dbf35849'
$ git switch --detach origin/master
$ git branch -D t3/closeout-and-stage-flows
Deleted branch t3/closeout-and-stage-flows (was 8bd92348).
```

`git switch master` is not an option here either: the main worktree holds it.

## The jj route in the main checkout

The main checkout `/home/jemo/projects/church_things/lyric-display-app` is a
colocated jj + git repo. Every t3 worktree is git-only (one of thirteen has a
`.jj`), so `jj` commands fail there with `There is no jj repo in "."`. From a
worktree, use git.

In the main checkout, two things differ from a plain jj repo:

- **The remote named `origin` is the wrong repository.** jj remotes are
  `origin -> git@github.com:Jemo69/lyric-display-app.git` (the fork this repo was
  built on), `peteralaks -> PeterAlaks/lyric-display-app`, and
  `selah -> Jemo69/selah-display`. Git remotes disagree: git's `origin` is
  selah-display. In jj, always pass `--remote selah`.
- **The trunk bookmark is stale and points at the old remote.** The config alias
  is `trunk() = master@origin`, which resolved to `1b7a4c5b` while
  `master@selah` sat at `7c9a2a5a` (v7.0.0) and the real master was `0426df85`
  (v7.2.0). A `jj git push --dry-run --remote selah --branch master` in that
  state reports a move from v7.0.0 forward to an older commit, which GitHub
  rejects as non-fast-forward.

Fetch before doing anything:

```bash
jj git fetch --remote selah          # default remote jj would use is the old repo
jj log -r 'master@selah' --no-graph -T 'commit_id.short() ++ " " ++ description.first_line() ++ "\n"'
```

After the fetch, `master@selah` matched `origin/master` at `0426df85` and the
dry run reported `already matches master`. Then:

```bash
jj new master@selah -m "docs: ..."
jj bookmark create t3/<name> -r @
jj git push --remote selah --branch t3/<name>
gh pr create --base master --head t3/<name> --title "..." --body-file /tmp/pr-body.md
```

The push and PR half of the jj route was not rehearsed, only the fetch and the
dry-run output above. The git route in a worktree was rehearsed end to end.

## What gates a merge here

`master` has no branch protection (`gh api repos/Jemo69/selah-display/branches/master/protection`
returns 404), so GitHub enforces nothing. The gate is the four jobs in
`.github/workflows/build-on-push.yml`, which triggers on `push` to `**` and
therefore runs on every PR head, including a docs-only one.

| Check name | Runner | Measured on PR #101 | Earlier PRs |
| --- | --- | --- | --- |
| `Invariants and engine conformance` | ubuntu-latest | 52s | 44s, 49s |
| `build-linux` | ubuntu-latest | 2m14s | 2m39s, 2m16s |
| `build-windows` | windows-2022 | 3m45s | 3m12s, 4m2s |
| `build-macos` | macos-latest (longest) | 7m53s | 7m44s, 8m21s |

The first job runs `npx vitest run tests/speech/invariants.test.js`,
`npx vitest run tests/speech/`, and `node --test speech-engine/`. The three build
jobs each `need: test` and then run `npm ci`, a native rebuild of
`better-sqlite3` and `keytar`, `npm run build`, and `electron-builder --publish never`.

Wall clock from PR open to last check green on the rehearsal: 8m48s (opened
19:15:51Z, green 19:24:39Z). Budget nine minutes.

Path-filtered workflows add checks only when their paths change:

- `.github/workflows/build-speech-engine.yml` on PRs touching `speech-engine/**`,
  `shared/speech/**`, or itself. Jobs: `Plugin conformance (speech-engine)`,
  `Build <target>`, `Build release manifest`, `Publish engine release` (tags only).
- `.github/workflows/speech-live-smoke.yml` on PRs touching `speech-engine/**`,
  `shared/speech/**`, `shared/wer.js`, `main/speech*.js`, or itself. Jobs:
  `Real voice -> John 10:10 (Linux whisper)` and
  `Real voice -> John 10:10 (Windows OS on-device)`.

Not merge gates: `build-release.yml` (tag `v*`), `mobile-release.yml` (tag
`mobile-v*`), `nightly-build.yml` (cron, master, `feat/**` with `nightly: build`,
and it ignores `**/*.md` and `docs/**`).

There is no PR template, no review bot, and no Code Owners file. `reviewDecision`
comes back empty, so the review half of the gate is your own diff read plus
`swarm-review`, not a bot you wait for.

## Where this repo differs from the generic skill

1. **jj plus a mismatched git remote.** The skill assumes one remote named
   `origin` that is the repo you push to. Here jj's `origin` is a different
   repository and the target is `selah`. Fetch and push with `--remote selah`.
2. **Worktrees are git-only.** `jj status` in a t3 worktree fails outright. Use
   git there, jj in the main checkout, and never mix the two in one branch.
3. **Local checkout is stale.** Local `master` was `7c9a2a5a` (v7.0.0),
   `origin/master` was `0426df85` (v7.2.0). Always branch from `origin/master`,
   never from local `master`, or the PR carries revert commits.
4. **`gh ... --delete-branch` cannot clean up from a worktree.** It shells out to
   `git checkout master`, which is held by the main worktree. Merge without the
   flag and delete the branch by hand.
5. **Two lockfiles, and only one of them is current.** CI installs with
   `npm ci` against `package-lock.json`. Local work uses `bun` against
   `bun.lock`. Git history shows `bun.lock` moving with feature commits
   (`aaa869a9`, `e85b356d`) while `package-lock.json` only moves in release
   commits (`chore: release v7.2.0`, `v7.1.0`). A dependency added with
   `bun add` leaves `package-lock.json` behind, and the next CI run fails at
   `npm ci` with an out-of-sync lockfile. Dependency changes need both files:
   `bun install` then `npm install --package-lock-only`, committed together.
6. **The Electron build is the clock.** Three native installer builds on two OS
   families dominate the wait. Run the speech-scoped tests locally first; they
   take 2s, 18s, and 6s and catch the failure that blocks all three builds.
7. **Merging is not configured.** Both squash (PR #99, one parent) and merge
   commits (PR #100, `Merge pull request #100`) exist on master, and all three
   merge methods are enabled. Squash a single-commit PR; use `--merge` only when
   the commit sequence matters.

## One command per flow

The human says `stage it` or `close out` and the agent runs the sequence above.
The single command that ends each run:

- **Stage it:** `gh pr checks <N> --watch` (last command that changes nothing, then stop with the PR open and green).
- **Close out:** `gh pr merge <N> --squash` then `git push origin --delete <branch>`.

## Rehearsal record

Both flows were rehearsed on `t3/rehearsal-probe`, a one-line
`docs/rehearsal-probe.md` addition, from `origin/master` at `0426df85`.

- `git push -u origin t3/rehearsal-probe` succeeded.
- `gh pr create` returned https://github.com/Jemo69/selah-display/pull/101.
- `gh pr checks --watch` reported all four green. Run:
  https://github.com/Jemo69/selah-display/actions/runs/49152072428
- The gate read `{"state":"OPEN","isDraft":false,"mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","reviewDecision":""}`,
  the stage-it terminal state.
- The close-out cleanup was rehearsed as `gh pr close 101 --delete-branch`, which
  closed the PR and left the remote branch in place. `git push origin --delete
  t3/rehearsal-probe` removed it, `git branch -D` removed the local one, and
  `git ls-remote --heads origin t3/rehearsal-probe` then returned nothing.
- The jj facts above were reproduced in the main checkout with
  `jj git remote list`, `jj log -r 'master@origin'`, `jj log -r 'master@selah'`,
  `jj git push --dry-run --remote selah --branch master`, and
  `jj git fetch --remote selah`.
- Local gates on the rehearsal checkout: 39 tests in `tests/speech/invariants.test.js`,
  574 in `tests/speech/`, 141 in `speech-engine/`, all passing, after
  `bun install --frozen-lockfile` (774 packages, 9.65s, server deps via the
  `postinstall` npm step).

The real close-out for this page was https://github.com/Jemo69/selah-display/pull/102,
merged as `10971333` at 2026-12-13T19:36:24Z with all four checks green
(`Invariants and engine conformance` 51s, `build-linux` 1m52s, `build-windows`
4m8s, `build-macos` 7m43s; 8m29s from PR open to last green). Its branch deletion
surfaced the local `git branch -D` failure documented above.
