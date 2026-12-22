# Bundler compatibility and export subpaths

This page details how different bundlers (Vite, webpack, esbuild) and Node ESM resolve the package's two export subpaths (`.` and `./fs`), what happens when a browser-based application attempts to import the Node-only subpath, and how to structure your project to remain browser-safe.

## Export Subpath Resolution Matrix

| Bundler / Runtime | Root Entry (`stellar-agent-guard-sdk`) | File System Subpath (`stellar-agent-guard-sdk/fs`) | Browser Safety & Notes |
| --- | --- | --- | --- |
| **Node.js ESM (`>=24`)** | Supported (`./dist/index.js`) | Supported (`./dist/fs.js`) | Fully supported; `node:fs` is available natively in Node. |
| **esbuild** | Supported (`platform: "browser"` or node) | Fails in browser target / Supported in node target | Browser target rejects `node:fs` imports. |
| **Vite** | Supported (ESM root) | Fails or externalizes in browser build | Client builds cannot resolve `node:fs` unless polyfilled or excluded. |
| **webpack** | Supported (ESM root) | Fails in browser builds (missing `node:fs` polyfill) | Client builds throw module resolution / external errors for `node:fs`. |

## Subpath Analysis

- **`.` (Root Entry)**: Completely browser-safe. It contains no `node:*` built-ins in its dependency graph, making it suitable for client-side operator dashboards, web applications, and frontend agents.
- **`./fs` (File System Subpath)**: Node-only. It reads policy configuration files from disk using `node:fs` and is intended exclusively for CLI tools, server-side backends, and build scripts.

## Observed Browser Error

When a frontend bundler (such as Vite, webpack, or esbuild configured with `platform: "browser"`) processes an import of `stellar-agent-guard-sdk/fs`, the build fails because browser runtimes lack a built-in file system module. For example, esbuild reports:

```text
✘ [ERROR] Could not resolve "node:fs"

    node_modules/stellar-agent-guard-sdk/dist/fs.js:1:21:
      1 │ import fs from "node:fs";
        │                      ^~

  The package "node:fs" didn't have a main field. Common solutions:
  1. Mark the package as external or configure a browser polyfill.
```

## Supported Workaround

1. **Keep backend logic on the server**: Perform all file-system policy loading and key signing inside a secure server environment or CLI utility using `stellar-agent-guard-sdk/fs`.
2. **Use the root entry in the browser**: Consume only `stellar-agent-guard-sdk` in frontend applications (e.g. operator dashboards) with injected RPC servers, as demonstrated in the [browser example](../examples/browser/README.md) and verified in `tests/unit/browser-entry.test.ts`.
3. **Verify browser safety**: Run `npm run test:browser` or check your client bundle to ensure no references to `./fs` or `node:fs` leak into frontend code.
