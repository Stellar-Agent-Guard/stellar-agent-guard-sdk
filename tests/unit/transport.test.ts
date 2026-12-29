/**
 * Shared `{ server? | url? }` transport config (issue #117).
 *
 * All three RPC surfaces (preflight, invoke, telemetry) resolve their transport
 * through `resolveRpcServer`: an injected instance is used verbatim, a `url`
 * builds a fresh `rpc.Server`, and both/neither fail closed with a typed
 * `InvalidInputError` before any RPC is attempted.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { Keypair, Networks, rpc } from "@stellar/stellar-sdk";
import { InvalidInputError } from "../../src/errors.ts";
import { enforceCall, invoke, RpcTimeoutError, withRpcAbort } from "../../src/invoke.ts";
import { PreFlightInterceptor } from "../../src/preflight.ts";
import { GuardTelemetryListener } from "../../src/telemetry.ts";
import { resolveRpcServer, withResolvedServer } from "../../src/transport.ts";
import { unsafeContractAddress } from "../../src/policy.ts";

const URL = "https://soroban-testnet.stellar.org";
const GUARD = unsafeContractAddress(
  "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
);

function fakeServer(): rpc.Server {
  return { serverUrl: URL } as unknown as rpc.Server;
}

function assertTransportError(rule: string) {
  return (error: unknown) => {
    assert.ok(error instanceof InvalidInputError, "typed InvalidInputError");
    assert.ok(error instanceof TypeError, "InvalidInputError is a TypeError");
    assert.equal(error.rule, rule);
    return true;
  };
}

describe("resolveRpcServer (shared transport config)", () => {
  it("returns an injected server verbatim", () => {
    const server = fakeServer();
    assert.equal(resolveRpcServer({ server }), server);
  });

  it("builds an rpc.Server from url, passing rpcOptions through", () => {
    const server = resolveRpcServer({ url: URL, rpcOptions: { headers: { "x-api-key": "k" } } });
    assert.ok(server instanceof rpc.Server);
    assert.equal(server.serverURL.toString(), `${URL}/`);
  });

  it("rejects both server and url", () => {
    assert.throws(
      () => resolveRpcServer({ server: fakeServer(), url: URL }),
      assertTransportError("server-url-mutually-exclusive"),
    );
  });

  it("rejects neither server nor url", () => {
    assert.throws(() => resolveRpcServer({}), assertTransportError("server-or-url-required"));
  });

  it("rejects a non-string or empty url", () => {
    assert.throws(() => resolveRpcServer({ url: "" }), assertTransportError("non-empty-string"));
    assert.throws(() => resolveRpcServer({ url: 42 }), assertTransportError("non-empty-string"));
  });

  it("rejects malformed and non-http URLs before building a server", () => {
    for (const url of [
      "not-a-url",
      "https://",
      "http:foo",
      "ftp://rpc.example.com",
      "file:///etc/passwd",
    ]) {
      assert.throws(
        () => resolveRpcServer({ url }),
        assertTransportError("http-or-https-required"),
        url,
      );
    }
  });

  it("rejects plaintext HTTP to a remote host", () => {
    assert.throws(
      () => resolveRpcServer({ url: "http://rpc.example.com" }),
      assertTransportError("https-required-for-remote-rpc"),
    );
    assert.throws(
      () => resolveRpcServer({ url: "http://localhost.example.com:8000" }),
      assertTransportError("https-required-for-remote-rpc"),
    );
  });

  it("allows HTTP for localhost, 127.0.0.1 and [::1] without an opt-out", () => {
    for (const host of ["localhost:8000", "127.0.0.1:8000", "[::1]:8000"]) {
      const url = `http://${host}`;
      const server = resolveRpcServer({ url });
      assert.ok(server instanceof rpc.Server, url);
      assert.equal(server.serverURL.toString(), `${url}/`, url);
    }
  });

  it("honours an explicit allowInsecureHttp: true for a trusted host", () => {
    const server = resolveRpcServer({
      url: "http://rpc.internal:8000",
      allowInsecureHttp: true,
    });
    assert.ok(server instanceof rpc.Server);
    assert.equal(server.serverURL.toString(), "http://rpc.internal:8000/");
  });

  it("requires the opt-out to be the literal true", () => {
    for (const value of [false, "true", 1, {}]) {
      assert.throws(
        () => resolveRpcServer({ url: "http://rpc.internal:8000", allowInsecureHttp: value }),
        assertTransportError("exactly-true"),
        String(value),
      );
    }
  });

  it("withResolvedServer strips url/rpcOptions/allowInsecureHttp and keeps the rest", () => {
    const resolved = withResolvedServer<{ server: rpc.Server; guard: string }>({
      url: "http://rpc.internal:8000",
      allowInsecureHttp: true,
      guard: "g",
    });
    assert.ok(resolved.server instanceof rpc.Server);
    assert.equal(resolved.guard, "g");
    assert.equal("url" in resolved, false);
    assert.equal("rpcOptions" in resolved, false);
    assert.equal("allowInsecureHttp" in resolved, false);
  });
});

describe("all three surfaces consume the shared transport config", () => {
  const base = {
    networkPassphrase: Networks.TESTNET,
    guard: GUARD,
    agent: Keypair.random(),
    source: Keypair.random(),
  };

  it("PreFlightInterceptor accepts server or url, rejects both and neither", () => {
    assert.doesNotThrow(() => new PreFlightInterceptor({ ...base, server: fakeServer() }));
    assert.doesNotThrow(() => new PreFlightInterceptor({ ...base, url: URL }));
    assert.throws(
      // @ts-expect-error intentionally passing both server and url
      () => new PreFlightInterceptor({ ...base, server: fakeServer(), url: URL }),
      assertTransportError("server-url-mutually-exclusive"),
    );
    assert.throws(
      () => new PreFlightInterceptor(base as never),
      assertTransportError("server-or-url-required"),
    );
  });

  it("surfaces apply the HTTPS rule to URLs at construction", () => {
    assert.throws(
      () => new PreFlightInterceptor({ ...base, url: "http://rpc.example.com" }),
      assertTransportError("https-required-for-remote-rpc"),
    );
    assert.doesNotThrow(
      () =>
        new PreFlightInterceptor({
          ...base,
          url: "http://rpc.internal:8000",
          allowInsecureHttp: true,
        }),
    );
    assert.doesNotThrow(() => new PreFlightInterceptor({ ...base, url: "http://localhost:8000" }));
  });

  it("invoke() and enforceCall() reject both and neither before any RPC", async () => {
    const params = {
      source: Keypair.random(),
      call: { contractId: GUARD, method: "noop", args: [] },
      networkPassphrase: Networks.TESTNET,
    };
    await assert.rejects(
      invoke({ ...params, server: fakeServer(), url: URL } as never),
      assertTransportError("server-url-mutually-exclusive"),
    );
    await assert.rejects(invoke(params as never), assertTransportError("server-or-url-required"));
    await assert.rejects(
      enforceCall({ ...params, server: fakeServer(), url: URL } as never),
      assertTransportError("server-url-mutually-exclusive"),
    );
    await assert.rejects(
      enforceCall(params as never),
      assertTransportError("server-or-url-required"),
    );
  });

  it("GuardTelemetryListener accepts url and records it as rpcUrl for diagnostics", () => {
    assert.doesNotThrow(() => new GuardTelemetryListener({ url: URL, guard: GUARD }));
    assert.throws(
      () => new GuardTelemetryListener({ guard: GUARD } as never),
      assertTransportError("server-or-url-required"),
    );
  });

  it("a purely local GuardTelemetryListener still needs no transport", () => {
    assert.doesNotThrow(() => new GuardTelemetryListener());
    assert.doesNotThrow(() => new GuardTelemetryListener({ counters: { windowMs: 1000 } }));
  });
});

/**
 * Issue #688: a credentialed RPC URL must never leak its token through errors,
 * serialized error fields, or logger output.
 *
 * The token is placed in both the query string and the userinfo, and failures
 * are forced at three layers: a closed port (connection failure), a 500
 * response (HTTP error), and a hanging server (timeout). Each case runs against
 * both transport constructor forms — an injected `rpc.Server` and a `url` the
 * SDK resolves itself — and asserts the host and path remain visible.
 */
