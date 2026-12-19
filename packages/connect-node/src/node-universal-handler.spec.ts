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
import * as http from "node:http";
import * as net from "node:net";
import { once } from "node:events";
import {
  rejectInvalidNodeRequest,
  universalRequestFromNodeRequest,
  universalResponseToNodeResponse,
  type NodeServerRequest,
  type NodeServerResponse,
} from "./node-universal-handler.js";
import { Code, ConnectError } from "@connectrpc/connect";
import { getNodeErrorProps } from "./node-error.js";
import {
  assertByteStreamRequest,
  createAsyncIterable,
  readAllBytes,
} from "@connectrpc/connect/protocol";
import type { UniversalServerRequest } from "@connectrpc/connect/protocol";

// Sends the lines of a HTTP/1 request head, and returns the response body.
async function send(serverUrl: string, ...lines: string[]): Promise<string> {
  const socket = net.connect(Number(new URL(serverUrl).port));
  socket.end([...lines, "Connection: close", "", ""].join("\r\n"));
  const response = Buffer.concat(await socket.toArray()).toString();
  return response.split("\r\n\r\n")[1];
}

describe("rejectInvalidNodeRequest()", () => {
  const server = useNodeServer(() =>
    http.createServer((request, response) => {
      response.end(String(rejectInvalidNodeRequest(request)?.status));
    }),
  );
  it("should not reject a request without a Host header", async () => {
    assert.strictEqual(
      await send(server.getUrl(), "GET / HTTP/1.0"),
      "undefined",
    );
  });
  it("should reject only an invalid Host header with HTTP 400", async () => {
    for (const [host, expected] of [
      ["example.com:80", "undefined"],
      ["a b", "400"],
      ["user@example.com", "400"],
      ["example.com:99999", "400"],
      ["example.com/a?b#c", "400"],
    ]) {
      assert.strictEqual(
        await send(server.getUrl(), "GET / HTTP/1.1", `Host: ${host}`),
        expected,
      );
    }
  });
});

