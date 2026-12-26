# Working with Bun

Bun 1.5 installs Backup's packages and runs its scripts. Node.js stays on PATH, because the scripts
themselves run on it: Vitest, Wrangler, esbuild, the restore CLI and the files in `scripts/`. The
deployed Worker runs in workerd.

```sh
bun install --frozen-lockfile
bun run verify
```

Use `bun run <script>`, with `run`. `bun build`, `bun test` and `bun check` without it are commands
of Bun's own, and `bun test` would run Backup's Vitest suites without their setup.

A command for one package names its folder: `bun run --cwd packages/core test`. In a package's
folder, `bun run wrangler …` runs the Wrangler version pinned in `bun.lock`.

## Changing dependencies

- Pin exact versions. A version shared by several packages goes in `workspaces.catalog` in the root
  `package.json`, and packages refer to it as `catalog:`.
- `bunfig.toml` refuses a version younger than 3 days: a poisoned release is usually found within
  hours to a few days. An exception is a package in `minimumReleaseAgeExcludes`, with its reason in
  a comment. A fix for a known security hole does not wait: add the package there in the same pull
  request, with the GHSA or CVE id in the comment, and take it out once that version is 3 days old.
- **Bun applies that rule when it resolves a version, not when it installs from `bun.lock`.** A
  frozen install, in CI too, accepts a younger version that the lock already holds. Look at the
  newly locked versions when you review a pull request.
- Only the packages in `trustedDependencies` (esbuild and workerd) may run install scripts.
- `scripts/install-policy.test.mjs` checks these rules, and that `bun.lock` keeps the fields that
  choose the right Linux binary. Dependabot's updates drop those fields. When that test fails on
  one, start a branch from the latest `main` and run `bun run repair:lock <number>` with the pull
  request's number. It takes over the changes to `package.json` files, makes the lock again from
  `main`'s, and stops at a version or hash that neither the pull request nor `main` has. Open the
  result as a pull request of its own and close Dependabot's.

`bun run audit:dependencies` reads what the npm registry reports for `bun.lock`. A critical finding
always fails. So does a high one: Bun's report leaves out the paths that an exception in
`scripts/dependency-audit-policy.json` has to match, so a high finding is fixed, not accepted.

## Overrides

`overrides` in `package.json` keep dependencies of dependencies on patched versions:

| Package | Kept at | Why                                                                                         |
| ------- | ------- | ------------------------------------------------------------------------------------------- |
| `ws` 8  | 8.23.0  | GHSA-37g9-w4hg-h9qr. It only comes in through miniflare, for Wrangler and the Worker tests. |
