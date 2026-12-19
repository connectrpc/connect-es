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
import { runInNewContext } from "node:vm";
import { create, toBinary } from "@bufbuild/protobuf";
import type { DescMethodUnary } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import { createAsyncIterable } from "@connectrpc/connect/protocol";
import { endStreamFlag } from "@connectrpc/connect/protocol-connect";
import {
  ConformanceService,
  ServerStreamRequestSchema,
  ServerStreamResponseSchema,
} from "@connectrpc/connect-conformance";
import { createConnectTransport } from "./connect-transport.js";
import {
  baseUrl,
  callStream,
  callUnary,
  connectError,
  envelope,
  fakeFetch,
  readAll,
  rejection,
  service,
  streamResponse,
} from "./test-helper.spec.js";

// The tests in this file cover calls over HTTP: what a call sends and
// receives with the fetch API. They make the calls through the transport,
// with a fake of the fetch API in place of a server.

const { unary, idempotentUnary, serverStream } = ConformanceService.method;

describe("createConnectTransport() over HTTP", () => {
  describe("unary call", () => {
    it("should POST the message as JSON, and return the response message, header, and trailer", async (t) => {
      const fetch = fakeFetch(
        t,
        () =>
          new Response('{"payload":{"data":"Ag=="}}', {
            headers: {
              "content-type": "application/json",
              a: "b",
              "trailer-c": "d",
            },
          }),
      );
      const transport = createConnectTransport({ baseUrl, fetch });

      const response = await callUnary(transport, unary, {
        header: { "x-request": "1" },
        input: { requestData: new Uint8Array([1]) },
      });

      const request = new Request(...fetch.mock.calls[0].arguments);
      assert.strictEqual(request.method, "POST");
      assert.strictEqual(request.url, `https://example.com/${service}/Unary`);
      assert.deepStrictEqual(
        [...request.headers],
        [
          ["connect-protocol-version", "1"],
          ["content-type", "application/json"],
          ["x-request", "1"],
        ],
      );
      assert.strictEqual(await request.text(), '{"requestData":"AQ=="}');
      assert.deepStrictEqual(
        response.message.payload?.data,
        new Uint8Array([2]),
      );
      assert.strictEqual(response.header.get("a"), "b");
      assert.strictEqual(response.trailer.get("c"), "d");
    });

    it("should GET, with the message in the query, for a method without side effects with useHttpGet", async (t) => {
      const fetch = fakeFetch(t);
      const transport = createConnectTransport({
        baseUrl,
        fetch,
        useHttpGet: true,
      });

      await assert.rejects(
        callUnary(transport, idempotentUnary, {
          header: { "x-request": "1" },
          input: { requestData: new Uint8Array([1]) },
        }),
      );

      const request = new Request(...fetch.mock.calls[0].arguments);
      assert.strictEqual(request.method, "GET");
      assert.strictEqual(
        request.url,
        `https://example.com/${service}/IdempotentUnary?connect=v1&encoding=json&message=%7B%22requestData%22%3A%22AQ%3D%3D%22%7D`,
      );
      assert.deepStrictEqual([...request.headers], [["x-request", "1"]]);
      assert.strictEqual(request.body, null);
    });

    // Only IdempotentUnary is declared to have no side effects.
    const posts: {
      method: DescMethodUnary;
      useHttpGet: boolean | undefined;
    }[] = [
      { method: idempotentUnary, useHttpGet: undefined },
      { method: unary, useHttpGet: true },
    ];
    for (const { method, useHttpGet } of posts) {
      it(`should POST for ${method.name} with useHttpGet ${useHttpGet}`, async (t) => {
        const fetch = fakeFetch(t);
        const transport = createConnectTransport({
          baseUrl,
          fetch,
          useHttpGet,
        });

        await assert.rejects(callUnary(transport, method));

        assert.strictEqual(fetch.mock.calls[0].arguments[1]?.method, "POST");
      });
    }

    it("should raise the error of an error response, with the response header as metadata", async (t) => {
      const fetch = fakeFetch(
        t,
        () =>
          new Response('{"code":"permission_denied","message":"no"}', {
            status: 403,
            headers: { "content-type": "application/json", a: "b" },
          }),
      );
      const transport = createConnectTransport({ baseUrl, fetch });

      const error = await rejection(callUnary(transport, unary));

      assert.strictEqual(error.code, Code.PermissionDenied);
      assert.strictEqual(error.rawMessage, "no");
      assert.strictEqual(error.metadata.get("a"), "b");
    });

    it("should use the code of the HTTP status for an error response with a JSON content type and a body that is not JSON", async (t) => {
      // For example from a proxy.
      const fetch = fakeFetch(
        t,
        () =>
          new Response("Service Unavailable", {
            status: 503,
            headers: { "content-type": "application/json", a: "b" },
          }),
      );
      const transport = createConnectTransport({ baseUrl, fetch });

      const error = await rejection(callUnary(transport, unary));

      assert.strictEqual(error.code, Code.Unavailable);
      assert.strictEqual(error.rawMessage, "HTTP 503");
      assert.strictEqual(error.metadata.get("a"), "b");
    });

    it("should recognize a SyntaxError from another realm", async (t) => {
      const fetch = fakeFetch(t, () => {
        const response = new Response(null, {
          status: 503,
          headers: { "content-type": "application/json" },
        });
        // A custom fetch may parse JSON in another realm, where the error is
        // not an instance of our SyntaxError.
        response.json = async () => runInNewContext("JSON.parse('')");
        return response;
      });
      const transport = createConnectTransport({ baseUrl, fetch });

      await assert.rejects(
        callUnary(transport, unary),
        /\[unavailable] HTTP 503/,
      );
    });

    it("should not replace a failure to read the body of an error response", async (t) => {
      const fetch = fakeFetch(
        t,
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError("connection lost"));
              },
            }),
            { status: 503, headers: { "content-type": "application/json" } },
          ),
      );
      const transport = createConnectTransport({ baseUrl, fetch });

      await assert.rejects(
        callUnary(transport, unary),
        /\[unknown] connection lost/,
      );
    });
  });

  describe("server-streaming call", () => {
    it("should POST the message in one envelope, and provide the response header, messages, and trailer", async (t) => {
      const fetch = fakeFetch(t, () =>
        streamResponse(
          [
            envelope(0, '{"payload":{"data":"Ag=="}}'),
            envelope(0, '{"payload":{"data":"Aw=="}}'),
            envelope(endStreamFlag, '{"metadata":{"c":["d"]}}'),
          ],
          { a: "b" },
        ),
      );
      const transport = createConnectTransport({ baseUrl, fetch });

      const response = await callStream(transport, serverStream, {
        header: { "x-request": "1" },
        input: createAsyncIterable([{ requestData: new Uint8Array([1]) }]),
      });
      const messages = await readAll(response.message);

      const request = new Request(...fetch.mock.calls[0].arguments);
      assert.strictEqual(request.method, "POST");
      assert.strictEqual(
        request.url,
        `https://example.com/${service}/ServerStream`,
      );
      assert.deepStrictEqual(
        [...request.headers],
        [
          ["connect-protocol-version", "1"],
          ["content-type", "application/connect+json"],
          ["x-request", "1"],
        ],
      );
      assert.deepStrictEqual(
        new Uint8Array(await request.arrayBuffer()),
        envelope(0, '{"requestData":"AQ=="}'),
      );
      assert.strictEqual(response.header.get("a"), "b");
      assert.deepStrictEqual(
        messages.map((message) => message.payload?.data),
        [new Uint8Array([2]), new Uint8Array([3])],
      );
      assert.strictEqual(response.trailer.get("c"), "d");
    });

    it("should send and receive messages in the binary format with useBinaryFormat", async (t) => {
      const requestMessage = create(ServerStreamRequestSchema, {
        requestData: new Uint8Array([1]),
      });
      const responseMessage = create(ServerStreamResponseSchema, {
        payload: { data: new Uint8Array([2]) },
      });
      const fetch = fakeFetch(t, () =>
        streamResponse(
          [
            envelope(0, toBinary(ServerStreamResponseSchema, responseMessage)),
            envelope(endStreamFlag, "{}"),
          ],
          { "content-type": "application/connect+proto" },
        ),
      );
      const transport = createConnectTransport({
        baseUrl,
        fetch,
        useBinaryFormat: true,
      });

      const response = await callStream(transport, serverStream, {
        input: createAsyncIterable([requestMessage]),
      });
      const messages = await readAll(response.message);

      const request = new Request(...fetch.mock.calls[0].arguments);
      assert.strictEqual(
        request.headers.get("content-type"),
        "application/connect+proto",
      );
      assert.deepStrictEqual(
        new Uint8Array(await request.arrayBuffer()),
        envelope(0, toBinary(ServerStreamRequestSchema, requestMessage)),
      );
      assert.deepStrictEqual(messages, [responseMessage]);
    });

    it("should raise the error at the end of the stream, with the response header as metadata", async (t) => {
      const end =
        '{"error":{"code":"resource_exhausted","message":"full"},"metadata":{"c":["d"]}}';
      const fetch = fakeFetch(t, () =>
        streamResponse([envelope(0, "{}"), envelope(endStreamFlag, end)], {
          a: "b",
        }),
      );
      const transport = createConnectTransport({ baseUrl, fetch });

      const response = await callStream(transport, serverStream);
      const reader = response.message[Symbol.asyncIterator]();

      assert.ok(!(await reader.next()).done);
      const error = await rejection(reader.next());
      assert.strictEqual(error.code, Code.ResourceExhausted);
      assert.strictEqual(error.rawMessage, "full");
      assert.strictEqual(error.metadata.get("a"), "b");
      assert.strictEqual(error.metadata.get("c"), "d");
    });

    // The response is validated before its body is read.
    const invalidResponses: {
      name: string;
      status: number;
      contentType: string;
      code: Code;
    }[] = [
      {
        name: "the HTTP status 503",
        status: 503,
        contentType: "text/html",
        code: Code.Unavailable,
      },
      {
        name: "the content type text/html",
        status: 200,
        contentType: "text/html",
        code: Code.Unknown,
      },
    ];
    for (const { name, status, contentType, code } of invalidResponses) {
      it(`should reject the call with ${Code[code]}, and the response header as metadata, for a response with ${name}`, async (t) => {
        const fetch = fakeFetch(
          t,
          () =>
            new Response("<html></html>", {
              status,
              headers: { "content-type": contentType, a: "b" },
            }),
        );
        const transport = createConnectTransport({ baseUrl, fetch });

        const error = await rejection(callStream(transport, serverStream));

        assert.strictEqual(error.code, code);
        assert.strictEqual(error.metadata.get("a"), "b");
      });
    }

    // A response that is cut off must not look like a stream that ended.
    it("should fail the response after the messages received if the body ends early, without an EndStreamResponse", async (t) => {
      const fetch = fakeFetch(t, () => streamResponse([envelope(0, "{}")]));
      const transport = createConnectTransport({ baseUrl, fetch });

      const response = await callStream(transport, serverStream);
      const reader = response.message[Symbol.asyncIterator]();

      assert.ok(!(await reader.next()).done);
      // Not connectError(): this error is a string, not a ConnectError.
      await assert.rejects(reader.next(), /missing EndStreamResponse/);
    });
  });

  // That a call fails with canceled or deadline_exceeded is tested with
  // runUnaryCall() and runStreamingCall(). Here, the signal and the timeout
  // must reach the fetch API, so that the request is aborted.
  describe("cancellation", () => {
    it("should reject a unary call with canceled, and abort the request, if the signal aborts before the response", async (t) => {
      // A server that does not respond: the request stays pending until its
      // signal aborts, and then fails with the reason, like fetch does.
      const fetch = t.mock.fn<typeof globalThis.fetch>(
        (_input, init) =>
          new Promise((_resolve, reject) => {
            const signal = init?.signal;
            signal?.addEventListener("abort", () => reject(signal.reason));
          }),
      );
      const transport = createConnectTransport({ baseUrl, fetch });
      const controller = new AbortController();

      const response = callUnary(transport, unary, {
        signal: controller.signal,
      });
      assert.strictEqual(fetch.mock.callCount(), 1);
      controller.abort();

      await assert.rejects(response, connectError(Code.Canceled));
      assert.ok(fetch.mock.calls[0].arguments[1]?.signal?.aborted);
    });

    it("should fail the response of a server-streaming call with canceled, and abort the request, if the signal aborts before the end of the stream", async (t) => {
      const fetch = fakeFetch(t, () => streamResponse(new ReadableStream()));
      const transport = createConnectTransport({ baseUrl, fetch });
      const controller = new AbortController();

      const response = await callStream(transport, serverStream, {
        signal: controller.signal,
      });
      const read = readAll(response.message);
      controller.abort();

      await assert.rejects(read, connectError(Code.Canceled));
      assert.ok(fetch.mock.calls[0].arguments[1]?.signal?.aborted);
    });

    it("should fail the response of a server-streaming call with deadline_exceeded, and abort the request, if the timeout expires before the end of the stream", async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const fetch = fakeFetch(t, () => streamResponse(new ReadableStream()));
      const transport = createConnectTransport({ baseUrl, fetch });

      const response = await callStream(transport, serverStream, {
        timeoutMs: 50,
      });
      const read = readAll(response.message);
      t.mock.timers.tick(50);

      await assert.rejects(read, connectError(Code.DeadlineExceeded));
      assert.ok(fetch.mock.calls[0].arguments[1]?.signal?.aborted);
    });
  });
});
