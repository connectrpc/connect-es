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
import { create, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { createAsyncIterable } from "@connectrpc/connect/protocol";
import {
  BidiStreamRequestSchema,
  BidiStreamResponseSchema,
  ConformanceService,
} from "@connectrpc/connect-conformance";
import { createConnectTransport } from "./connect-transport.js";
import { createWebSocketUrl } from "./connect-websocket.js";
import {
  baseUrl,
  callStream,
  connectError,
  installFakeWebSocket,
  installGlobal,
  readAll,
  rejection,
  service,
} from "./test-helper.spec.js";

// The tests in this file cover calls over WebSocket: the URL of the
// connection, and what a call sends and receives on it. They make the calls
// through the transport, with a fake of the WebSocket API in place of a
// server.

const { bidiStream, clientStream } = ConformanceService.method;

describe("createWebSocketUrl()", () => {
  const path = `${service}/BidiStream`;

  const absolute: { baseUrl: string; timeoutMs?: number; url: string }[] = [
    { baseUrl: "https://example.com", url: `wss://example.com/${path}` },
    {
      baseUrl: "https://example.com/api/?key=a/b#fragment",
      timeoutMs: 5000,
      url: `wss://example.com/api/${path}?key=a%2Fb&connect-timeout-ms=5000`,
    },
    {
      baseUrl: "https://example.com/api?connect-timeout-ms=1#fragment",
      timeoutMs: 5000,
      url: `wss://example.com/api/${path}?connect-timeout-ms=5000`,
    },
  ];
  for (const { baseUrl, timeoutMs, url } of absolute) {
    it(`should create ${url} for the base URL ${baseUrl}`, () => {
      assert.strictEqual(
        createWebSocketUrl(baseUrl, bidiStream, timeoutMs),
        url,
      );
    });
  }

  // The fetch API resolves a relative URL against the base URL of the
  // document, which a <base> element can change, or against the location
  // where there is no document. So must we.
  const relative: {
    baseUrl: string;
    location: string;
    baseURI?: string;
    url: string;
  }[] = [
    {
      baseUrl: "/",
      location: "https://example.com/dir/page.html?a=b#c",
      url: `wss://example.com/${path}`,
    },
    {
      baseUrl: "",
      location: "https://example.com/dir/page.html",
      url: `wss://example.com/${path}`,
    },
    {
      baseUrl: "api",
      location: "https://example.com/dir/page.html",
      url: `wss://example.com/dir/api/${path}`,
    },
    {
      baseUrl: "/",
      location: "http://localhost:3000/",
      url: `ws://localhost:3000/${path}`,
    },
    {
      baseUrl: "api",
      location: "https://example.com/page.html",
      baseURI: "https://base.example.com/app/",
      url: `wss://base.example.com/app/api/${path}`,
    },
  ];
  for (const { baseUrl, location, baseURI, url } of relative) {
    const where =
      baseURI === undefined ? "" : ` with a base element for ${baseURI}`;
    it(`should create ${url} for the base URL "${baseUrl}" on ${location}${where}`, (t) => {
      installGlobal(t, "location", { href: location });
      if (baseURI !== undefined) {
        installGlobal(t, "document", { baseURI });
      }
      assert.strictEqual(
        createWebSocketUrl(baseUrl, bidiStream, undefined),
        url,
      );
    });
  }

  it("should raise an error for a relative base URL with nothing to resolve against", () => {
    assert.throws(
      () => createWebSocketUrl("/", bidiStream, undefined),
      connectError(Code.Internal, /cannot resolve base URL "\/"/),
    );
  });

  for (const baseUrl of ["ws://example.com", "ftp://example.com"]) {
    it(`should raise an error for the base URL ${baseUrl}`, () => {
      assert.throws(
        () => createWebSocketUrl(baseUrl, bidiStream, undefined),
        connectError(Code.Internal, /must be http or https/),
      );
    });
  }
});

describe("createConnectTransport() over WebSocket", () => {
  describe("bidi-streaming call", () => {
    it("should send the header, the messages, and the end of the request, and provide the response header, messages, and trailer", async (t) => {
      const fake = installFakeWebSocket(t);
      const transport = createConnectTransport({ baseUrl });

      const call = callStream(transport, bidiStream, {
        header: { "x-request": "1" },
        input: createAsyncIterable([
          { requestData: new Uint8Array([1]) },
          { requestData: new Uint8Array([2]) },
        ]),
      });
      const server = await fake.connection;
      server.accept();
      const sent = await fake.sent(4);
      server.send('M[["a","b"]]');
      // The call returns with the header, before the first message.
      const response = await call;
      server.send('B{"payload":{"data":"Aw=="}}');
      server.send('B{"payload":{"data":"BA=="}}');
      server.send('S{"metadata":{"c":["d"]}}');
      const messages = await readAll(response.message);

      assert.deepStrictEqual(fake.WebSocket.mock.calls[0].arguments, [
        `wss://example.com/${service}/BidiStream`,
        ["connectrpc.1+json"],
      ]);
      assert.deepStrictEqual(sent, [
        'M[["x-request","1"]]',
        'B{"requestData":"AQ=="}',
        'B{"requestData":"Ag=="}',
        "C",
      ]);
      assert.strictEqual(response.header.get("a"), "b");
      assert.deepStrictEqual(
        messages.map((message) => message.payload?.data),
        [new Uint8Array([3]), new Uint8Array([4])],
      );
      assert.strictEqual(response.trailer.get("c"), "d");
      assert.strictEqual(fake.closed().code, 1000);
    });

    it("should provide response messages while the request stream is still open", async (t) => {
      const fake = installFakeWebSocket(t, { messages: ["M[]", "B{}"] });
      const transport = createConnectTransport({ baseUrl });
      async function* openRequestStream() {
        yield {};
        await new Promise(() => {});
      }

      const response = await callStream(transport, bidiStream, {
        input: openRequestStream(),
      });
      const result = await response.message[Symbol.asyncIterator]().next();

      assert.ok(!result.done);
      assert.deepStrictEqual(await fake.sent(2), ["M[]", "B{}"]);
    });

    it("should send and receive messages in binary frames with useBinaryFormat", async (t) => {
      const markerB = 0x42;
      const requestMessage = create(BidiStreamRequestSchema, {
        requestData: new Uint8Array([1]),
      });
      const responseMessage = create(BidiStreamResponseSchema, {
        payload: { data: new Uint8Array([2]) },
      });
      const fake = installFakeWebSocket(t);
      const transport = createConnectTransport({
        baseUrl,
        useBinaryFormat: true,
      });

      const call = callStream(transport, bidiStream, {
        input: createAsyncIterable([requestMessage]),
      });
      const server = await fake.connection;
      server.accept();
      const sent = await fake.sent(3);
      server.send("M[]");
      server.send(
        Uint8Array.of(
          markerB,
          ...toBinary(BidiStreamResponseSchema, responseMessage),
        ),
      );
      server.send("S{}");
      const messages = await readAll((await call).message);

      assert.deepStrictEqual(fake.WebSocket.mock.calls[0].arguments[1], [
        "connectrpc.1+proto",
      ]);
      assert.deepStrictEqual(sent, [
        "M[]",
        Uint8Array.of(
          markerB,
          ...toBinary(BidiStreamRequestSchema, requestMessage),
        ),
        "C",
      ]);
      assert.deepStrictEqual(messages, [responseMessage]);
    });

    it("should raise the error at the end of the stream, with the response header as metadata", async (t) => {
      const end =
        '{"error":{"code":"resource_exhausted","message":"full"},"metadata":{"c":["d"]}}';
      installFakeWebSocket(t, {
        messages: ['M[["a","b"]]', "B{}", `S${end}`],
      });
      const transport = createConnectTransport({ baseUrl });

      const response = await callStream(transport, bidiStream);
      const reader = response.message[Symbol.asyncIterator]();

      assert.ok(!(await reader.next()).done);
      const error = await rejection(reader.next());
      assert.strictEqual(error.code, Code.ResourceExhausted);
      assert.strictEqual(error.rawMessage, "full");
      assert.strictEqual(error.metadata.get("a"), "b");
      assert.strictEqual(error.metadata.get("c"), "d");
    });

    it("should send forwarded, x-forwarded-for, and x-real-ip as metadata", async (t) => {
      const fake = installFakeWebSocket(t, { messages: ["M[]"] });
      const transport = createConnectTransport({ baseUrl });

      await callStream(transport, bidiStream, {
        header: {
          Forwarded: "for=a",
          "X-Forwarded-For": "a",
          "X-Real-Ip": "a",
        },
      });

      const [metadata] = await fake.sent(1);
      assert.strictEqual(
        metadata,
        'M[["forwarded","for=a"],["x-forwarded-for","a"],["x-real-ip","a"]]',
      );
    });

    it("should not open a connection for a reserved header", async (t) => {
      const { WebSocket } = installFakeWebSocket(t, { refuse: true });
      const transport = createConnectTransport({ baseUrl });

      await assert.rejects(
        callStream(transport, bidiStream, {
          header: { "Connect-Timeout-Ms": "1" },
        }),
        connectError(Code.Internal, /"connect-timeout-ms" is reserved/),
      );
      assert.strictEqual(WebSocket.mock.callCount(), 0);
    });

    it("should not send a header that an interceptor sets after it called next", async (t) => {
      const fake = installFakeWebSocket(t, { messages: ["M[]"] });
      const transport = createConnectTransport({
        baseUrl,
        interceptors: [
          (next) => (req) => {
            const response = next(req);
            req.header.set("x-late", "1");
            return response;
          },
        ],
      });

      await callStream(transport, bidiStream);

      const [metadata] = await fake.sent(1);
      assert.strictEqual(metadata, "M[]");
    });

    it("should send nothing after the end of the response, and provide the response, if the request stream goes on and then fails", async (t) => {
      const fake = installFakeWebSocket(t);
      const transport = createConnectTransport({ baseUrl });
      let endResponse = () => {};
      const responseEnded = new Promise<void>((resolve) => {
        endResponse = resolve;
      });
      let endRequest = () => {};
      const requestEnded = new Promise<void>((resolve) => {
        endRequest = resolve;
      });

      const call = callStream(transport, bidiStream, {
        input: (async function* () {
          try {
            yield {};
            await responseEnded;
            yield {};
            throw new ConnectError("request stream failed", Code.Aborted);
          } finally {
            endRequest();
          }
        })(),
      });
      const server = await fake.connection;
      server.accept();
      await fake.sent(2);
      server.send("M[]");
      server.send('S{"metadata":{"c":["d"]}}');
      endResponse();
      // The response is read only after the request stream has failed.
      await requestEnded;
      const response = await call;
      const messages = await readAll(response.message);

      assert.deepStrictEqual(messages, []);
      assert.strictEqual(response.trailer.get("c"), "d");
      assert.deepStrictEqual(await fake.sent(2), ["M[]", "B{}"]);
      assert.strictEqual(fake.closed().code, 1000);
    });

    it("should close with 3102 and a reason cut to 123 bytes if the request stream fails", async (t) => {
      // The reason of a close can have 123 bytes in UTF-8. This one has: 1
      // for "a", and 2 for each "é". With one more "é", it is too long.
      const fitting = `a${"é".repeat(61)}`;
      const fake = installFakeWebSocket(t, { messages: ["M[]"] });
      const transport = createConnectTransport({ baseUrl });

      const response = await callStream(transport, bidiStream, {
        // biome-ignore lint/correctness/useYield: the stream fails before a message
        input: (async function* (): AsyncIterable<never> {
          throw new ConnectError(`${fitting}é`, Code.Aborted);
        })(),
      });

      await assert.rejects(
        readAll(response.message),
        connectError(Code.Aborted),
      );
      // The header is sent before the request stream is read.
      assert.deepStrictEqual(await fake.sent(0), ["M[]"]);
      assert.deepStrictEqual(fake.closed(), { code: 3102, reason: fitting });
    });
  });

  // A client-streaming call has one response message. The client does not
  // wait for the end of the stream to fail the call for a second one: a
  // server that sends it may never end the stream.
  describe("client-streaming call", () => {
    it("should fail the response with unimplemented and close with 3102 if the server sends a second message", async (t) => {
      const fake = installFakeWebSocket(t, {
        messages: ["M[]", "B{}", "B{}"],
      });
      const transport = createConnectTransport({ baseUrl });

      const response = await callStream(transport, clientStream);
      const reader = response.message[Symbol.asyncIterator]();

      assert.ok(!(await reader.next()).done);
      await assert.rejects(
        reader.next(),
        connectError(Code.Unimplemented, /received extra messages/),
      );
      assert.strictEqual(fake.closed().code, 3102);
    });
  });

  describe("connection", () => {
    it("should reject the call with unavailable, and a hint at the server, if the handshake fails", async (t) => {
      installFakeWebSocket(t, { refuse: true });
      const transport = createConnectTransport({ baseUrl });

      await assert.rejects(
        callStream(transport, bidiStream),
        connectError(
          Code.Unavailable,
          /check that the server supports WebSocket for Connect and allows this origin/,
        ),
      );
    });

    // The client offers connectrpc.1+json in these cases. A server without
    // WebSocket support for Connect selects no subprotocol.
    for (const protocol of ["", "connectrpc.1+proto"]) {
      it(`should reject the call and close with 3102 if the server selects the subprotocol "${protocol}"`, async (t) => {
        const fake = installFakeWebSocket(t, {
          protocol,
          messages: ["M[]", "S{}"],
        });
        const transport = createConnectTransport({ baseUrl });

        await assert.rejects(
          callStream(transport, bidiStream),
          connectError(Code.Internal, /unexpected subprotocol/),
        );
        assert.deepStrictEqual(fake.closed(), {
          code: 3102,
          reason: `protocol error: unexpected subprotocol "${protocol}"`,
        });
      });
    }
  });

  describe("protocol error of the server", () => {
    const protocolErrors: {
      name: string;
      messages: string[];
      code: Code;
      message: RegExp;
    }[] = [
      {
        name: "a B message first",
        messages: ["B{}"],
        code: Code.Internal,
        message: /protocol error: first message is not metadata$/,
      },
      {
        name: "a second M message",
        messages: ["M[]", "M[]"],
        code: Code.Internal,
        message: /protocol error: unexpected M message$/,
      },
      {
        name: "a C message",
        messages: ["M[]", "C"],
        code: Code.Internal,
        message: /protocol error: unexpected C message$/,
      },
      {
        name: "a message with an unknown marker",
        messages: ["M[]", "X"],
        code: Code.Internal,
        message: /protocol error: unknown marker "X"$/,
      },
      {
        name: "a B message with an invalid payload",
        messages: ["M[]", "B{"],
        code: Code.InvalidArgument,
        message: /protocol error: /,
      },
    ];
    for (const { name, messages, code, message } of protocolErrors) {
      it(`should fail the call and close with 3102 if the server sends ${name}`, async (t) => {
        const fake = installFakeWebSocket(t, { messages });
        const transport = createConnectTransport({ baseUrl });

        await assert.rejects(
          async () =>
            readAll((await callStream(transport, bidiStream)).message),
          connectError(code, message),
        );
        const { code: closeCode, reason } = fake.closed();
        assert.strictEqual(closeCode, 3102);
        assert.match(String(reason), message);
      });
    }
  });

  // The Connect protocol, "Connection Closure": a connection that closes
  // without an S message is an error, also if it closes with the code 1000.
  // A response that is cut off must not look like a stream that ended.
  describe("connection that closes early", () => {
    const closeCodes: { closeCode: number; code: Code }[] = [
      { closeCode: 1000, code: Code.Unavailable },
      { closeCode: 1007, code: Code.Internal },
      { closeCode: 1009, code: Code.ResourceExhausted },
    ];
    for (const { closeCode, code } of closeCodes) {
      it(`should fail the response with ${Code[code]} after the messages received for the close code ${closeCode}`, async (t) => {
        installFakeWebSocket(t, { messages: ["M[]", "B{}"], closeCode });
        const transport = createConnectTransport({ baseUrl });

        const response = await callStream(transport, bidiStream);
        const reader = response.message[Symbol.asyncIterator]();

        assert.ok(!(await reader.next()).done);
        await assert.rejects(
          reader.next(),
          connectError(code, new RegExp(`closed with code ${closeCode}`)),
        );
      });
    }

    // Node.js 22 delivers a message it has buffered after it failed the
    // connection. An S message among them must not end the call.
    it("should ignore a message that arrives after the connection failed", async (t) => {
      const fake = installFakeWebSocket(t);
      const transport = createConnectTransport({ baseUrl });

      const call = callStream(transport, clientStream);
      const server = await fake.connection;
      server.accept();
      server.send("M[]");
      server.fail();
      server.send("S{}");
      server.close(1006);

      const response = await call;
      await assert.rejects(
        readAll(response.message),
        connectError(Code.Unavailable, /closed with code 1006/),
      );
    });

    it("should reject the call if the connection closes before the response header", async (t) => {
      installFakeWebSocket(t, { messages: [], closeCode: 1000 });
      const transport = createConnectTransport({ baseUrl });

      await assert.rejects(
        callStream(transport, bidiStream),
        connectError(Code.Unavailable, /closed with code 1000/),
      );
    });
  });

  // That a call fails with canceled or deadline_exceeded is tested with
  // runStreamingCall(). Here, the call must not leave a connection open.
  describe("cancellation", () => {
    it("should not open a connection if the signal is already aborted", async (t) => {
      const { WebSocket } = installFakeWebSocket(t, { refuse: true });
      const transport = createConnectTransport({ baseUrl });

      await assert.rejects(
        callStream(transport, bidiStream, { signal: AbortSignal.abort() }),
        connectError(Code.Canceled),
      );
      assert.strictEqual(WebSocket.mock.callCount(), 0);
    });

    it("should reject the call with canceled and close with 1000 if the signal aborts before the connection opens", async (t) => {
      const fake = installFakeWebSocket(t);
      const transport = createConnectTransport({ baseUrl });
      const controller = new AbortController();

      const call = callStream(transport, bidiStream, {
        signal: controller.signal,
      });
      await fake.connection;
      controller.abort();

      await assert.rejects(call, connectError(Code.Canceled));
      assert.strictEqual(fake.closed().code, 1000);
    });

    it("should fail the response with canceled and close with 1000 if the signal aborts before the end of the stream", async (t) => {
      const fake = installFakeWebSocket(t, { messages: ["M[]"] });
      const transport = createConnectTransport({ baseUrl });
      const controller = new AbortController();

      const response = await callStream(transport, bidiStream, {
        signal: controller.signal,
      });
      const read = readAll(response.message);
      controller.abort();

      await assert.rejects(read, connectError(Code.Canceled));
      assert.strictEqual(fake.closed().code, 1000);
    });

    it("should fail the response with deadline_exceeded and close with 1000 if the timeout expires before the end of the stream", async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const fake = installFakeWebSocket(t, { messages: ["M[]"] });
      const transport = createConnectTransport({ baseUrl });

      const response = await callStream(transport, bidiStream, {
        timeoutMs: 50,
      });
      const read = readAll(response.message);
      t.mock.timers.tick(50);

      await assert.rejects(read, connectError(Code.DeadlineExceeded));
      assert.strictEqual(fake.closed().code, 1000);
    });
  });
});
