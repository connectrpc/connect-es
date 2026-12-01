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
import type {
  DescMethod,
  DescMethodStreaming,
  DescMethodUnary,
} from "@bufbuild/protobuf";
import type { Interceptor } from "@connectrpc/connect";
import { ConformanceService } from "@connectrpc/connect-conformance";
import { createTransport } from "./transport.js";

describe("createTransport()", () => {
  const routes: {
    method: DescMethodUnary | DescMethodStreaming;
    defaultValue: boolean;
  }[] = [
    { method: ConformanceService.method.unary, defaultValue: false },
    { method: ConformanceService.method.serverStream, defaultValue: false },
    { method: ConformanceService.method.clientStream, defaultValue: true },
    { method: ConformanceService.method.bidiStream, defaultValue: true },
  ];
  for (const useWebsocket of [undefined, true, false]) {
    for (const { method, defaultValue } of routes) {
      const webSocket = useWebsocket ?? defaultValue;
      it(`should use ${webSocket ? "WebSocket" : "HTTP"} for ${method.name} with useWebsocket ${useWebsocket}`, async (t) => {
        const fetch = t.mock.fn(() => Promise.reject(new Error("fetch")));
        class FakeWebSocket {
          constructor(_url: string) {
            throw new Error("WebSocket");
          }
        }
        const WebSocket = t.mock.fn(FakeWebSocket);
        t.mock.property(
          globalThis,
          "WebSocket",
          WebSocket as unknown as typeof globalThis.WebSocket,
        );
        const selector = t.mock.fn(
          (_method: DescMethod, _defaultValue: boolean) =>
            useWebsocket ?? defaultValue,
        );
        const interceptor = t.mock.fn<Interceptor>((next) => next);
        const transport = createTransport({
          baseUrl: "https://example.com",
          fetch,
          interceptors: [interceptor],
          useWebsocket: useWebsocket === undefined ? undefined : selector,
        });

        await assert.rejects(
          method.methodKind === "unary"
            ? transport.unary(method, undefined, undefined, undefined, {})
            : transport.stream(
                method,
                undefined,
                undefined,
                undefined,
                (async function* () {
                  yield {};
                })(),
              ),
          // createConnectTransport() rejects client and bidi streams before
          // it calls fetch.
          webSocket
            ? /WebSocket/
            : defaultValue
              ? /does not support streaming request bodies/
              : /fetch/,
        );
        assert.strictEqual(interceptor.mock.callCount(), 1);
        assert.strictEqual(WebSocket.mock.callCount(), webSocket ? 1 : 0);
        if (webSocket) {
          assert.match(
            WebSocket.mock.calls[0].arguments[0],
            /^wss:\/\/example\.com\//,
          );
        }
        if (useWebsocket !== undefined) {
          assert.strictEqual(selector.mock.callCount(), 1);
          assert.deepStrictEqual(selector.mock.calls[0].arguments, [
            method,
            defaultValue,
          ]);
        }
      });
    }
  }

  it("should reject if useWebsocket throws", async () => {
    const transport = createTransport({
      baseUrl: "https://example.com",
      useWebsocket() {
        throw new Error("selector");
      },
    });
    await assert.rejects(
      transport.unary(
        ConformanceService.method.unary,
        undefined,
        undefined,
        undefined,
        {},
      ),
      /selector/,
    );
  });
});