describe("universalRequestFromNodeRequest()", () => {
  describe("url", () => {
    const server = useNodeServer(() =>
      http.createServer((request, response) => {
        response.end(
          universalRequestFromNodeRequest(
            request,
            response,
            undefined,
            undefined,
          ).url,
        );
      }),
    );
    it("should be the Host header and the request target as sent", async () => {
      assert.strictEqual(
        await send(
          server.getUrl(),
          "GET //a/../b/%2e%2e/c?d=<e> HTTP/1.1",
          "Host: EXAMPLE.com:80",
        ),
        "http://EXAMPLE.com:80//a/../b/%2e%2e/c?d=<e>",
      );
    });
    it("should be the request target in absolute-form", async () => {
      assert.strictEqual(
        await send(
          server.getUrl(),
          "GET http://example.com/a/../b HTTP/1.1",
          "Host: localhost",
        ),
        "http://example.com/a/../b",
      );
    });
    it("should have a path for the request target in asterisk-form", async () => {
      assert.strictEqual(
        await send(server.getUrl(), "OPTIONS * HTTP/1.1", "Host: example.com"),
        "http://example.com/*",
      );
    });
    it("should have the address of the server without a valid Host header", async () => {
      const { port } = new URL(server.getUrl());
      const expected = new RegExp(
        `^http://(127\\.0\\.0\\.1|\\[[:.\\da-f]+\\]):${port}/a\\?b$`,
      );
      assert.match(await send(server.getUrl(), "GET /a?b HTTP/1.0"), expected);
      assert.match(
        await send(server.getUrl(), "GET /a?b HTTP/1.1", "Host: a b"),
        expected,
      );
    });
  });
  describe("with HTTP/2 stream closed with an RST code", () => {
    let serverRequest: UniversalServerRequest | undefined;
    const server = useNodeServer(() => {
      serverRequest = undefined;
      return http2.createServer((request, response) => {
        serverRequest = universalRequestFromNodeRequest(
          request,
          response,
          undefined,
          undefined,
        );
      });
    });
    async function request(rstCode: number) {
      await new Promise<void>((resolve) => {
        http2.connect(server.getUrl(), (session: http2.ClientHttp2Session) => {
          const stream = session.request(
            {
              ":method": "POST",
              ":path": "/",
            },
            {},
          );
          setTimeout(() => {
            stream.on("error", () => {
              // Closing with _some_ codes raises an ERR_HTTP2_STREAM_ERROR
              // error here.
            });
            stream.close(rstCode, () => {
              // We are seeing a race condition in Node.js, where closing
              // the session right after closing a stream with an RST code
              // _sometimes_ sends an INTERNAL_ERROR code.
              // Simply delaying the session close until the next tick like
              // we do here seems to work around the issue.
              setTimeout(() => session.close(resolve), 0);
            });
          }, 0);
        });
      });
    }
    it("should abort request signal with ConnectError and Code.Canceled for NO_ERROR", async () => {
      await request(http2.constants.NGHTTP2_NO_ERROR);
      assert.ok(serverRequest?.signal.reason instanceof ConnectError);
      assert.strictEqual(serverRequest.signal.reason.code, Code.Canceled);
    });
    it("should silently end request body stream for NO_ERROR", async () => {
      await request(http2.constants.NGHTTP2_NO_ERROR);
      assert.ok(serverRequest !== undefined);
      assertByteStreamRequest(serverRequest);
      const iterator = serverRequest.body[Symbol.asyncIterator]();
      const r = await iterator.next();
      assert.ok(r.done);
    });
    it("should abort request signal with ConnectError and Code.Canceled for CANCEL", async () => {
      await request(http2.constants.NGHTTP2_CANCEL);
      assert.ok(serverRequest?.signal.reason instanceof ConnectError);
      assert.strictEqual(serverRequest.signal.reason.code, Code.Canceled);
    });
    it("should silently end request body stream for CANCEL", async () => {
      await request(http2.constants.NGHTTP2_CANCEL);
      assert.ok(serverRequest !== undefined);
      assertByteStreamRequest(serverRequest);
      const iterator = serverRequest.body[Symbol.asyncIterator]();
      const r = await iterator.next();
      assert.ok(r.done);
    });
    it("should abort request signal with ConnectError and Code.Canceled for ENHANCE_YOUR_CALM", async () => {
      await request(http2.constants.NGHTTP2_ENHANCE_YOUR_CALM);
      assert.ok(serverRequest?.signal.reason instanceof ConnectError);
      assert.strictEqual(serverRequest.signal.reason.code, Code.Canceled);
    });
    it("should silently end request body stream for ENHANCE_YOUR_CALM", async () => {
      await request(http2.constants.NGHTTP2_ENHANCE_YOUR_CALM);
      assert.ok(serverRequest !== undefined);
      assertByteStreamRequest(serverRequest);
      const iterator = serverRequest.body[Symbol.asyncIterator]();
      const r = await iterator.next();
      assert.ok(r.done);
    });
    it("should abort request signal with ConnectError and Code.Canceled for FRAME_SIZE_ERROR", async () => {
      await request(http2.constants.NGHTTP2_FRAME_SIZE_ERROR);
      assert.ok(serverRequest?.signal.reason instanceof ConnectError);
      assert.strictEqual(serverRequest.signal.reason.code, Code.Canceled);
    });
    it("should silently end request body stream for FRAME_SIZE_ERROR", async () => {
      await request(http2.constants.NGHTTP2_FRAME_SIZE_ERROR);
      assert.ok(serverRequest !== undefined);
      assertByteStreamRequest(serverRequest);
      const iterator = serverRequest.body[Symbol.asyncIterator]();
      const r = await iterator.next();
      assert.ok(r.done);
    });
  });
  describe("with HTTP/1.1 ECONNRESET", () => {
    let serverRequest: UniversalServerRequest | undefined;
    const server = useNodeServer(() => {
      serverRequest = undefined;
      const s = http.createServer(
        {
          // We want to test behavior when a connection is dropped, and we do
          // not want to wait for the default check interval of 30 seconds,
          // because it would make our test suite idle for 30 seconds, so we
          // set it to a very low interval.
          //
          // Node 18 also enabled two timeouts by default: headersTimeout and
          // requestTimeout, which are 60s and 5 mins respectively.
          // https://github.com/nodejs/node/pull/41263
          //
          // However, this change seems to be buggy:
          // https://github.com/nodejs/node/issues/44228
          // https://github.com/b3nsn0w/koa-easy-ws/issues/36
          //
          // And coupled with our low check interval, it seems to be causing
          // intermittent timeouts in our test server. So, we are disabling
          // them by default.
          //
          connectionsCheckingInterval: 1,
          requestTimeout: 0,
        },
        (request, response) => {
          serverRequest = universalRequestFromNodeRequest(
            request,
            response,
            undefined,
            undefined,
          );
        },
      );
      // For some reason, the type definitions for ServerOptions do not include
      // headersTimeout:
      // https://github.com/DefinitelyTyped/DefinitelyTyped/blob/master/types/node/http.d.ts
      // So, it must be added to the server property after construction.
      s.headersTimeout = 0;
      return s;
    });
    // Destroys the connection once the server has read the request headers.
    async function request() {
      const req = http.request(server.getUrl(), {
        method: "POST",
      });
      req.on("error", () => {
        // we need this event lister so that Node.js does not raise the error
        // we trigger by calling destroy()
      });
      req.flushHeaders();
      while (serverRequest === undefined) {
        await new Promise((r) => setTimeout(r, 1));
      }
      req.destroy();
    }
    it("should abort request signal with ConnectError and Code.Canceled", async () => {
      await request();
      while (serverRequest?.signal.reason === undefined) {
        await new Promise((r) => setTimeout(r, 1));
      }
      assert.ok(serverRequest.signal.reason instanceof ConnectError);
      assert.strictEqual(
        serverRequest.signal.reason.message,
        "[canceled] aborted",
      );
    });
    it("should error request body stream with ECONNRESET", async () => {
      await request();
      assert.ok(serverRequest !== undefined);
      assertByteStreamRequest(serverRequest);
      const iterator = serverRequest.body[Symbol.asyncIterator]();
      await assert.rejects(iterator.next(), (e: unknown) => {
        assert.ok(e instanceof Error);
        assert.ok(!(e instanceof ConnectError));
        assert.strictEqual(e.message, "aborted");
        assert.deepStrictEqual(getNodeErrorProps(e), {
          code: "ECONNRESET",
        });
        return true;
      });
    });
  });
  describe("with HTTP/1.1 request finishing without error", () => {
    let serverRequest: UniversalServerRequest | undefined;
    const server = useNodeServer(() => {
      const s = http.createServer(
        {
          // We want to test behavior when a connection is dropped, and we do
          // not want to wait for the default check interval of 30 seconds,
          // because it would make our test suite idle for 30 seconds, so we
          // set it to a very low interval.
          //
          // Node 18 also enabled two timeouts by default: headersTimeout and
          // requestTimeout, which are 60s and 5 mins respectively.
          // https://github.com/nodejs/node/pull/41263
          //
          // However, this change seems to be buggy:
          // https://github.com/nodejs/node/issues/44228
          // https://github.com/b3nsn0w/koa-easy-ws/issues/36
          //
          // And coupled with our low check interval, it seems to be causing
          // intermittent timeouts in our test server. So, we are disabling
          // them by default.
          //
          connectionsCheckingInterval: 1,
          requestTimeout: 0,
        },
        (request, response) => {
          serverRequest = universalRequestFromNodeRequest(
            request,
            response,
            undefined,
            undefined,
          );
          response.writeHead(200);
          response.end();
        },
      );
      // For some reason, the type definitions for ServerOptions do not include
      // headersTimeout:
      // https://github.com/DefinitelyTyped/DefinitelyTyped/blob/master/types/node/http.d.ts
      // So, it must be added to the server property after construction.
      s.headersTimeout = 0;
      return s;
    });
    async function request() {
      return new Promise<void>((resolve) => {
        const request = http.request(server.getUrl(), {
          method: "POST",
          // close TCP connection after we're done so that the server shuts down cleanly
          agent: new http.Agent({ keepAlive: false }),
        });
        request.flushHeaders();
        request.end();
        request.on("response", (response) => {
          void readAllBytes(response, Number.MAX_SAFE_INTEGER).then(() =>
            resolve(),
          );
        });
      });
    }
    it("should abort request signal with AbortError", async () => {
      await request();
      assert.ok(serverRequest?.signal instanceof AbortSignal);
      assert.strictEqual(serverRequest.signal.aborted, true);
      assert.ok(serverRequest.signal.reason instanceof Error);
      assert.strictEqual(serverRequest.signal.reason.name, "AbortError");
      assert.strictEqual(
        serverRequest.signal.reason.message,
        "This operation was aborted",
      );
    });
    it("should silently end request body stream", async () => {
      await request();
      assert.ok(serverRequest !== undefined);
      assertByteStreamRequest(serverRequest);
      const iterator = serverRequest.body[Symbol.asyncIterator]();
      const r = await iterator.next();
      assert.ok(r.done);
    });
  });
  describe("with HTTP/1.1", () => {
    let serverRequest: UniversalServerRequest | undefined;
    let serverNodeResponse:
      | http.ServerResponse<http.IncomingMessage>
      | undefined;
    const server = useNodeServer(() =>
      http.createServer((request, response) => {
        serverRequest = universalRequestFromNodeRequest(
          request,
          response,
          undefined,
          undefined,
        );
        response.on("error", assert.fail);
        serverNodeResponse = response;
        void readAllBytes(
          serverRequest.body as AsyncIterable<Uint8Array>,
          Number.MAX_SAFE_INTEGER,
        ).then(() => {
          response.writeHead(200);
          response.flushHeaders();
        });
      }),
    );
    it("signal should not be aborted on start", async () => {
      await new Promise<void>((resolve) => {
        const request = http.request(server.getUrl(), {
          method: "POST",
          // close TCP connection after we're done so that the server shuts down cleanly
          agent: new http.Agent({ keepAlive: false }),
        });
        request.on("error", assert.fail);
        request.flushHeaders();
        request.end();
        request.on("response", (response) => {
          assert.ok(serverRequest !== undefined);
          assert.strictEqual(serverRequest.signal.aborted, false);
          serverNodeResponse?.end();
          void readAllBytes(response, Number.MAX_SAFE_INTEGER).then(() =>
            resolve(),
          );
        });
      });
    });
  });
});

