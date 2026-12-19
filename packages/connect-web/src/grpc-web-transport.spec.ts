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
import { Code } from "@connectrpc/connect";
import { ConformanceService } from "@connectrpc/connect-conformance";
import {
  createAsyncIterable,
  encodeEnvelope,
} from "@connectrpc/connect/protocol";
import {
  grpcStatusOk,
  trailerFlag,
} from "@connectrpc/connect/protocol-grpc-web";
import { createGrpcWebTransport } from "./grpc-web-transport.js";

describe("gRPC-web transport against server sending the status in headers and an empty trailer in the body", () => {
  /**
   * Creates a transport whose server sends the status in a header and an empty trailer.
   */
  function createTransport(grpcStatus: string) {
    return createGrpcWebTransport({
      baseUrl: "https://example.com",
      fetch: async () =>
        new Response(encodeEnvelope(trailerFlag, new Uint8Array()), {
          headers: {
            "Content-Type": "application/grpc-web+proto",
            "grpc-status": grpcStatus,
          },
        }),
    });
  }

  it("should reject unary with OK status for the missing message", async () => {
    const transport = createTransport(grpcStatusOk);
    await assert.rejects(
      transport.unary(
        ConformanceService.method.unary,
        undefined,
        undefined,
        undefined,
        {},
      ),
      { code: Code.Unknown },
    );
  });

  it("should reject unary with the header error status", async () => {
    const transport = createTransport(Code.InvalidArgument.toString());
    await assert.rejects(
      transport.unary(
        ConformanceService.method.unary,
        undefined,
        undefined,
        undefined,
        {},
      ),
      { code: Code.InvalidArgument },
    );
  });

  it("should end server-streaming with OK status without messages", async () => {
    const transport = createTransport(grpcStatusOk);
    const response = await transport.stream(
      ConformanceService.method.serverStream,
      undefined,
      undefined,
      undefined,
      createAsyncIterable([{}]),
    );
    const messages: unknown[] = [];
    for await (const message of response.message) {
      messages.push(message);
    }
    assert.deepStrictEqual(messages, []);
  });

  it("should reject server-streaming with the header error status", async () => {
    const transport = createTransport(Code.InvalidArgument.toString());
    await assert.rejects(
      transport.stream(
        ConformanceService.method.serverStream,
        undefined,
        undefined,
        undefined,
        createAsyncIterable([{}]),
      ),
      { code: Code.InvalidArgument },
    );
  });
});

describe("gRPC-web transport against server sending a trailers-only server-streaming response", () => {
  for (const { name, body } of [
    { name: "an empty body", body: new Uint8Array() },
    {
      name: "an empty trailer in the body",
      body: encodeEnvelope(trailerFlag, new Uint8Array()),
    },
  ]) {
    it(`should provide the headers as trailers with ${name}`, async () => {
      const transport = createGrpcWebTransport({
        baseUrl: "https://example.com",
        fetch: async () =>
          new Response(body, {
            headers: {
              "Content-Type": "application/grpc-web+proto",
              "Grpc-Status": grpcStatusOk,
              "X-Custom": "foo",
            },
          }),
      });
      const response = await transport.stream(
        ConformanceService.method.serverStream,
        undefined,
        undefined,
        undefined,
        createAsyncIterable([{}]),
      );
      for await (const _ of response.message) {
        assert.fail("expected no response messages");
      }
      assert.strictEqual(response.trailer.get("grpc-status"), grpcStatusOk);
      assert.strictEqual(response.trailer.get("x-custom"), "foo");
      assert.strictEqual(response.trailer.has("content-type"), false);
    });
  }
});
