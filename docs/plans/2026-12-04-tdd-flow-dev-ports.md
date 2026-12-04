# Local ports that never collide (design)

Date: 04.12.2026. Approved by the owner in chat (approach A, order below).

## Why

Locally developed projects fight over ports. On 04.12.2026 spec 54 of symple-crm could not run its e2e suite because
another project's backend held port 8080, and spec 112 then ran its e2e suite against the backend and database of
spec 54. Every project hard-codes the usual ports (8080, 3000, 5432), and tdd-flow lets only one worktree of a repo run
e2e at a time because of that.

## Goals

- Any number of e2e runs at the same time: several specs of one project, several projects.
- Each project can be started by hand next to the others, on addresses that stay the same.
- A hand-started app and a test run never take each other's port.

## Non-goals

- Server deployments and CI keep their ports (one run per machine there).
- No service that has to run all the time, and no leasing of ports to test runs.

## Approaches considered

- **A (chosen): a port block per project for hand-started apps, free ports from the system for tests.** Nothing runs
  permanently; tests need no bookkeeping; the one file changes only when a project is set up.
- B: every test run also leases a block from a shared file. Predictable addresses for runs, but locking, release and
  cleanup after crashed runs: a registry that goes stale.
- C: a router in Docker with host names (`crm.localhost`). Comfortable, but a permanent service, Java backends run
  outside Docker, and the Google login is bound to fixed addresses. Too large for the problem.

## Design

### 1. Port blocks (hand-started apps)

- One file per machine: `~/.claude/dev-ports.json`, outside every repo.
- A project is its main checkout's path. It gets a block of 100 ports, the first free one from 10100 up
  (10100-10199, 10200-10299, ...). Blocks end below 49152: the system and Docker hand out free ports from
  49152-65535, so a test run can never take a port of a block, even while the app is not running.
- The layout inside a block is the same everywhere: `+0` web, `+10` backend, `+20` database, `+30` and up other
  services (mail, storage, login). symple-crm: web 10100, backend 10110, database 10120.

```json
{ "version": 1, "first": 10100, "blockSize": 100,
  "projects": { "/Users/me/Projects/symple-crm": { "name": "symple-crm", "base": 10100 } } }
```

### 2. `tdd-flow ports`

- Prints the block of the current project; assigns the first free one when the project has none. The only writer of
  the file. Works from the main checkout and from a worktree (both are the same project).
- With `{"write": true}` it also writes the line `dev ports:` into `.tdd-flow/stack.md` when the line is missing.
- Called by the stack-detector agent when it writes a new profile, so `/tdd-flow:product` and the first
  `analyze-requirements` of an existing project both end with a block.

### 3. The rule for projects

- No port literal in code or configuration: a variable everywhere, with the block's port as the default.
- The e2e suite starts everything it needs itself (database, backend, web) on free ports from the system, under its
  own compose project name, and removes it afterwards. It does not rely on something already listening.
- CI is unchanged.

### 4. tdd-flow e2e step

- `e2e isolated: yes` in `stack.md` says the project's e2e suite follows the rule. tdd-flow then runs the e2e suites
  of several worktrees at once. Without the line the one-at-a-time turn stays.
- The stack-detector lists port literals it finds in compose files, test configuration and local profiles in
  `fixed ports:`.

### 5. Projects

| Project | Change | Size |
|---|---|---|
| symple-crm | 8 fixed ports in `compose.yaml`, `application-local.yml`, the Playwright configuration and e2e tests; e2e starts its own stack | large, a spec through tdd-flow |
| plyn | 3000 and 5432/5433 in compose files and scripts (not `deploy/`) | small |
| pojistneudalosti | 8080 and 3000 in the backend | small |

## Order

1. tdd-flow: sections 1, 2 and 4 (this repo).
2. symple-crm.
3. plyn, pojistneudalosti.

## Owner's decisions and mine

- Owner: approach A; both goals (tests and hand-started apps); the order.
- Mine, open to change: the file's place, block size 100 from 10100, the layout inside a block, the labels
  `dev ports`, `e2e isolated` and `fixed ports`.

## To verify when planning the projects

- How Playwright starts several servers and passes them free ports.
- How a published port that Docker chose is read back (`docker compose port`).
