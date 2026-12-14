# git-guard

A `PreToolUse` hook that reads every Bash command before Claude runs it and steps in on risky git, `gh` and publish commands. Everything else passes without a decision, so the normal permission rules apply.

## What it does

| Command | Answer |
|---|---|
| `git commit`, `git push`, merge or rebase on a feature branch | passes |
| commit, merge, rebase or push on the default branch (`main`, `master`, `origin/HEAD`, `init.defaultBranch`) | asks the user |
| `gh pr merge`, `tdd-flow merge-pr` | asks the user, except for a branch of a running `autopilot --merge` (permit, 24 h); `merge-pr` with `approvedByPerson` (the tdd-flow status pane's merge PR button) always asks |
| `tdd-flow merge-spec` | asks the user (only the tdd-flow status pane's merge button runs it unasked, outside Bash) |
| `git tag`, `git cherry-pick`, `gh release ...`, `gh api` calls that merge or move refs | asks the user |
| `--no-verify`, `git push --all/--tags/--delete`, a remote other than `origin`, `GIT_*` variables, `git -c`, `--git-dir` | asks the user |
| `npm/pnpm/yarn publish`, `npm version`, `changeset publish`, Maven deploy/release, Gradle publish | asks the user |
| force-push (`--force`, `-f`, `--force-with-lease`, `--mirror`, `+refspec`), `git reset --hard` | denied |
| a command the guard cannot read | denied with an instruction how to rewrite it |

### Commands the guard cannot read

To check a commit or a push the guard has to know the repo and the branch. It cannot when:

- the directory comes from a shell variable or `$(...)` (`git -C $W commit`), `cd -`, `pushd` or `popd`;
- the command runs through a wrapper (`bash -c`, `eval`, `xargs`, `sudo`, `watch`, ...);
- git or gh is called by path (`/usr/bin/git`);
- the branch changes earlier in the same command (`git switch -c x && git commit`);
- the push target is computed, or a push has no refspec and no upstream.

Such a command is usually harmless, so the guard does not ask the user. It denies the command and tells Claude how to write it in a readable form. The rewritten command is then checked as usual: a feature branch passes, the default branch asks. An unattended session therefore does not wait for the user because of a command the guard could not read.

`env`, `time`, `nice`, `nohup`, `command`, `timeout` (and Homebrew's `gtimeout`) and `stdbuf` (`gstdbuf`) only change the environment, the priority, a time limit or the buffering, so the guard looks through them and checks the command behind: `env -u CI npm run test:e2e` passes, `env -u CI git commit` on the default branch asks. An option the guard does not know (`env -S`, `env -C`, `command -p`) keeps the wrapper rule, and `command -v git` is a lookup.

One form is resolved instead of sent back: a variable set to a literal absolute path at the very start of the command.

```bash
W=/abs/path/to/worktree; git -C $W add file && git -C $W commit -m "..."
```

The variable is not trusted when it is assigned twice, mentioned again later (`read W`, `unset W`), set inside a condition or parentheses, quoted, used inside single quotes, a name the shell manages (`PWD`, `IFS`, `PATH`, ...), or when the command contains `source`, `.`, `eval` or `IFS`.

## Install

```
/plugin install git-guard@marek-plugins
```

The hook needs `node` and `git` on the `PATH`.

## Files

```
hooks/hooks.json                      registers the hook (PreToolUse, matcher Bash)
hooks/scripts/guard-git-publish.cjs   the guard
tests/guard.test.cjs                  node:test tests on temporary git repos
```

## Tests

```bash
node --test plugins/git-guard/tests/*.cjs
```