describe("universalResponseToNodeResponse()", () => {
  describe("with a complete response", () => {
    // Responds, and records whether the returned promise settles within a second.
    function respond(
      settled: Promise<string>[],
    ): (request: NodeServerRequest, response: NodeServerResponse) => void {
      return (_request, response) => {
        const done = universalResponseToNodeResponse(
          {
            status: 200,
            header: new Headers({ "content-type": "text/plain" }),
            trailer: new Headers({ "x-trailer": "value" }),
            body: (async function* () {
              yield new TextEncoder().encode("hello");
            })(),
          },
          response,
        ).then(() => "resolved");
        const timeout = new Promise<string>((resolve) =>
          setTimeout(() => resolve("pending"), 1000).unref(),
        );
        settled.push(Promise.race([done, timeout]));
      };
    }

    describe("HTTP/1.1", () => {
      const settled: Promise<string>[] = [];
      const server = useNodeServer(() => http.createServer(respond(settled)));
      it("should resolve once the response is finished", async () => {
        const request = http.get(server.getUrl(), { agent: false });
        const [response] = (await once(request, "response")) as [
          http.IncomingMessage,
        ];
        await readAllBytes(response, Number.MAX_SAFE_INTEGER);
        assert.strictEqual(await settled[0], "resolved");
      });
    });

    describe("HTTP/1.1 destroyed before the response is finished", () => {
      const settled: Promise<unknown>[] = [];
      const server = useNodeServer(() =>
        http.createServer((_request, response) => {
          settled.push(
            universalResponseToNodeResponse(
              {
                status: 200,
                header: new Headers(),
                // biome-ignore lint/correctness/useYield: destroys the response before anything is written
                body: (async function* () {
                  response.destroy();
                })(),
              },
              response,
            ).catch((e: unknown) => e),
          );
        }),
      );
      it("should reject with Code.Aborted", async () => {
        const request = http.get(server.getUrl(), { agent: false });
        await once(request, "error");
        const error = await Promise.race([
          settled[0],
          new Promise((resolve) =>
            setTimeout(() => resolve("pending"), 1000).unref(),
          ),
        ]);
        assert.ok(error instanceof ConnectError);
        assert.strictEqual(error.code, Code.Aborted);
      });
    });

    describe("HTTP/2", () => {
      const settled: Promise<string>[] = [];
      const server = useNodeServer(() => http2.createServer(respond(settled)));
      it("should resolve once the response is finished", async () => {
        const session = http2.connect(server.getUrl());
        const stream = session.request({ ":path": "/" });
        stream.end();
        await once(stream, "response");
        await readAllBytes(stream, Number.MAX_SAFE_INTEGER);
        session.close();
        assert.strictEqual(await settled[0], "resolved");
      });
    });
  });

  describe("with a partially read request body", () => {
    const trailerKey = "x-trailer";
    const trailerValue = "value";

    // Reads one chunk of the request body, then responds.
    function respondAfterFirstChunk(
      request: NodeServerRequest,
      response: NodeServerResponse,
    ) {
      const serverRequest = universalRequestFromNodeRequest(
        request,
        response,
        undefined,
        undefined,
      );
      assertByteStreamRequest(serverRequest);
      const iterator = serverRequest.body[Symbol.asyncIterator]();
      void iterator
        .next()
        .then(() => iterator.return?.())
        .then(() =>
          universalResponseToNodeResponse(
            {
              status: 200,
              header: new Headers(),
              trailer: new Headers({ [trailerKey]: trailerValue }),
            },
            response,
          ),
        );
    }

    describe("HTTP/1.1", () => {
      const server = useNodeServer(() =>
        http.createServer(respondAfterFirstChunk),
      );
      it("should keep the connection usable for the next request", async () => {
        const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
        const first = http.request(server.getUrl(), {
          method: "POST",
          agent,
          headers: { "content-length": 100 * 1024 },
        });
        first.write(new Uint8Array(64 * 1024));
        // Sends the rest after the response without the fix, which triggers the bug.
        setTimeout(() => first.end(new Uint8Array(36 * 1024)), 100);
        const [firstResponse] = (await once(first, "response")) as [
          http.IncomingMessage,
        ];
        await readAllBytes(firstResponse, Number.MAX_SAFE_INTEGER);

        // Send the second request over the same connection.
        const second = http.request(server.getUrl(), { method: "POST", agent });
        second.end();
        const [secondResponse] = (await once(second, "response")) as [
          http.IncomingMessage,
        ];
        await readAllBytes(secondResponse, Number.MAX_SAFE_INTEGER);
        agent.destroy();
        assert.strictEqual(secondResponse.statusCode, 200);
      });
    });

    describe("HTTP/2", () => {
      const server = useNodeServer(() =>
        http2.createServer(respondAfterFirstChunk),
      );
      it("should end the stream with NO_ERROR", async () => {
        const session = http2.connect(server.getUrl());
        const stream = session.request({ ":method": "POST", ":path": "/" });
        const trailers = once(stream, "trailers");
        const closed = once(stream, "close");
        // Larger than the flow-control window, so it cannot finish unless the server reads it.
        stream.end(new Uint8Array(1024 * 1024));
        await once(stream, "response");
        await readAllBytes(stream, Number.MAX_SAFE_INTEGER);
        await closed;
        session.close();
        const [trailerHeaders] = (await trailers) as [
          http2.IncomingHttpHeaders,
        ];
        assert.strictEqual(trailerHeaders[trailerKey], trailerValue);
        assert.strictEqual(stream.rstCode, http2.constants.NGHTTP2_NO_ERROR);
      });
    });
  });

  describe("with HTTP/1.1 client resetting the connection", () => {
    let responded: Promise<void> | undefined;
    const server = useNodeServer(() =>
      http.createServer((_request, response) => {
        async function* endlessBody() {
          for (;;) yield new Uint8Array(64 * 1024);
        }
        responded = universalResponseToNodeResponse(
          { status: 200, header: new Headers(), body: endlessBody() },
          response,
        );
      }),
    );
    it("should reject with Code.Canceled", async () => {
      const request = http.get(server.getUrl());
      await once(request, "response");
      request.socket?.resetAndDestroy();

      assert.ok(responded !== undefined);
      await assert.rejects(responded, { code: Code.Canceled });
    });
  });

  describe("with HTTP/2 client cancelling during a write", () => {
    let responded: Promise<void> | undefined;
    const server = useNodeServer(() =>
      http2.createServer((_request, response) => {
        // Larger than the client's window, so write() waits for "drain".
        const body = createAsyncIterable([new Uint8Array(1024 * 1024)]);
        responded = universalResponseToNodeResponse(
          { status: 200, header: new Headers(), body },
          response,
        );
      }),
    );
    it("should reject with Code.Canceled", async () => {
      const session = http2.connect(server.getUrl());
      const stream = session.request();
      await once(stream, "response");
      stream.close(http2.constants.NGHTTP2_CANCEL);
      session.close();

      assert.ok(responded !== undefined);
      await assert.rejects(responded, { code: Code.Canceled });
    });
  });
});
