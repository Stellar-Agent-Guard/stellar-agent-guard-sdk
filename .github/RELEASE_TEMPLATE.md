<!--
Release notes template — issue #154.

Manual path, chosen over release-drafter. Copy this file's body into the GitHub
Release editor at tag time; the headings are what make two releases look alike
to a reader, not the prose under them.

Why manual, and not a drafter action: no PR in this repository carries a
label, so label-driven categorisation would draft an empty release, and the
repo pins no action SHAs, so adopting a drafter would be the one workflow
introducing a different pinning discipline. Both are recorded on issue #154.

Sections are the standard Keep a Changelog set. Keep every heading, including
the empty ones, and write "None." under a heading that has nothing in it — a
missing section is indistinguishable from a forgotten one. This body is the
per-tag record; CHANGELOG.md is the cross-version record (issue #6 resolved
"yes", executed in issue #81), and the two must be drafted from the same
commits.

Release details and Provenance record the published artifact (issue #712). Take
them from the publish output as described in docs/releasing.md § "Fill in the
release notes", never from a local `npm pack`.

The type labels match the commit types CONTRIBUTING.md documents as in use:
`feat`, `fix`, `docs`, `chore`, `ci`, `test`.
-->

## What's Changed

<!-- One line, imperative, no "this release". What a user would notice. -->

## Release details

<!-- All four rows are required. A release without a tarball name and an
     integrity hash cannot be checked by the people installing it. -->

| | |
| --- | --- |
| Version | `<x.y.z>` |
| Tarball | `stellar-agent-guard-sdk-<x.y.z>.tgz` |
| npm integrity | `sha512-<from npm view>` |
| SHA-256 | `<from the publish run summary>` |

## Provenance

<!-- What the registry shows for this version, with a link to the publish run.
     Without an attestation, write "None. This version was published without a
     provenance attestation." Never leave it to be inferred. -->

## Breaking changes

<!-- For each break: the old shape, the new shape, and the one-line migration.
     During 0.x a minor release may break. Write "None." when nothing does. -->

## Added

<!-- New public API, new capability. Reference the PR or issue, e.g. (#194).
     Breaking additions go here with a **BREAKING** marker as well as in
     Breaking changes. -->

## Changed

<!-- Behaviour that existing callers can observe and may have to act on:
     changed defaults, widened scope of an event, new required options.
     State the before → after, not just the after. -->

## Deprecated

<!-- Still supported, scheduled for removal, with the version and the
     replacement named. Write "None." when empty. -->

## Removed

<!-- Deleted or newly-refused behaviour. Name what callers must stop using. -->

## Fixed

<!-- Bugs a user could hit. Prefer the symptom over the root cause. -->

## Security

<!-- Vulnerability disclosures, and changes that affect what the guard blocks,
     signs or logs. Write "None." when there are none: a silently empty Security
     section reads as a clean bill of health. -->

## Upgrade Notes

<!-- Anything a user must DO: migration steps, config keys to add, values to
     change. Write "No action required." when there is nothing to do. -->

<!--
Checklist before publishing:

- [ ] `package.json` `version` equals the tag without its `v` — publish.yml
      fails the run otherwise, deliberately.
- [ ] The `npm publish` run for this tag is green.
- [ ] The tarball name, both hashes and the provenance status are filled in from
      the publish output, and no `<placeholder>` is left.
- [ ] Every section is present; an empty one says "None."
- [ ] Every entry above cites a PR or issue number, or is traceable to one.
- [ ] The "Current published version" header in docs/publishing-history.md has
      been bumped to this version.
-->
