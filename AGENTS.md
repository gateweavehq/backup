# AGENTS.md

Guidance for AI coding agents (and humans) working in this repository.

## The project

Gateweave Backup makes scheduled, encrypted backups of Cloudflare data (D1, Durable Objects'
SQLite, R2 and KV), can keep a copy outside Cloudflare, and tests its restores. Read
[docs/architecture.md](docs/architecture.md) first, [docs/format.md](docs/format.md) before
touching anything that reads or writes a repository, and
[docs/app-entrypoint.md](docs/app-entrypoint.md) before changing what an app's `Backup`
entrypoint is asked.

## Repository map

| Path            | What lives there                                                        |
| --------------- | ----------------------------------------------------------------------- |
| `packages/core` | The repository format: keys, sealing, chunking, SQLite dumps, retention |
| `apps/worker`   | The Worker: the backup Workflow, restore tests, alerts, the catalog     |
| `packages/cli`  | The restore CLI: reads a repository with the key, writes files back     |
| `docs/`         | Architecture, the format, deploying, restoring, an app's entrypoint     |
| `scripts/`      | `keygen`                                                                |

## Commands

Requirements: Node.js 26 (see `.node-version`; 22.13+ works) and Bun 1.5. Bun installs packages and
runs scripts, and the scripts run on Node: see [docs/bun.md](docs/bun.md). Always write `bun run`,
since `bun build` and `bun test` are commands of Bun's own.

| Command             | Purpose                                                |
| ------------------- | ------------------------------------------------------ |
| `bun install`       | Install dependencies                                   |
| `bun run check`     | Biome lint and format (`bun run format` fixes most)    |
| `bun run lint`      | Oxlint with types: promises nobody waits for           |
| `bun run typecheck` | Type-check every package                               |
| `bun run test`      | Run every test suite                                   |
| `bun run verify`    | Everything CI runs                                     |
| `bun run keygen`    | Print a new master key                                 |
| `bun run build`     | Bundle the restore CLI into one file (docs/restore.md) |

## Invariants

1. **The format is a contract.** docs/format.md describes every object a repository holds. Code
   follows it; a change to it is a new format version, never an edit to version 1.
2. **Old backups always restore.** A test reads repositories made by earlier code. Never weaken it.
3. **The key never leaves the owner's hands.** Nothing writes the master key, a derived key or a
   plaintext chunk anywhere but memory. A restore test's rows go into a Durable Object's SQLite only
   inside a transaction that is always rolled back. Errors name objects, never their contents or
   the key.
4. **Never restore over live data.** Restores write to a new database or bucket. The CLI only reads
   a repository and writes only files that aren't there yet.
5. **Sealing is authenticated.** Every blob is AES-GCM with its label in the additional data.
   Never add a path that reads plaintext without opening it.

## Code style

- TypeScript is strict, with `noUncheckedIndexedAccess`. Avoid `any` and non-null assertions.
- Biome formats: tabs, 100 columns, double quotes. Don't hand-format; run `bun run format`.
- `packages/core` runs in Workers and Node alike: Web Crypto, streams and `TextEncoder` only.
- Prefer `#private` fields, named exports and small modules.
- Comments explain why, not what.
- Dependencies are pinned to exact versions, shared ones in `workspaces.catalog` of the root
  `package.json`, and a new version must be 3 days old ([docs/bun.md](docs/bun.md#changing-dependencies)).

## Testing

- Test behaviour through public APIs. Every bug fix gets a test that fails without it.
- SQLite dump tests run against real SQLite (`node:sqlite`) and restore what they dump.
- `packages/cli` tests run the CLI against a repository in a folder and behind a stand-in S3
  server, restore it, and run the bundle with Node as an owner would.
- `apps/worker` tests run in workerd (`@cloudflare/vitest-plugin`): a real Workflow backs up a real
  D1 database into R2, and the test restores it into another. Restore tests run in a real Durable
  Object. workerd has no jurisdictions, so the tests leave `JURISDICTION` empty. Their key is public
  and only theirs. A stand-in app (`test/app-worker.js`) offers its Durable Objects through a
  `Backup` entrypoint as Track does, and a `Seed` one for the tests to fill them.
- The example in docs/app-entrypoint.md is `test/example-app.ts`, word for word; a test fails when
  they differ, so change both together. It runs as a Worker of its own in the tests
  (`test/example-worker.js` adds what they need), compiled by `vitest.config.ts`.
- A Workflow step's error comes back with its class name in front; the catalog stores it without.
- Alert tests send to stand-ins: an `EMAIL` binding and a `fetch` of the test's own, never Email
  Service or the network.

## Git

- Conventional Commits, explaining why in the body. Changes land through pull requests with a
  green `check`; fill in the template. Pull requests leave `CHANGELOG.md` alone: a maintainer
  writes a version's entry when releasing it.
- Commits, pull requests and comments carry no AI attribution: no `Co-authored-by` naming an AI, no
  "Generated with" line and no session link.
