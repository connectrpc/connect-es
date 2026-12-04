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
import { create } from "@bufbuild/protobuf";
import type {
  DescMessage,
  DescMethodStreaming,
  DescMethodUnary,
} from "@bufbuild/protobuf";
import type { Interceptor } from "@connectrpc/connect";
import { createContextKey, createContextValues } from "@connectrpc/connect";
import { createAsyncIterable } from "@connectrpc/connect/protocol";
import { ConformanceService } from "@connectrpc/connect-conformance";
import { createConnectTransport } from "./connect-transport.js";
import {
  baseUrl,
  callStream,
  callUnary,
  envelope,
  fakeFetch,
  installFakeWebSocket,
  installGlobal,
  service,
} from "./test-helper.spec.js";

// The tests in this file cover what the transport decides for a call, and
// what it hands to both paths: the choice between HTTP and WebSocket, the
// base URL, the timeout, and interceptors. What a call over HTTP or over
// WebSocket sends and receives is tested in connect-fetch.spec.ts and in
// connect-websocket.spec.ts.
//
// Most tests only look at the requests of calls. Their fakes give no
// response, so that the calls fail: fetch rejects, and the WebSocket
// handshake is refused.

const { unary, serverStream, clientStream, bidiStream } =
  ConformanceService.method;

