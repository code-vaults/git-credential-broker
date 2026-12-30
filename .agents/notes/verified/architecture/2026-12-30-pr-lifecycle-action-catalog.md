# Pull-request lifecycle as catalogued `gcb gh pr` actions

Status: built. This reverses the earlier roadmap decision that the flag-only lifecycle stays on
top-level `gcb pr`.

## The problem

The flat `gcb pr` lifecycle (`--head`, `--number`, `--reply-to`, `--resolve`, `--edit`, `--comment`)
was a built-in client command that bypassed the selected primary's catalog. That made top-level
`gcb pr` mean two different things: a catalog shorthand for `pr view`/`pr create` and a native
flag-only command for the lifecycle operations `gh` does not expose as subcommands. The same argv
space could route differently depending on which subcommand it named.

The lifecycle operations also belonged in the action catalog so both broker routes could validate
their inputs, mint the right identity and use the same fixed request shapes.

## The decision

- Top-level `gcb pr` is only the selected primary's catalog shorthand. It has no built-in branch.
- The flat lifecycle flags belong to the explicit `gcb gh pr` route:
  `gcb gh pr --head … --title …`, `gcb gh pr --number … --approve`,
  `gcb gh pr --number … --reply-to …`, `gcb gh pr --number … --threads`, and so on.
- `gcb gh pr <subcommand>` stays catalogued. A subcommand is never re-read as a flat lifecycle flag
  list; flat translation runs only when the command is absent or begins with `-`.
- Internal lifecycle operations remain catalogued actions: existing `pr:create`, `pr:edit`,
  `pr:review` and `pr:review-by-id`, plus `pr:threads`, `pr:status-report`, `pr:review-comment`,
  `pr:reply`, `pr:review-comment-edit` and `pr:resolve`.
- There is no top-level alias for the removed `gcb pr --…` flag form. The explicit form is the
  documented route.

## Mechanics

- `packages/client/src/commands/pr-flags.ts` owns the flat flag vocabulary, validates it and maps
  it to a catalog action. `gcb gh pr --…` translates and recurses into the normal `runGh` path.
- Requests whose body is a fixed JSON document use `ApiSpec.jsonBody` and `apiRequestBody` instead
  of splicing caller text into a shell-like argv. Thread resolution carries a fixed GraphQL
  document and a repository/pull-request ownership guard before the mutation.
- `flags.inputOnly` keeps flags such as a file/line/side selector from reaching `gh`; the catalog
  builds the request from validated values.
- The generated action-permission table in `README.md` is produced from the catalog
  (`yarn docs:actions`).

## Verification

- `test/unit/actions.test.ts` covers the catalogued action names and the read-only permission
  rule. `test/unit/gh.test.ts`, `test/unit/gh-read-actions.test.ts`, `test/unit/pr-review.test.ts`
  and `test/unit/github-app.test.ts` cover fixed argv/body shapes, output shaping and GraphQL
  guards.
- `test/unit/commands.test.ts`, `test/unit/pr-identity.test.ts`,
  `test/unit/threads-command.test.ts` and `test/unit/gh-command.test.ts` cover the explicit
  `gcb gh pr` flag translation, identity routing, help/validation and unreachable-broker exit
  behavior.
- `test/unit/primary.test.ts` covers top-level catalog shorthands and keeps the explicit `gh`
  route independent of a bad configured primary.
- Full `yarn check` runs typecheck, build and all tests.
