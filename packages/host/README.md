# gcb-host

Host-side `gcb`: the broker, configuration, providers and administration commands.

The broker holds the GitHub App private key and mints short-lived, single-repository installation
tokens. It runs outside the container; the container-side [`gcb-client`](https://www.npmjs.com/package/gcb-client) never receives a
long-lived credential.

```sh
npm install --global gcb-host
# writes broker.config.yml and validates the deployment (default mode: host)
gcb init --config broker.config.yml \
  --cert /path/to/app.private-key.pem \
  --allow owner/repo \
  --client-id <client-id> \
  --app-id <app-id>
gcb doctor --config broker.config.yml
gcb daemon --config broker.config.yml
```

## Commands

`gcb app` (alias for `gcb daemon`), `gcb host`, `gcb init`, `gcb config`, `gcb diagnose`,
`gcb doctor`, `gcb authorize`, `gcb stage` and `gcb compose`.

The host broker also serves typed person requests from `gcb-client --as-user <login>` (create,
review, reply, edit and catalogued-action routes), using the `gh-<login>` configuration directory on
this machine. The catalogued-action route is what `gcb gh <action> --as-user <login>` uses; it is
validated against the same action catalog and allowlist, never raw argv.

The same route serves the read-only forge panel actions (`pr inspect`, `repo file`, `repo compare`
and the repository-less `auth status`, whose `gh` side is fixed to `--no-refresh --active`), plus
the person-only repository security advisory read (`advisory view`).
When `auditPath` is configured, the socket daemon writes it. Host auditing is separately opt-in
through `hostAuditPath`, a host-resolved file outside sidecar writable mounts; it uses the same
common action fields and retention settings. Make sure the host service user can create/write the
example directory and file, or host actions are refused with `host audit unavailable`. Host audit
settings require a restart.

See the [repository README](https://github.com/code-vaults/git-credential-broker#readme) for the
configuration reference, allowlist rules and deployment shapes.

## Requirements

- Node.js 24 or newer
- `gh` for the host-broker person routes and catalogued execution (`auth status` needs 2.103.0 or
  newer for its fixed `--no-refresh`; `--active` needs 2.57.0+)
- a GitHub App private key outside every directory the container can write

## License

MIT
