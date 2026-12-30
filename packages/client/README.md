# gcb-client

Container-side `gcb`: the git credential helper and the client for a host-side `gcb-host` broker.

The container holds no long-lived GitHub credential. `git push` asks this client, which asks the
broker over a unix socket; the broker returns a short-lived installation token, and the helper hands
it to Git for that push. The token expires; it is not stored in the container.

```sh
npm install --global gcb-client
gcb setup
```

`gcb setup` configures this environment's git to use the broker as a `!gcb` credential helper.

## Commands

- `gcb setup`, `gcb probe`, `gcb logs`
- `gcb pr ...` — pull-request actions through the selected primary shorthand
- `gcb <domain> ...` — catalogued action shorthands from the selected primary (for example
  `issue`, `discussion`, `run`, `repo`, `search`)
- `gcb gh ...` — run a catalogued action explicitly
- `gcb gh pr ...` — run the explicit `gh` pull-request route with its catalogued subcommands
  (`create`, `edit`, `review`, `threads`, `reply`, ...)
- `gcb gh pr inspect`, `gcb gh repo file`, `gcb gh repo compare`, `gcb gh auth status` — fixed
  read-only forge panel actions (JSON for `pr inspect`, raw file text, a pinned diff, and host
  login status)
- `gcb gh advisory view <ghsa>` — fixed repository security advisory read (`gh` has no advisory
  command; this calls the official REST endpoint through `gh api` and requests
  `repository_advisories: read`)

`GCB_PRIMARY` selects the CLI adapter for catalogued shorthands. The default is `gh`; an unsupported
name fails closed. `gcb gh` is the explicit `gh` route. The host broker still performs the action.
Top-level `gcb --help` lists the selected primary's declared domains; `gcb <domain> --help` asks
that primary for its commands.

`gcb gh` accepts both person forms: bare `--as-user` for actions the app broker can run with the
person identity, and `--as-user <login>` to run the catalogued action through the host broker with
that gh account.

## Requirements

- Node.js 24 or newer
- a running `gcb-host` broker, reachable through `GIT_BROKER_SOCKET` or `gcb setup`

See the [repository README](https://github.com/code-vaults/git-credential-broker#readme) for the
full configuration and deployment guide.

## License

MIT