describe("createConnectTransport()", () => {
  describe("choosing between HTTP and WebSocket", () => {
    const routes: {
      method: DescMethodUnary | DescMethodStreaming;
      path: "HTTP" | "WebSocket";
    }[] = [
      { method: unary, path: "HTTP" },
      { method: serverStream, path: "HTTP" },
      { method: clientStream, path: "WebSocket" },
      { method: bidiStream, path: "WebSocket" },
    ];
    for (const { method, path } of routes) {
      it(`should use ${path} for ${method.name}`, async (t) => {
        const fetch = fakeFetch(t);
        const { WebSocket } = installFakeWebSocket(t, { refuse: true });
        const transport = createConnectTransport({ baseUrl, fetch });

        await assert.rejects(
          method.methodKind === "unary"
            ? callUnary(transport, method)
            : callStream(transport, method),
        );

        assert.strictEqual(fetch.mock.callCount(), path === "HTTP" ? 1 : 0);
        assert.strictEqual(
          WebSocket.mock.callCount(),
          path === "WebSocket" ? 1 : 0,
        );
      });
    }
  });

  // The fetch API resolves a relative URL itself. For WebSocket, the
  // transport derives the URL: see createWebSocketUrl() in
  // connect-websocket.spec.ts.
  describe("base URL", () => {
    const baseUrls: { baseUrl: string; http: string; webSocket: string }[] = [
      {
        baseUrl: "http://localhost:8080/api",
        http: "http://localhost:8080/api/",
        webSocket: "ws://localhost:8080/api/",
      },
      { baseUrl: "/", http: "/", webSocket: "wss://example.com/" },
    ];
    for (const { baseUrl, http, webSocket } of baseUrls) {
      it(`should use the base URL "${baseUrl}" for HTTP and for WebSocket`, async (t) => {
        installGlobal(t, "location", { href: "https://example.com/page.html" });
        const fetch = fakeFetch(t);
        const { WebSocket } = installFakeWebSocket(t, { refuse: true });
        const transport = createConnectTransport({ baseUrl, fetch });

        await assert.rejects(callUnary(transport, unary));
        await assert.rejects(callStream(transport, serverStream));
        await assert.rejects(callStream(transport, bidiStream));

        assert.deepStrictEqual(
          fetch.mock.calls.map((call) => call.arguments[0]),
          [`${http}${service}/Unary`, `${http}${service}/ServerStream`],
        );
        assert.deepStrictEqual(
          WebSocket.mock.calls.map((call) => call.arguments[0]),
          [`${webSocket}${service}/BidiStream`],
        );
      });
    }
  });

  describe("timeout", () => {
    const timeouts: {
      defaultTimeoutMs: number | undefined;
      timeoutMs: number | undefined;
      sent: string | null;
    }[] = [
      { defaultTimeoutMs: undefined, timeoutMs: undefined, sent: null },
      { defaultTimeoutMs: 1000, timeoutMs: undefined, sent: "1000" },
      { defaultTimeoutMs: 1000, timeoutMs: 50, sent: "50" },
      { defaultTimeoutMs: 1000, timeoutMs: 0, sent: null },
    ];
    for (const { defaultTimeoutMs, timeoutMs, sent } of timeouts) {
      const what = sent === null ? "no timeout" : `the timeout ${sent}`;
      it(`should send ${what} for the call timeout ${timeoutMs} and the default timeout ${defaultTimeoutMs}`, async (t) => {
        const fetch = fakeFetch(t);
        const { WebSocket } = installFakeWebSocket(t, { refuse: true });
        const transport = createConnectTransport({
          baseUrl,
          fetch,
          defaultTimeoutMs,
        });

        await assert.rejects(callUnary(transport, unary, { timeoutMs }));
        await assert.rejects(
          callStream(transport, serverStream, { timeoutMs }),
        );
        await assert.rejects(callStream(transport, bidiStream, { timeoutMs }));

        // Over HTTP, the timeout is a request header, for unary and for
        // server-streaming.
        assert.deepStrictEqual(
          fetch.mock.calls.map((call) =>
            new Request(...call.arguments).headers.get("Connect-Timeout-Ms"),
          ),
          [sent, sent],
        );
        // Over WebSocket, it is a query parameter.
        assert.strictEqual(
          new URL(WebSocket.mock.calls[0].arguments[0]).searchParams.get(
            "connect-timeout-ms",
          ),
          sent,
        );
      });
    }
  });

  describe("format options", () => {
    it("should apply jsonOptions to request messages, over HTTP and over WebSocket", async (t) => {
      const fetch = fakeFetch(t);
      const fake = installFakeWebSocket(t, { messages: ["M[]"] });
      const transport = createConnectTransport({
        baseUrl,
        fetch,
        jsonOptions: { alwaysEmitImplicit: true },
      });

      await assert.rejects(callUnary(transport, unary));
      await assert.rejects(callStream(transport, serverStream));
      await callStream(transport, bidiStream);

      const bodies = await Promise.all(
        fetch.mock.calls.map((call) => new Request(...call.arguments).text()),
      );
      const [, message] = await fake.sent(2);
      for (const body of [...bodies, String(message)]) {
        assert.match(body, /"requestData":""/);
      }
    });

    it("should apply binaryOptions to request messages, over HTTP and over WebSocket", async (t) => {
      const fetch = fakeFetch(t);
      const fake = installFakeWebSocket(t, { messages: ["M[]"] });
      const transport = createConnectTransport({
        baseUrl,
        fetch,
        useBinaryFormat: true,
        binaryOptions: { writeUnknownFields: false },
      });
      // A message that is empty, apart from a field that is not in the schema.
      const unknownField = { no: 99, wireType: 0, data: Uint8Array.of(1) };
      const withUnknownField = <Desc extends DescMessage>(schema: Desc) =>
        Object.assign(create(schema), { $unknown: [unknownField] });

      await assert.rejects(
        callUnary(transport, unary, {
          input: withUnknownField(unary.input),
        }),
      );
      await assert.rejects(
        callStream(transport, serverStream, {
          input: createAsyncIterable([withUnknownField(serverStream.input)]),
        }),
      );
      await callStream(transport, bidiStream, {
        input: createAsyncIterable([withUnknownField(bidiStream.input)]),
      });

      const bodies = await Promise.all(
        fetch.mock.calls.map((call) => new Request(...call.arguments).bytes()),
      );
      const [, message] = await fake.sent(2);
      // The unary body is the message, the server-streaming body its
      // envelope, and the WebSocket message its marker.
      assert.deepStrictEqual(bodies, [new Uint8Array(0), envelope(0, "")]);
      assert.deepStrictEqual(message, Uint8Array.of(0x42));
    });
  });

  describe("interceptors", () => {
    it("should send a header that an interceptor sets, over HTTP and over WebSocket", async (t) => {
      const fetch = fakeFetch(t);
      const fake = installFakeWebSocket(t, { messages: ["M[]"] });
      const setHeader: Interceptor = (next) => (req) => {
        req.header.set("x-interceptor", "1");
        return next(req);
      };
      const transport = createConnectTransport({
        baseUrl,
        fetch,
        interceptors: [setHeader],
      });

      await assert.rejects(callUnary(transport, unary));
      await assert.rejects(callStream(transport, serverStream));
      await callStream(transport, bidiStream);

      assert.deepStrictEqual(
        fetch.mock.calls.map((call) =>
          new Request(...call.arguments).headers.get("x-interceptor"),
        ),
        ["1", "1"],
      );
      // Over WebSocket, headers are sent in the first message.
      const [metadata] = await fake.sent(1);
      assert.strictEqual(metadata, 'M[["x-interceptor","1"]]');
    });

    it("should show a WebSocket call to interceptors as a GET request without protocol headers", async (t) => {
      installFakeWebSocket(t, { refuse: true });
      const requests: object[] = [];
      const record: Interceptor = (next) => (req) => {
        requests.push({
          requestMethod: req.requestMethod,
          url: req.url,
          header: [...req.header],
        });
        return next(req);
      };
      const transport = createConnectTransport({
        baseUrl,
        interceptors: [record],
      });

      await assert.rejects(
        callStream(transport, bidiStream, {
          header: { "x-request": "1" },
          timeoutMs: 5000,
        }),
      );

      assert.deepStrictEqual(requests, [
        {
          requestMethod: "GET",
          url: `wss://example.com/${service}/BidiStream?connect-timeout-ms=5000`,
          header: [["x-request", "1"]],
        },
      ]);
    });

    // A web browser cannot set headers for a WebSocket connection, but an
    // interceptor can add to the URL, for example a token.
    it("should open the WebSocket connection with the URL an interceptor sets", async (t) => {
      const { WebSocket } = installFakeWebSocket(t, { refuse: true });
      const transport = createConnectTransport({
        baseUrl,
        interceptors: [
          (next) => (req) => next({ ...req, url: "wss://other.example.com/" }),
        ],
      });

      await assert.rejects(callStream(transport, bidiStream));

      assert.strictEqual(
        WebSocket.mock.calls[0].arguments[0],
        "wss://other.example.com/",
      );
    });

    it("should give the context values of a call to interceptors, or new ones if the call has none", async (t) => {
      const fetch = fakeFetch(t);
      installFakeWebSocket(t, { refuse: true });
      const key = createContextKey("default");
      const values: string[] = [];
      const record: Interceptor = (next) => (req) => {
        values.push(req.contextValues.get(key));
        return next(req);
      };
      const transport = createConnectTransport({
        baseUrl,
        fetch,
        interceptors: [record],
      });

      for (const contextValues of [
        createContextValues().set(key, "set"),
        undefined,
      ]) {
        await assert.rejects(callUnary(transport, unary, { contextValues }));
        await assert.rejects(
          callStream(transport, serverStream, { contextValues }),
        );
        await assert.rejects(
          callStream(transport, bidiStream, { contextValues }),
        );
      }

      assert.deepStrictEqual(values, [
        "set",
        "set",
        "set",
        "default",
        "default",
        "default",
      ]);
    });
  });
});
