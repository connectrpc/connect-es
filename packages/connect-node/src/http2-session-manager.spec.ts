// Copyright 2021-2026 The Connect Authors
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { describe, it } from "node:test";
import * as assert from "node:assert";
import { useNodeServer } from "./use-node-server-helper.spec.js";
import * as http2 from "node:http2";
import * as net from "node:net";
import { Http2SessionManager } from "./http2-session-manager.js";
import { ConnectError } from "@connectrpc/connect";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

describe("Http2SessionManager", () => {
  const serverSessions: http2.ServerHttp2Session[] = [];
  const serverRequests: http2.Http2ServerRequest[] = [];
  const serverReceivedPings: Buffer[] = [];
  const server = useNodeServer(() => {
    serverSessions.splice(0);
    serverRequests.splice(0);
    serverReceivedPings.splice(0);
    return http2
      .createServer()
      .on("session", (s) => serverSessions.push(s))
      .on("session", (s) =>
        s.on("ping", (payload: Buffer) => serverReceivedPings.push(payload)),
      )
      .on("request", (request) => {
        // without the listener, node cancels streams
        serverRequests.push(request);
      });
  });

  it("should initially be closed", () => {
    const sm = new Http2SessionManager(server.getUrl());
    assert.strictEqual(sm.state(), "closed");
  });

  it("should be closed after calling abort()", () => {
    const sm = new Http2SessionManager(server.getUrl());
    sm.abort();
    assert.strictEqual(sm.state(), "closed");
  });

  it("should be error after calling abort() with an error", () => {
    const sm = new Http2SessionManager(server.getUrl());
    sm.abort(new ConnectError("foo"));
    assert.strictEqual(sm.state(), "error");
    assert.strictEqual(String(sm.error()), "ConnectError: [unknown] foo");
  });

  describe("first request", () => {
    it("should update state to 'connecting', 'open', and close cleanly after closing the stream", async () => {
      const sm = new Http2SessionManager(server.getUrl());
      const reqPromise = sm.request("POST", "/", {}, {});
      assert.strictEqual(sm.state(), "connecting");
      const req = await reqPromise;
      assert.strictEqual(sm.state(), "open");
      await new Promise<void>((resolve) =>
        req.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
      );
      sm.abort();
      assert.strictEqual(sm.state(), "closed");
    });
    it("should update state to 'idle', when closing the stream", async () => {
      const sm = new Http2SessionManager(server.getUrl());
      const req = await sm.request("POST", "/", {}, {});
      await new Promise<void>((resolve) =>
        req.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
      );
      assert.strictEqual(sm.state(), "idle");
      sm.abort();
      assert.strictEqual(sm.state(), "closed");
    });
    it("should reject if manager is aborted while connecting", async () => {
      const sm = new Http2SessionManager(server.getUrl());
      const reqPromise = sm.request("POST", "/", {}, {});
      assert.strictEqual(sm.state(), "connecting");
      sm.abort();
      await assert.rejects(reqPromise, /\[canceled] connection aborted/);
      assert.strictEqual(sm.state(), "closed");
    });
    it("should error if manager aborts", async () => {
      const sm = new Http2SessionManager(server.getUrl());
      const req = await sm.request("POST", "/", {}, {});
      assert.strictEqual(sm.state(), "open");
      let reqError: unknown;
      req.on("error", (err: unknown) => {
        reqError = err;
      });
      assert.ok(!req.destroyed);
      sm.abort();
      // wait for next tick
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assert.ok(req.destroyed);
      assert.strictEqual(
        String(reqError),
        "ConnectError: [canceled] connection aborted",
      );
      assert.strictEqual(sm.state(), "closed");
    });
  });

  describe("second request", () => {
    it("should re-use the existing connection", async () => {
      const sm = new Http2SessionManager(server.getUrl());
      const req1 = await sm.request("POST", "/", {}, {});
      const req2 = await sm.request("POST", "/", {}, {});
      assert.strictEqual(
        req1.session,
        req2.session,
        "session for second request is re-using connection from first request",
      );

      // clean up
      await new Promise<void>((resolve) =>
        req1.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
      );
      await new Promise<void>((resolve) =>
        req2.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
      );
      sm.abort();
    });
    it("should verify idle connection", async () => {
      const sm = new Http2SessionManager(server.getUrl(), {
        pingIntervalMs: 10, // intentionally short to trigger verification in tests
      });

      // issue a request and close it, then wait for more than pingIntervalMs to trigger a verification
      const req1 = await sm.request("POST", "/", {}, {});
      const req1Session = req1.session;
      await new Promise<void>((resolve) =>
        req1.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
      );
      assert.strictEqual(
        sm.state(),
        "idle",
        "connection state after issuing a request and closing it",
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 30));

      // issue another request, which should verify the connection first with successful PING within timeout
      serverReceivedPings.splice(0);
      const req2Promise = sm.request("POST", "/", {}, {});
      assert.strictEqual(
        sm.state(),
        "verifying",
        "connection unused for more than verifyAgeMs",
      );
      const req2 = await req2Promise;
      assert.ok(
        serverReceivedPings.length > 0,
        "server received ping for verification",
      );
      assert.strictEqual(sm.state(), "open", "connection after verification");
      assert.strictEqual(
        req1Session,
        req2.session,
        "connection for second request is re-using connection from first request",
      );

      // clean up
      await new Promise<void>((resolve) =>
        req2.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
      );
      sm.abort();
      assert.strictEqual(sm.state(), "closed");
    });
    it("verify should keep the process alive", async () => {
      const worker = new Worker(
        "./dist/cjs/testdata/http2-session-manager-verify-ping.js",
        {
          workerData: server.getUrl(),
        },
      );
      worker.once("error", (err) => assert.fail(err));
      assert.strictEqual(
        await new Promise<string>((resolve) => {
          worker.once("message", (message) => {
            resolve(message as string);
          });
        }),
        "done",
      );
    });
    it("conn should response to session events after verify", async (t) => {
      const sm = new Http2SessionManager(server.getUrl(), {
        pingIntervalMs: 10, // intentionally short to trigger verification in tests
      });

      // issue a request and close it, then wait for more than pingIntervalMs to trigger a verification
      const req1 = await sm.request("POST", "/", {}, {});
      await new Promise<void>((resolve) =>
        req1.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
      );
      assert.strictEqual(
        sm.state(),
        "idle",
        "connection state after issuing a request and closing it",
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 30));

      // issue another request, which should verify the connection first with successful PING within timeout
      serverReceivedPings.splice(0);
      const connectPromise = sm.connect();
      assert.strictEqual(
        sm.state(),
        "verifying",
        "connection unused for more than verifyAgeMs",
      );
      await connectPromise;
      assert.strictEqual(sm.state(), "idle", "connection after verification");

      assert.strictEqual(serverSessions.length, 1);
      serverSessions[0].close();
      await t.waitFor(() => assert.strictEqual(sm.state(), "closed"));
      assert.strictEqual(
        sm.state(),
        "closed",
        "connection state after closing session",
      );
      // clean up
      sm.abort();
      assert.strictEqual(sm.state(), "closed");
    });
    it("should open a new connection if verification for the old one fails", async () => {
      const sm = new Http2SessionManager(server.getUrl(), {
        pingTimeoutMs: 0, // intentionally unsatisfiable
        pingIntervalMs: 10, // intentionally short to trigger verification in tests
      });

      // issue a request and close it, then wait for more than pingIntervalMs to trigger a verification
      const req1 = await sm.request("POST", "/", {}, {});
      const req1Session = req1.session;
      await new Promise<void>((resolve) =>
        req1.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
      );
      assert.strictEqual(
        sm.state(),
        "idle",
        "connection state after issuing a request and closing it",
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 30)); // intentionally longer than pingIntervalMs

      // issue another request, which should verify the connection first
      const req2Promise = sm.request("POST", "/", {}, {});
      assert.strictEqual(
        sm.state(),
        "verifying",
        "connection unused for more than verifyAgeMs",
      );
      const req2 = await req2Promise;
      assert.strictEqual(sm.state(), "open", "connection after verification");
      assert.notStrictEqual(
        req1Session,
        req2.session,
        "connection for second request is using a new connection instead of the one from the first request",
      );

      // clean up
      await new Promise<void>((resolve) =>
        req2.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
      );
      sm.abort();
      assert.strictEqual(sm.state(), "closed");
    });
    it("should open a new connection if the existing one closes gracefully during verification", async (t) => {
      // proxy the server, so that the answer to a verification PING can be dropped
      let dropServerToClient = false;
      const proxy = net.createServer((clientSocket) => {
        const serverSocket = net.connect(
          Number(new URL(server.getUrl()).port),
          "localhost",
        );
        clientSocket.pipe(serverSocket);
        serverSocket.on("data", (chunk) => {
          if (!dropServerToClient) {
            clientSocket.write(chunk);
          }
        });
        clientSocket.on("error", () => {});
        serverSocket.on("error", () => {});
        clientSocket.on("close", () => serverSocket.destroy());
        serverSocket.on("close", () => clientSocket.destroy());
      });
      await new Promise<void>((resolve) =>
        proxy.listen(0, "localhost", resolve),
      );
      t.after(() => proxy.close());

      const sm = new Http2SessionManager(
        `http://localhost:${(proxy.address() as net.AddressInfo).port}`,
        {
          pingIntervalMs: 10, // intentionally short to trigger verification in tests
          pingTimeoutMs: 250, // intentionally long, so that the idle timeout below fires first
          idleConnectionTimeoutMs: 50, // intentionally short, so that the connection closes during verification
        },
      );
      t.after(() => sm.abort());

      // issue a request and close it to start the idle timeout
      const req1 = await sm.request("POST", "/", {}, {});
      const req1Session = req1.session;
      await new Promise<void>((resolve) =>
        req1.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
      );

      // stop the server and wait for more than pingIntervalMs to trigger a verification
      dropServerToClient = true;
      await new Promise<void>((resolve) => setTimeout(resolve, 20));

      // this request sends a verification PING whose answer is dropped
      const req2Promise = sm.request("POST", "/", {}, {});
      req2Promise.catch(() => {}); // tolerate a late rejection after a failed test
      assert.strictEqual(sm.state(), "verifying");
      await new Promise<void>((resolve) => setTimeout(resolve, 20));

      // the PING answer should be dropped for good now - restore the network,
      // then wait for the idle timeout to close the connection while the PING
      // is still in flight ("close" without "error", PING cancelled without a
      // result)
      dropServerToClient = false;
      await new Promise<void>((resolve) => setTimeout(resolve, 40));

      // the verification must settle, and the request proceeds on a new connection
      const req2 = await Promise.race([
        req2Promise,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("verification never settled")),
            500,
          ),
        ),
      ]);
      assert.notStrictEqual(req1Session, req2.session);
      await new Promise<void>((resolve) =>
        req2.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
      );
    });
    it("should open a new connection if the existing one closes during a successful verification", async (t) => {
      t.mock.timers.enable({ apis: ["Date"] });
      const pingIntervalMs = 10;
      const sm = new Http2SessionManager(server.getUrl(), { pingIntervalMs });

      const req1 = await sm.request("POST", "/", {}, {});
      const req1Session = req1.session;
      await new Promise<void>((resolve) =>
        req1.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
      );
      // Advance past the ping interval so the next request verifies first.
      t.mock.timers.tick(pingIntervalMs + 1);

      const req2Promise = sm.request("POST", "/", {}, {});
      assert.strictEqual(sm.state(), "verifying");
      // Simulate an idle timeout or GOAWAY that beats the PING ack.
      setState(sm, { t: "closed" });
      const req2 = await req2Promise;
      assert.notStrictEqual(req1Session, req2.session);
      await new Promise<void>((resolve) =>
        req2.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
      );
      // The injected "closed" state orphaned this session without closing it.
      req1Session?.destroy();
      sm.abort();
    });
    it("should reject if the connection dies before it becomes ready", async () => {
      // Simulate a session that died between connecting and becoming ready.
      const session = http2.connect(server.getUrl());
      session.destroy();

      const sm = new Http2SessionManager(server.getUrl());
      setState(sm, {
        t: "connecting",
        conn: Promise.resolve(session),
      });
      await assert.rejects(sm.request("POST", "/", {}, {}), ConnectError);
    });
  });

  describe("with connectTimeoutMs", () => {
    it("should reject requests if the connection cannot be established in time", async () => {
      // a server that accepts connections, but never completes the TLS
      // handshake - without connectTimeoutMs, the connection attempt (and
      // every request waiting on it) stays pending indefinitely
      const silentSockets: net.Socket[] = [];
      const silentServer = net.createServer((socket) =>
        silentSockets.push(socket),
      );
      await new Promise<void>((resolve) =>
        silentServer.listen(0, "localhost", resolve),
      );

      const sm = new Http2SessionManager(
        `https://localhost:${(silentServer.address() as net.AddressInfo).port}`,
        {
          connectTimeoutMs: 50,
        },
      );

      await assert.rejects(
        Promise.race([
          sm.request("POST", "/", {}, {}),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error("connection attempt is not bounded")),
              1000,
            ),
          ),
        ]),
        /\[unavailable] connection establishment timed out/,
      );
      assert.strictEqual(sm.state(), "error");

      // the manager must not be stuck: the next request dials again, and is
      // bounded by the same timeout
      await assert.rejects(
        Promise.race([
          sm.request("POST", "/", {}, {}),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error("connection attempt is not bounded")),
              1000,
            ),
          ),
        ]),
        /\[unavailable] connection establishment timed out/,
      );
      sm.abort();
      for (const socket of silentSockets) {
        socket.destroy();
      }
      silentServer.close();
    });
    it("should not affect connections that are established in time", async () => {
      const sm = new Http2SessionManager(server.getUrl(), {
        connectTimeoutMs: 75,
      });
      const req = await sm.request("POST", "/", {}, {});

      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.strictEqual(sm.state(), "open");
      assert.strictEqual(req.destroyed, false);

      await new Promise<void>((resolve) =>
        req.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
      );
      sm.abort();
      assert.strictEqual(sm.state(), "closed");
    });
  });

  describe("with idleConnectionTimeoutMs", () => {
    it("should close an idle connection", async () => {
      const sm = new Http2SessionManager(server.getUrl(), {
        idleConnectionTimeoutMs: 5, // intentionally short for tests
      });
      const req1 = await sm.request("POST", "/", {}, {});
      await new Promise<void>((resolve) => {
        req1.close(http2.constants.NGHTTP2_NO_ERROR, resolve);
      });
      assert.strictEqual(sm.state(), "idle");
      await new Promise<void>((resolve) => setTimeout(resolve, 15)); // wait for idle timeout
      assert.strictEqual(
        sm.state(),
        "closed",
        "connection state after waiting for idle timeout",
      );

      // new request should open new connection without errors
      const req2 = await sm.request("POST", "/", {}, {});
      assert.strictEqual(sm.state(), "open");
      await new Promise<void>((resolve) => {
        req2.close(http2.constants.NGHTTP2_NO_ERROR, resolve);
      });
    });
  });

  describe("receiving a GOAWAY frame", () => {
    describe("with error ENHANCE_YOUR_CALM and debug data too_many_pings", () => {
      it("should use double the original pingIntervalMs for a second connection", async (t) => {
        // set explicitly, so the ticks below can target exactly double the interval
        const pingIntervalMs = 20;
        const sm = new Http2SessionManager(server.getUrl(), { pingIntervalMs });

        // issue a request to open a connection
        let req1Error: unknown;
        const req1 = await sm.request("POST", "/", {}, {});
        req1.on("error", (err) => {
          req1Error = err as unknown;
        });
        assert.strictEqual(
          sm.state(),
          "open",
          "connection state after issuing a request",
        );
        await t.waitFor(() => assert.strictEqual(serverRequests.length, 1));

        // on the server, send a GOAWAY frame with code ENHANCE_YOUR_CALM and ASCII debug data "too_many_pings"
        assert.strictEqual(serverSessions.length, 1);
        const tooManyPingsAscii = Buffer.from("too_many_pings", "ascii");
        serverSessions[0].goaway(
          http2.constants.NGHTTP2_ENHANCE_YOUR_CALM,
          undefined,
          tooManyPingsAscii,
        );
        await t.waitFor(() => assert.strictEqual(sm.state(), "error"));

        // expect client session and stream to close
        assert.strictEqual(
          String(req1Error),
          "Error [ERR_HTTP2_SESSION_ERROR]: Session closed with error code 11",
          "node automatically destroys streams on GOAWAY",
        );
        assert.strictEqual(
          sm.state(),
          "error",
          "connection state after receiving GOAWAY",
        );
        assert.strictEqual(
          String(sm.error()),
          "ConnectError: [resource_exhausted] http/2 connection closed with error code ENHANCE_YOUR_CALM (0xb), too_many_pings, doubled the interval",
          "connect error wrapped by us with additional information",
        );

        // second connection should use double pingIntervalMs
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const req2 = await sm.request("POST", "/", {}, {});
        assert.ok(req2.session !== undefined);
        const ping = t.mock.method(req2.session, "ping");

        t.mock.timers.tick(pingIntervalMs * 2 - 1);
        assert.strictEqual(ping.mock.callCount(), 0);

        t.mock.timers.tick(1);
        assert.strictEqual(ping.mock.callCount(), 1);

        // clean up
        await new Promise<void>((resolve) =>
          req2.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
        );
        sm.abort();
      });
    });
    describe("with NO_ERROR and an open stream", () => {
      it("should open a new session for a second request", async (t) => {
        const sm = new Http2SessionManager(server.getUrl());

        // issue a request to open a connection
        const req1 = await sm.request("POST", "/", {}, {});
        const req1Session = req1.session;
        assert.ok(req1Session !== undefined);
        assert.strictEqual(
          sm.state(),
          "open",
          "connection state after issuing a request",
        );
        await t.waitFor(() => assert.strictEqual(serverRequests.length, 1));

        // on the server, send a GOAWAY frame
        assert.strictEqual(serverSessions.length, 1);
        serverSessions[0].goaway(http2.constants.NGHTTP2_NO_ERROR);
        await once(req1Session, "goaway");
        assert.strictEqual(
          sm.state(),
          "open",
          "connection state after receiving GOAWAY",
        );

        // second request should open a new session
        const req2Promise = sm.request("POST", "/", {}, {});
        assert.strictEqual(
          sm.state(),
          "connecting",
          "connection state during second request",
        );
        const req2 = await req2Promise;
        assert.strictEqual(
          sm.state(),
          "open",
          "connection state after second request",
        );

        // clean up
        await new Promise<void>((resolve) =>
          req1.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
        );
        assert.strictEqual(
          serverSessions[0].closed,
          true,
          "first connection is closed after the stream is closed",
        );
        await new Promise<void>((resolve) =>
          req2.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
        );
        sm.abort();
      });
    });
    describe("with NO_ERROR and no open streams", () => {
      it("should close the session and open a new one for a second request", async (t) => {
        const sm = new Http2SessionManager(server.getUrl());

        // issue a request to open a connection, but close the request immediately
        const req1 = await sm.request("POST", "/", {}, {});
        await t.waitFor(() => assert.strictEqual(serverRequests.length, 1));
        await new Promise<void>((resolve) =>
          req1.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
        );
        await t.waitFor(() => assert.ok(serverRequests[0].stream.closed));
        assert.strictEqual(
          sm.state(),
          "idle",
          "connection state after issuing a request and closing it",
        );

        // on the server, send a GOAWAY frame, which emits "goaway" and "close"
        // on the client session
        assert.strictEqual(serverSessions.length, 1);
        serverSessions[0].goaway(http2.constants.NGHTTP2_NO_ERROR);
        await t.waitFor(() => assert.strictEqual(sm.state(), "closed"));
        assert.strictEqual(
          sm.state(),
          "closed",
          "connection state after receiving GOAWAY",
        );

        // manager should not hold on to connection without streams
        assert.strictEqual(
          (sm as unknown as { shuttingDown: unknown[] }).shuttingDown.length,
          0,
        );

        // second request should open a new session
        const req2 = await sm.request("POST", "/", {}, {});
        assert.strictEqual(
          sm.state(),
          "open",
          "connection state after issuing a second request",
        );

        // clean up
        await new Promise<void>((resolve) =>
          req2.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
        );
        assert.strictEqual(
          sm.state(),
          "idle",
          "connection state after closing the second request",
        );

        // After sending a GOAWAY with no requests in progress, older Node.js
        // stops listening and misses the client hanging up, so this session
        // stays open. Node.js 24.24+ and 26.15+ keep listening and close it
        // once the client hangs up.
        const serverSession = serverSessions[0];
        if (!serverSession.destroyed) {
          const sessionClosed = once(serverSession, "close");
          serverSession.close();
          await sessionClosed;
        }

        sm.abort();
      });
    });
    describe("with NO_ERROR and no open streams, immediately followed by a request", () => {
      it("should not raise the deferred connection error as an uncaught exception", async () => {
        const sm = new Http2SessionManager(server.getUrl());

        // issue a request to open a connection, but close the request immediately
        const req1 = await sm.request("POST", "/", {}, {});
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        await new Promise<void>((resolve) =>
          req1.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
        );
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        assert.strictEqual(
          sm.state(),
          "idle",
          "connection state after issuing a request and closing it",
        );

        // on the server, send a GOAWAY frame, and wait until the client
        // session has processed it - the manager destroys the connection with
        // a ConnectError, but Node.js defers the "error" event until the
        // socket has closed
        const conn = (
          sm as unknown as { s: { conn: http2.ClientHttp2Session } }
        ).s.conn;
        assert.strictEqual(serverSessions.length, 1);
        serverSessions[0].goaway(http2.constants.NGHTTP2_NO_ERROR);
        await new Promise<void>((resolve) =>
          conn.once("goaway", () => resolve()),
        );
        assert.strictEqual(conn.destroyed, true);

        // issue a second request before the deferred "error" event is raised
        // on the destroyed connection - the manager exits the "ready" state
        // and removes its error listeners, and the deferred error must not
        // crash the process as an uncaught exception
        const req2 = await sm.request("POST", "/", {}, {});
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        assert.strictEqual(
          sm.state(),
          "open",
          "connection state after issuing a second request",
        );

        // clean up
        await new Promise<void>((resolve) =>
          req2.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
        );

        // Same as in the test above: the first session does not close on the
        // server, and we have to close it here so that the test suite does not
        // time out waiting for open connections.
        await new Promise<void>((resolve) => serverSessions[0].close(resolve));

        sm.abort();
      });
    });
    describe("with NO_ERROR and open stream that is closed after receiving the GOAWAY", () => {
      it("should close the session and open a new one for a second request", async (t) => {
        const sm = new Http2SessionManager(server.getUrl());

        // issue a request to open a connection
        const req1 = await sm.request("POST", "/", {}, {});
        const req1Session = req1.session;
        assert.ok(req1Session !== undefined);
        assert.strictEqual(
          sm.state(),
          "open",
          "connection state after issuing a request",
        );
        await t.waitFor(() => assert.strictEqual(serverRequests.length, 1));

        // on the server, send a GOAWAY frame
        assert.strictEqual(serverSessions.length, 1);
        serverSessions[0].goaway(http2.constants.NGHTTP2_NO_ERROR);
        await once(req1Session, "goaway");

        // close the request
        await new Promise<void>((resolve) =>
          req1.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
        );
        await t.waitFor(() => assert.strictEqual(sm.state(), "closed"));
        assert.strictEqual(
          sm.state(),
          "closed",
          "connection state after receiving GOAWAY and then closing the single open stream",
        );

        // second request should open a new session
        const req2 = await sm.request("POST", "/", {}, {});
        assert.strictEqual(
          sm.state(),
          "open",
          "connection state after issuing a second request",
        );

        // clean up
        await new Promise<void>((resolve) =>
          req2.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
        );
        assert.strictEqual(
          sm.state(),
          "idle",
          "connection state after closing the second request",
        );
        sm.abort();
      });
    });
    describe("with INTERNAL_ERROR and open stream", () => {
      it("should eventually go to the error state", async (t) => {
        const sm = new Http2SessionManager(server.getUrl());

        // issue a request to open a connection
        const req1 = await sm.request("POST", "/", {}, {});
        const req1ErrorPromise = new Promise<unknown>((resolve) =>
          req1.on("error", resolve),
        );
        assert.strictEqual(
          sm.state(),
          "open",
          "connection state after issuing a request",
        );
        await t.waitFor(() => assert.strictEqual(serverRequests.length, 1));

        // on the server, send a GOAWAY frame
        assert.strictEqual(serverSessions.length, 1);
        serverSessions[0].goaway(http2.constants.NGHTTP2_INTERNAL_ERROR);

        // wait for the request to error
        const req1Error = await req1ErrorPromise;
        assert.strictEqual(
          String(req1Error),
          "Error [ERR_HTTP2_SESSION_ERROR]: Session closed with error code 2",
        );

        // the "error" event on the session is raised after the "error" event on
        // the stream, so the connection has not errored yet
        assert.strictEqual(
          sm.state(),
          "idle",
          "connection state immediately after receiving GOAWAY",
        );

        // wait for the "error" event on the session
        await t.waitFor(() => assert.strictEqual(sm.state(), "error"));
        assert.strictEqual(sm.state(), "error");
      });
      it("should open a new connection for a second request", async (t) => {
        const sm = new Http2SessionManager(server.getUrl());

        // issue a request to open a connection
        const req1 = await sm.request("POST", "/", {}, {});
        const req1ErrorPromise = new Promise<unknown>((resolve) =>
          req1.on("error", resolve),
        );
        assert.strictEqual(
          sm.state(),
          "open",
          "connection state after issuing a request",
        );
        await t.waitFor(() => assert.strictEqual(serverRequests.length, 1));

        // on the server, send a GOAWAY frame
        assert.strictEqual(serverSessions.length, 1);
        serverSessions[0].goaway(http2.constants.NGHTTP2_INTERNAL_ERROR);

        // wait for the request to error
        const req1Error = await req1ErrorPromise;
        assert.strictEqual(
          String(req1Error),
          "Error [ERR_HTTP2_SESSION_ERROR]: Session closed with error code 2",
        );

        // the connection has not errored yet
        assert.strictEqual(sm.state(), "idle");

        // issue a second request
        const req2 = await sm.request("POST", "/", {}, {});
        assert.strictEqual(sm.state(), "open");
        await t.waitFor(() => assert.strictEqual(serverRequests.length, 2));
        assert.strictEqual(serverSessions.length, 2);

        // clean up
        await new Promise<void>((resolve) =>
          req2.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
        );
        sm.abort();
        assert.strictEqual(sm.state(), "closed");
      });
    });
  });

  describe("ping frames", () => {
    describe("for open streams", () => {
      it("should be sent", async (t) => {
        const sm = new Http2SessionManager(server.getUrl(), {
          pingIntervalMs: 5, // intentionally short for faster tests
        });
        const req = await sm.request("POST", "/", {}, {});
        await t.waitFor(() => assert.ok(serverReceivedPings.length >= 2));
        await new Promise<void>((resolve) =>
          req.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
        );
        sm.abort();
        assert.strictEqual(sm.state(), "closed");
      });
      it("should not be sent while client is receiving data", async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        // set explicitly, since we tick through several of these intervals below
        const pingIntervalMs = 10;
        const sm = new Http2SessionManager(server.getUrl(), { pingIntervalMs });
        const req = await sm.request("POST", "/", {}, {});
        assert.ok(req.session !== undefined);
        const ping = t.mock.method(req.session, "ping");

        for (let i = 0; i < pingIntervalMs * 3; i++) {
          t.mock.timers.tick(1);
          sm.notifyResponseByteRead(req);
        }
        assert.strictEqual(ping.mock.callCount(), 0);

        // clean up
        await new Promise<void>((resolve) =>
          req.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
        );
        sm.abort();
        assert.strictEqual(sm.state(), "closed");
      });
      it("should destroy the connection if not answered in time", async (t) => {
        const sm = new Http2SessionManager(server.getUrl(), {
          pingIntervalMs: 5, // intentionally short for faster tests
          pingTimeoutMs: 0, // intentionally unsatisfiable
        });
        const req = await sm.request("POST", "/", {}, {});
        const reqErrors: unknown[] = [];
        req.on("error", (err) => reqErrors.push(err));
        await t.waitFor(() => assert.strictEqual(sm.state(), "error"));
        assert.strictEqual(reqErrors.length, 1);
        assert.strictEqual(
          String(reqErrors[0]),
          "ConnectError: [unavailable] PING timed out",
        );
        assert.strictEqual(sm.state(), "error");
        assert.strictEqual(
          String(sm.error()),
          "ConnectError: [unavailable] PING timed out",
        );
      });
      it("should not be sent on a destroyed session", async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const sm = new Http2SessionManager(server.getUrl(), {
          pingIntervalMs: 1,
        });
        const req = await sm.request("POST", "/", {}, {});
        const session = req.session;
        assert.ok(session !== undefined);

        session.destroy();
        try {
          t.mock.timers.tick(1);
        } finally {
          t.mock.timers.reset();
        }
      });
    });

    describe("for connections without open streams", () => {
      it("should not be sent by default", async () => {
        const sm = new Http2SessionManager(server.getUrl(), {
          pingIntervalMs: 5, // intentionally short for faster tests
        });
        const req = await sm.request("POST", "/", {}, {});
        await new Promise<void>((resolve) =>
          req.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
        );
        assert.strictEqual(sm.state(), "idle");
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        assert.strictEqual(serverReceivedPings.length, 0);
        sm.abort();
      });
      it("should be sent if pingIdleConnection is enabled", async (t) => {
        const sm = new Http2SessionManager(server.getUrl(), {
          pingIntervalMs: 1, // intentionally short for faster tests
          pingIdleConnection: true,
        });
        const req = await sm.request("POST", "/", {}, {});
        await new Promise<void>((resolve) =>
          req.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
        );
        assert.strictEqual(sm.state(), "idle");
        await t.waitFor(() => assert.ok(serverReceivedPings.length > 0));

        // cleanup
        sm.abort();
        assert.strictEqual(sm.state(), "closed");
      });
      it("should destroy the connection if not answered in time", async (t) => {
        const sm = new Http2SessionManager(server.getUrl(), {
          pingIntervalMs: 5, // intentionally short for faster tests
          pingTimeoutMs: 0, // intentionally unsatisfiable
          pingIdleConnection: true,
        });
        const req = await sm.request("POST", "/", {}, {});
        await new Promise<void>((resolve) =>
          req.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
        );
        await t.waitFor(() => assert.strictEqual(sm.state(), "error"));
        assert.strictEqual(
          String(sm.error()),
          "ConnectError: [unavailable] PING timed out",
        );
      });
    });
  });

  describe("idle timeout", () => {
    it("should close the connection", async () => {
      const sm = new Http2SessionManager(
        server.getUrl(),
        {
          idleConnectionTimeoutMs: 1, // intentionally small for faster tests
        },
        {},
      );

      const req = await sm.request("POST", "/", {}, {});
      assert.strictEqual(sm.state(), "open");
      await new Promise<void>((resolve) =>
        req.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
      );
      assert.strictEqual(sm.state(), "idle");
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      assert.strictEqual(sm.state(), "closed");
    });

    it("should not throw if the connection fails while closing", async () => {
      const sm = new Http2SessionManager(server.getUrl(), {
        idleConnectionTimeoutMs: 1,
      });
      const req = await sm.request("POST", "/", {}, {});
      const session = req.session;
      assert.ok(session !== undefined);

      // Simulate the server resetting the connection while it is closing.
      session.close = () => session.destroy(new Error("read ECONNRESET"));
      const sessionClosed = new Promise((resolve) =>
        session.once("close", resolve),
      );

      await new Promise<void>((resolve) =>
        req.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
      );
      await sessionClosed;
      assert.strictEqual(sm.state(), "closed");
    });
  });

  it(
    "should keep the process alive only while a stream is open",
    { timeout: 10000 },
    async (t) => {
      const worker = new Worker(
        "./dist/cjs/testdata/http2-session-manager-unref.js",
        { workerData: server.getUrl() },
      );
      t.signal.addEventListener("abort", () => worker.terminate());
      const exited = once(worker, "exit");

      // The worker posts a message once its stream is open.
      await once(worker, "message");
      assert.strictEqual(await Promise.race([exited, delay(100)]), undefined);

      // Closing the stream should leave nothing keeping the worker alive.
      worker.postMessage("close");
      const [exitCode] = await exited;
      assert.strictEqual(exitCode, 0);
    },
  );

  describe("request against unresolvable host", () => {
    it("should reject", async () => {
      const sm = new Http2SessionManager(
        "https://unresolvable-host.some.domain",
      );
      const reqPromise = sm.request("POST", "/", {}, {});
      assert.strictEqual(sm.state(), "connecting");
      await assert.rejects(
        reqPromise,
        /getaddrinfo ENOTFOUND unresolvable-host.some.domain/,
      );
      assert.strictEqual(sm.state(), "error");
    });
    it("should reject if manager is aborted while connecting", async () => {
      const sm = new Http2SessionManager(
        "https://unresolvable-host.some.domain",
      );
      const reqPromise = sm.request("POST", "/", {}, {});
      assert.strictEqual(sm.state(), "connecting");
      sm.abort();
      await assert.rejects(reqPromise, /\[canceled] connection aborted/);
      assert.strictEqual(sm.state(), "closed");
    });
  });

  describe("connect", () => {
    it("should go from closed to idle", async () => {
      const sm = new Http2SessionManager(server.getUrl());
      assert.strictEqual(sm.state(), "closed");
      assert.strictEqual(await sm.connect(), "idle");
      sm.abort();
    });
    it("should go from error to idle", async () => {
      const sm = new Http2SessionManager(server.getUrl());
      sm.abort(new ConnectError("foo"));
      assert.strictEqual(sm.state(), "error");
      assert.strictEqual(await sm.connect(), "idle");
      sm.abort();
    });
    it("should go from idle to idle", async () => {
      const sm = new Http2SessionManager(server.getUrl());
      assert.strictEqual(await sm.connect(), "idle");
      assert.strictEqual(await sm.connect(), "idle");
      sm.abort();
    });
    it("should go from open to open", async () => {
      const sm = new Http2SessionManager(server.getUrl());
      const req = await sm.request("POST", "/", {}, {});
      assert.strictEqual(sm.state(), "open");
      assert.strictEqual(await sm.connect(), "open");

      // cleanup
      await new Promise<void>((resolve) =>
        req.close(http2.constants.NGHTTP2_NO_ERROR, resolve),
      );
      sm.abort();
    });
  });
});

// Calls the private setState() to force states that only arise from races.
function setState(sm: Http2SessionManager, state: unknown) {
  (sm as unknown as { setState(state: unknown): void }).setState(state);
}
