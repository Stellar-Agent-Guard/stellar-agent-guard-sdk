# Bundler compatibility

The package is ESM-only and exposes two subpaths in its `exports` map. This page
says which one a browser build may import, which bundlers were actually run for
this page, and what the failure looks like when a browser build reaches the
Node-only subpath. For the broader runtime matrix, see
[runtime-support.md](runtime-support.md).

## Subpaths

| Import | Resolves to | Browser-safe | Why |
| --- | --- | --- | --- |
| `stellar-agent-guard-sdk` | `dist/index.js` | Yes | The root entry has no `node:*` built-in in its graph; `npm run test:browser` bundles it for a browser target and fails on any Node built-in. |
| `stellar-agent-guard-sdk/fs` | `dist/fs.js` | No | It reads and writes files through `node:fs/promises` and `node:path`. It is for CLIs, servers and build scripts. |

## Matrix

"Verified" means the behaviour was observed by running the tool for this page (or
is gated in CI). "Not run" means the row is what the `exports` map implies and has
not been executed here; treat it as a shape claim.

| Bundler / runtime | Root entry | `./fs` in a browser build | Status |
| --- | --- | --- | --- |
| esbuild, `platform: "browser"` | Bundles | Fails: `node:fs/promises` and `node:path` cannot be resolved (error below) | Verified (root entry gated by `npm run test:browser`) |
| esbuild, `platform: "node"` | Bundles | Bundles | Verified |
| Node.js ESM (`>=24`) | Imports | Imports | Verified (`npm run test:exports`) |
| Vite (client build) | Expected to bundle | Expected to fail or externalise `node:*` for the browser | Not run |
| webpack 5 (`target: "web"`) | Expected to bundle | Expected to fail on the `node:` scheme unless polyfilled or aliased | Not run |

## Observed error for a browser `./fs` import

Bundling the `fs` entry (`src/fs.ts`, the source of `dist/fs.js`) with esbuild for
a browser target produced exactly:

```text
Build failed with 2 errors:
src/fs.ts:15:78: ERROR: Could not resolve "node:fs/promises"
src/fs.ts:16:24: ERROR: Could not resolve "node:path"
```

The same entry bundles cleanly with `platform: "node"`, and the root entry bundles
cleanly with `platform: "browser"`.

## Supported workaround

1. Import only `stellar-agent-guard-sdk` in browser code.
2. Do file-based policy loading and cursor persistence on the server, in a CLI,
   or in a build step with `stellar-agent-guard-sdk/fs`, and hand the result to the
   browser as plain data.
3. Do not mark `node:fs` as `external` or add a polyfill to make a browser build
   pass: the build error is the signal that Node-only code reached the client.
4. Check a client bundle for stray `fs` imports with `npm run test:browser`.

See [fs-durability.md](fs-durability.md) for what the `./fs` subpath does, and
[`examples/browser/`](../examples/browser/README.md) for a browser-safe example.
