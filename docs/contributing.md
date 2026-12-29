# Contributing

See [CONTRIBUTING.md](../CONTRIBUTING.md) for coding standards, PR workflow, and the one-commit-per-file convention.

- GitHub Issues: <https://github.com/Stellar-Agent-Guard/stellar-agent-guard-sdk/issues>
- Backlog Labels: `tier:blocker`, `tier:maintainer-decision`, `tier:enhancement`, `scope:sdk`

## Documentation links

The link checker covers the root Markdown files (including `README.md`) and
`docs/**/*.md`. Relative links and anchors are checked on documentation pull
requests; external URLs in that same subset are probed by the weekly scheduled
sweep and reported without failing it for vendor downtime. GitHub links to the
SDK, contracts and dashboard repositories are additionally checked against the
current `Stellar-Agent-Guard` owner on every link-check run.
