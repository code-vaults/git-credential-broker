# Pull-request lifecycle as catalogued `gcb gh pr` subcommands

Status: built. This reverses the earlier roadmap decision that the flag-only lifecycle stays on
top-level `gcb pr`, and the intermediate build that kept flat lifecycle flags on `gcb gh pr`.

## The problem

The flat `gcb pr` lifecycle (`--head`, `--number`, `--reply-to`, `--resolve`, `--edit`, `--comment`)
was a built-in client command that bypassed the selected primary's catalog. That made top-level
`gcb pr` mean two different things: a catalog shorthand for `pr view`/`pr create` and a native
flag-only command for the lifecycle operations `gh` does not expose as subcommands. The same argv
space could route differently depending on which subcommand it named.

The lifecycle operations also belonged in the action catalog so both broker routes could validate
their inputs, mint the right identity and use the same fixed request shapes.

A later review asked for `gh`'s own command style rather than a second flag vocabulary: `gh` names
lifecycle operations as subcommands and takes the pull request number as a positional, not as
`--number`. Keeping the flat form on `gcb gh pr` preserved a command shape gh itself does not use.
The user decided to remove it outright, with no compatibility layer.

## The decision

- Top-level `gcb pr` is only the selected primary's catalog shorthand. It has no built-in branch.
- The explicit `gcb gh pr` route uses catalogued subcommands only:
  `gcb gh pr create`, `gcb gh pr edit <number>`, `gcb gh pr review <number>`,
  `gcb gh pr review-comment <number>`, `gcb gh pr reply <number> <comment>`,
  `gcb gh pr review-comment-edit <comment>`, `gcb gh pr threads <number>`,
  `gcb gh pr resolve <thread>`, and the existing `gh pr` subcommands.
- The flat flag form is removed with no alias: `--head`/`--base`/`--title`/`--body` without a
  subcommand, `--number`, `--comment`, `--file`/`--line`/`--side`, `--review-comment`,
  `--reply-to`, `--edit`, `--resolve`, `--status`, `--threads`, `--approve`, `--request-changes`
  and `--id` are not accepted at the `gcb gh pr` top level.
- Internal lifecycle operations remain catalogued actions: existing `pr:create`, `pr:edit`,
  `pr:review` and `pr:review-by-id`, plus `pr:threads`, `pr:status-report`, `pr:review-comment`,
  `pr:reply`, `pr:review-comment-edit` and `pr:resolve`.
- The remote-qualified `origin:feature` / `upstream:main` shorthand belongs to the removed flat
  layer. The documented fork spelling is GitHub's own `--head <owner>:<branch>` with `--base
  <branch>`.

## Mechanics

- `packages/client/src/commands/pr-flags.ts` and its flat flag vocabulary are deleted. Validation,
  `--body-file` conversion, identity selection and request construction stay in `runGh` and the
  action catalog.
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
- `test/unit/pr-identity.test.ts`, `test/unit/threads-command.test.ts` and
  `test/unit/gh-command.test.ts` cover the catalogued `gcb gh pr` subcommands, identity routing,
  help/validation and unreachable-broker exit behavior. `test/unit/pr-identity.test.ts` also
  asserts that the removed flat flags are refused.
- `test/unit/primary.test.ts` covers top-level catalog shorthands and keeps the explicit `gh`
  route independent of a bad configured primary.
- Full `yarn check` runs typecheck, build and all tests.
