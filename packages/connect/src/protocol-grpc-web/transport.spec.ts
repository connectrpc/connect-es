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

import { describe, it, beforeEach } from "node:test";
import * as assert from "node:assert";
import { create, toBinary } from "@bufbuild/protobuf";
import type { Transport } from "../transport.js";
import { createTransport } from "./transport.js";
import type {
  UniversalClientRequest,
  UniversalClientResponse,
} from "../protocol/index.js";
import { createAsyncIterable, encodeEnvelope } from "../protocol/index.js";
import { ConnectError } from "../connect-error.js";
import { Code } from "../code.js";
import { trailerFlag, trailerSerialize } from "./trailer.js";
import { grpcStatusOk } from "../protocol-grpc/trailer-status.js";
import { createServiceDesc } from "../descriptor-helper.spec.js";
import { Int32ValueSchema, StringValueSchema } from "@bufbuild/protobuf/wkt";
import type { StringValue } from "@bufbuild/protobuf/wkt";

const TestService = createServiceDesc({
  typeName: "TestService",
  method: {
    unary: {
      input: Int32ValueSchema,
      output: StringValueSchema,
      methodKind: "unary",
    },
    server: {
      input: Int32ValueSchema,
      output: StringValueSchema,
      methodKind: "server_streaming",
    },
    client: {
      input: Int32ValueSchema,
      output: StringValueSchema,
      methodKind: "client_streaming",
    },
    biDi: {
      input: Int32ValueSchema,
      output: StringValueSchema,
      methodKind: "bidi_streaming",
    },
  },
});

describe("gRPC-web transport", () => {
  const defaultOptions = {
    baseUrl: "http://example.com",
    interceptors: [],
    acceptCompression: [],
    compressMinBytes: 0,
    readMaxBytes: 0xffffff,
    sendCompression: null,
    useBinaryFormat: true,
    writeMaxBytes: 0xffffff,
  };
  describe("against server responding with an error", () => {
    let httpRequestAborted = false;
    let transport: Transport = null as unknown as Transport;
    beforeEach(() => {
      httpRequestAborted = false;
      transport = createTransport({
        httpClient(
          request: UniversalClientRequest,
        ): Promise<UniversalClientResponse> {
          request.signal?.addEventListener("abort", () => {
            httpRequestAborted = true;
          });
          return Promise.resolve({
            status: 200,
            header: new Headers({
              "Content-Type": "application/grpc-web+proto",
            }),
            body: createAsyncIterable([
              encodeEnvelope(
                0,
                toBinary(
                  StringValueSchema,
                  create(StringValueSchema, { value: "abc" }),
                ),
              ),
              encodeEnvelope(
                trailerFlag,
                trailerSerialize(
                  new Headers({
                    "grpc-status": Code.ResourceExhausted.toString(),
                    "grpc-message": "foo",
                  }),
                ),
              ),
            ]),
            trailer: new Headers(),
          });
        },
        ...defaultOptions,
      });
    });
    it("should cancel the HTTP request for unary", async () => {
      await assert.rejects(
        transport.unary(
          TestService.method.unary,
          undefined,
          undefined,
          undefined,
          {},
        ),
        (e) => {
          assert.ok(e instanceof ConnectError);
          assert.strictEqual(e.message, "[resource_exhausted] foo");
          return true;
        },
      );
      assert.ok(httpRequestAborted);
    });
    it("should cancel the HTTP request for server-streaming", async () => {
      const res = await transport.stream(
        TestService.method.server,
        undefined,
        undefined,
        undefined,
        createAsyncIterable([]),
      );
      const messagesReceived: StringValue[] = [];
      await assert.rejects(
        (async () => {
          for await (const m of res.message) {
            messagesReceived.push(m);
          }
        })(),
        (e) => {
          assert.ok(e instanceof ConnectError);
          assert.strictEqual(e.message, "[resource_exhausted] foo");
          return true;
        },
      );
      assert.strictEqual(messagesReceived.length, 1);
      assert.ok(httpRequestAborted);
    });
  });
  describe("against server sending the status in headers and an empty trailer in the body", () => {
    /**
     * Creates a transport whose server sends the status in a header and an empty trailer.
     */
    function createTrailersOnlyTransport(grpcStatus: string) {
      return createTransport({
        httpClient: async () => ({
          status: 200,
          header: new Headers({
            "Content-Type": "application/grpc-web+proto",
            "grpc-status": grpcStatus,
          }),
          body: createAsyncIterable([
            encodeEnvelope(trailerFlag, new Uint8Array()),
          ]),
          trailer: new Headers(),
        }),
        ...defaultOptions,
      });
    }
    it("should reject unary with OK status for the missing message", async () => {
      const transport = createTrailersOnlyTransport(grpcStatusOk);
      await assert.rejects(
        transport.unary(
          TestService.method.unary,
          undefined,
          undefined,
          undefined,
          {},
        ),
        { code: Code.Unknown },
      );
    });
    it("should reject unary with the header error status", async () => {
      const transport = createTrailersOnlyTransport(
        Code.InvalidArgument.toString(),
      );
      await assert.rejects(
        transport.unary(
          TestService.method.unary,
          undefined,
          undefined,
          undefined,
          {},
        ),
        { code: Code.InvalidArgument },
      );
    });
    it("should end server-streaming with OK status without messages", async () => {
      const transport = createTrailersOnlyTransport(grpcStatusOk);
      const res = await transport.stream(
        TestService.method.server,
        undefined,
        undefined,
        undefined,
        createAsyncIterable([]),
      );
      const messagesReceived: StringValue[] = [];
      for await (const m of res.message) {
        messagesReceived.push(m);
      }
      assert.deepStrictEqual(messagesReceived, []);
    });
    it("should reject server-streaming with the header error status", async () => {
      const transport = createTrailersOnlyTransport(
        Code.InvalidArgument.toString(),
      );
      await assert.rejects(
        transport.stream(
          TestService.method.server,
          undefined,
          undefined,
          undefined,
          createAsyncIterable([]),
        ),
        { code: Code.InvalidArgument },
      );
    });
  });
});