describe("transport URL credential redaction (issue #688)", () => {
  const MARKER = "MARKER_RPC_TOKEN_688";
  const HOST_PATH = "/rpc/path";

  interface HttpServer {
    port: number;
    close: () => Promise<void>;
  }

  async function listen(handler: http.RequestListener): Promise<HttpServer> {
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    return {
      port,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    };
  }

  async function closedPort(): Promise<number> {
    const server = await listen((_req, res) => res.end());
    await server.close();
    return server.port;
  }

  function credentialedUrl(port: number, options: { userinfo?: boolean } = {}): string {
    const authority = options.userinfo ? `user:${MARKER}@127.0.0.1:${port}` : `127.0.0.1:${port}`;
    return `http://${authority}${HOST_PATH}?api_key=${MARKER}`;
  }

  function transport(
    mode: "server" | "url",
    url: string,
  ): { server: rpc.Server } | { url: string } {
    return mode === "server" ? { server: new rpc.Server(url, { allowHttp: true }) } : { url };
  }

  function serialized(value: unknown): string {
    return JSON.stringify(value, (_key, item: unknown) =>
      typeof item === "bigint" ? item.toString() : item,
    );
  }

  function assertNoMarker(value: unknown, label: string): void {
    assert.equal(
      serialized(value).includes(MARKER),
      false,
      `${label} must not contain the marker token`,
    );
  }

  function assertHostAndPathVisible(value: unknown, port: number, label: string): void {
    const text = serialized(value);
    assert.ok(
      text.includes(`127.0.0.1:${port}${HOST_PATH}`),
      `${label} must keep the host and path visible for diagnosis`,
    );
  }

  for (const mode of ["server", "url"] as const) {
    it(
      `${mode} form: connection failure keeps host/path and leaks no token`,
      { timeout: 5_000 },
      async () => {
        const port = await closedPort();
        const url = credentialedUrl(port);
        const lines: unknown[] = [];
        const logger = {
          debug: (message: string, meta?: unknown) => {
            lines.push({ message, meta });
          },
          info: (message: string, meta?: unknown) => {
            lines.push({ message, meta });
          },
          warn: (message: string, meta?: unknown) => {
            lines.push({ message, meta });
          },
          error: (message: string, meta?: unknown) => {
            lines.push({ message, meta });
          },
        };
        const listener = new GuardTelemetryListener({
          ...transport(mode, url),
          guard: GUARD,
          logger,
        });

        let caught: unknown;
        try {
          await listener.poll({ startLedger: 100 });
        } catch (error) {
          caught = error;
        }
        assert.ok(caught instanceof Error, "a connection failure rejects");
        assertNoMarker(caught, "connection error");
        assertNoMarker((caught as { message: string }).message, "connection error message");
        assertHostAndPathVisible(caught, port, "connection error fields");
        assertNoMarker(lines, "logger lines");
      },
    );

    it(
      `${mode} form: HTTP 500 keeps host/path and leaks no token`,
      { timeout: 5_000 },
      async () => {
        const server = await listen((_req, res) => {
          res.writeHead(500, { "content-type": "application/json" });
          res.end('{"error":"boom"}');
        });
        try {
          const url = credentialedUrl(server.port);
          const lines: unknown[] = [];
          const logger = {
            debug: (message: string, meta?: unknown) => lines.push({ message, meta }),
            info: (message: string, meta?: unknown) => lines.push({ message, meta }),
            warn: (message: string, meta?: unknown) => lines.push({ message, meta }),
            error: (message: string, meta?: unknown) => lines.push({ message, meta }),
          };
          const listener = new GuardTelemetryListener({
            ...transport(mode, url),
            guard: GUARD,
            logger,
          });

          let caught: unknown;
          try {
            await listener.poll({ startLedger: 100 });
          } catch (error) {
            caught = error;
          }
          assert.ok(caught instanceof Error, "an HTTP error rejects");
          assertNoMarker(caught, "HTTP error");
          assertNoMarker((caught as { message: string }).message, "HTTP error message");
          assertHostAndPathVisible(caught, server.port, "HTTP error fields");
          assertNoMarker(lines, "logger lines");
        } finally {
          await server.close();
        }
      },
    );

    it(`${mode} form: timeout error leaks no token`, { timeout: 5_000 }, async () => {
      const server = await listen(() => {
        // Deliberately never respond: the request hangs until the caller bound.
      });
      try {
        const url = credentialedUrl(server.port);
        const resolved = resolveRpcServer(transport(mode, url));
        await assert.rejects(
          withRpcAbort({ stage: "probe", timeoutMs: 75 }, () => resolved.getLatestLedger()),
          (error: unknown) => {
            assert.ok(error instanceof RpcTimeoutError, "typed timeout error");
            assertNoMarker(error, "timeout error");
            assertNoMarker((error as Error).message, "timeout error message");
            return true;
          },
        );
      } finally {
        await server.close();
      }
    });

    it(
      `${mode} form: userinfo error message keeps host/path and leaks no token`,
      { timeout: 5_000 },
      async () => {
        const port = await closedPort();
        const url = credentialedUrl(port, { userinfo: true });
        const resolved = resolveRpcServer(transport(mode, url));
        await assert.rejects(
          withRpcAbort({ stage: "probe", timeoutMs: 1_000 }, () => resolved.getLatestLedger()),
          (error: unknown) => {
            assert.ok(error instanceof Error, "constructor/request failure is an Error");
            assertNoMarker(error, "userinfo error");
            assert.equal((error as Error).message.includes(MARKER), false);
            assertHostAndPathVisible((error as Error).message, port, "userinfo error message");
            return true;
          },
        );
      },
    );
  }

  it(
    "logs a failed watch poll without the token and reports host/path",
    { timeout: 5_000 },
    async () => {
      const server = await listen((_req, res) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end('{"error":"boom"}');
      });
      try {
        const port = server.port;
        const url = credentialedUrl(port);
        const lines: Array<{ level: string; message: string; meta: unknown }> = [];
        const logger = {
          debug: (message: string, meta?: unknown): void => {
            lines.push({ level: "debug", message, meta });
          },
          info: (message: string, meta?: unknown): void => {
            lines.push({ level: "info", message, meta });
          },
          warn: (message: string, meta?: unknown): void => {
            lines.push({ level: "warn", message, meta });
          },
          error: (message: string, meta?: unknown): void => {
            lines.push({ level: "error", message, meta });
          },
        };
        const listener = new GuardTelemetryListener({ url, guard: GUARD, logger });

        let streamError: unknown;
        for await (const _batch of listener.watch({
          startLedger: 100,
          retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 },
          onStreamError: (error) => {
            streamError = error;
          },
        })) {
          // No events are expected: the server always fails.
        }

        assert.ok(streamError instanceof Error, "onStreamError receives the terminal failure");
        assertNoMarker(streamError, "onStreamError value");
        assertHostAndPathVisible(streamError, port, "onStreamError fields");
        assert.ok(lines.length > 0, "the watch loop reports the failed poll through the logger");
        assertNoMarker(lines, "logger output");
      } finally {
        await server.close();
      }
    },
  );
});
