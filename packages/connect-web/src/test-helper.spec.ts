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

// Fakes and helpers shared by the tests of this package. This file has the
// suffix .spec.ts, so that it is not published.

import type { TestContext } from "node:test";
import * as assert from "node:assert";
import type {
  DescMessage,
  DescMethodStreaming,
  DescMethodUnary,
  MessageInitShape,
} from "@bufbuild/protobuf";
import type {
  ContextValues,
  StreamResponse,
  Transport,
  UnaryResponse,
} from "@connectrpc/connect";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  createAsyncIterable,
  encodeEnvelope,
} from "@connectrpc/connect/protocol";

/**
 * The name of the service that the tests call, as it appears in URLs.
 */
export const service = "connectrpc.conformance.v1.ConformanceService";

/**
 * The base URL of the transport, for tests that are not about the base URL.
 */
export const baseUrl = "https://example.com";

/**
 * The optional arguments of a call through a transport.
 */
interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  header?: HeadersInit;
  contextValues?: ContextValues;
}

/**
 * Calls a unary RPC. Sends an empty request message, unless an input is
 * given.
 */
export function callUnary<I extends DescMessage, O extends DescMessage>(
  transport: Transport,
  method: DescMethodUnary<I, O>,
  call: CallOptions & { input?: MessageInitShape<I> } = {},
): Promise<UnaryResponse<I, O>> {
  return transport.unary(
    method,
    call.signal,
    call.timeoutMs,
    call.header,
    call.input ?? ({} as MessageInitShape<I>),
    call.contextValues,
  );
}

/**
 * Calls a streaming RPC. Sends one empty request message, unless an input is
 * given.
 */
export function callStream<I extends DescMessage, O extends DescMessage>(
  transport: Transport,
  method: DescMethodStreaming<I, O>,
  call: CallOptions & { input?: AsyncIterable<MessageInitShape<I>> } = {},
): Promise<StreamResponse<I, O>> {
  return transport.stream(
    method,
    call.signal,
    call.timeoutMs,
    call.header,
    call.input ?? createAsyncIterable([{} as MessageInitShape<I>]),
    call.contextValues,
  );
}

type Frame = string | Uint8Array<ArrayBuffer>;

/**
 * The server side of a fake WebSocket connection.
 */
interface FakeWebSocketServer {
  /**
   * Opens the connection. Selects the subprotocol the client offered, unless
   * another one is given.
   */
  accept(protocol?: string): void;

  /**
   * Sends a message to the client: a string in a text frame, bytes in a
   * binary frame.
   */
  send(data: Frame): void;

  /**
   * Fails the connection, for example because of an invalid frame: the client
   * gets an error event. A close() with the code 1006 follows in a runtime.
   */
  fail(): void;

  /**
   * Closes the connection. Before accept(), this is a failed handshake, which
   * a browser reports with the code 1006.
   */
  close(code: number): void;
}

/**
 * What the server of a fake WebSocket does on its own when a client
 * connects.
 */
interface FakeWebSocketScript {
  /**
   * Fail the handshake, instead of accepting the connection.
   */
  refuse?: boolean;

  /**
   * The subprotocol to select, instead of the one the client offered.
   */
  protocol?: string;

  /**
   * The messages to send once the connection is open. They all arrive before
   * the client sends anything. After an S message, the client sends nothing:
   * do not combine an S message in a script with sent().
   */
  messages?: Frame[];

  /**
   * The code to close the connection with after the messages. By default,
   * the server leaves the connection open.
   */
  closeCode?: number;
}

/**
 * Installs a fake of the WebSocket API for a test.
 *
 * With a script, the server accepts every connection, sends the messages of
 * the script, and closes if the script says so. Without a script, the server
 * does nothing until the test acts for it through `connection`.
 *
 * Like in a web browser, events fire after the constructor returned, and the
 * close event follows a close() by the client.
 */
export function installFakeWebSocket(
  t: TestContext,
  script?: FakeWebSocketScript,
) {
  const frames: Frame[] = [];
  let onFrame: (() => void) | undefined;
  let onConnection: (server: FakeWebSocketServer) => void;
  const connection = new Promise<FakeWebSocketServer>((resolve) => {
    onConnection = resolve;
  });

  class FakeWebSocket extends EventTarget {
    binaryType = "blob";
    protocol = "";
    isOpen = false;
    isClosing = false;
    isClosed = false;

    constructor(_url: string, protocols: string[]) {
      super();
      const server: FakeWebSocketServer = {
        accept: (protocol = protocols[0]) => {
          this.protocol = protocol;
          this.isOpen = true;
          this.dispatchEvent(new Event("open"));
        },
        send: (frame) => {
          let data: string | ArrayBuffer | Blob = new Blob([frame]);
          if (typeof frame === "string") {
            data = frame;
          } else if (this.binaryType === "arraybuffer") {
            data = new Uint8Array(frame).buffer;
          }
          this.dispatchEvent(new MessageEvent("message", { data }));
        },
        fail: () => this.dispatchEvent(new Event("error")),
        close: (code) => this.dispatchClose(code),
      };
      queueMicrotask(() => {
        onConnection(server);
        if (script?.refuse === true) {
          server.close(1006);
        } else if (script !== undefined) {
          server.accept(script.protocol);
          for (const message of script.messages ?? []) {
            server.send(message);
          }
          if (script.closeCode !== undefined) {
            server.close(script.closeCode);
          }
        }
      });
    }

    // Like in a web browser, send() fails before the connection is open, and
    // does nothing once the connection is closing.
    send(data: Frame): void {
      assert.ok(this.isOpen, "send() before the connection is open");
      if (this.isClosing || this.isClosed) {
        return;
      }
      frames.push(data);
      onFrame?.();
    }

    close(code?: number, _reason?: string): void {
      this.isClosing = true;
      queueMicrotask(() => this.dispatchClose(code ?? 1005));
    }

    dispatchClose(code: number): void {
      if (!this.isClosed) {
        this.isClosed = true;
        this.dispatchEvent(Object.assign(new Event("close"), { code }));
      }
    }
  }

  const close = t.mock.method(FakeWebSocket.prototype, "close");
  const mocks = {
    /**
     * Records the calls of the constructor: the URL and the subprotocols.
     */
    WebSocket: t.mock.fn(FakeWebSocket),

    /**
     * Returns the code and the reason of the first close() by the client.
     * Both are undefined if the client has not closed a connection.
     */
    closed(): { code: number | undefined; reason: string | undefined } {
      const [code, reason] = close.mock.calls[0]?.arguments ?? [];
      return { code, reason };
    },

    /**
     * Resolves with the server side of the first connection, once the client
     * has created it.
     */
    connection,

    /**
     * Resolves with all messages the client has sent, once there are at
     * least as many as the given count.
     */
    async sent(count: number): Promise<Frame[]> {
      while (frames.length < count) {
        await new Promise<void>((resolve) => {
          onFrame = resolve;
        });
      }
      return [...frames];
    },
  };
  t.mock.property(
    globalThis,
    "WebSocket",
    mocks.WebSocket as unknown as typeof WebSocket,
  );
  return mocks;
}

/**
 * Sets a global for a test, as a web browser provides it.
 */
export function installGlobal(
  t: TestContext,
  name: "location" | "document",
  value: object,
): void {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true });
  t.after(() => {
    if (descriptor === undefined) {
      Reflect.deleteProperty(globalThis, name);
    } else {
      Object.defineProperty(globalThis, name, descriptor);
    }
  });
}

/**
 * Creates a fake of the fetch API that records its calls, and answers each
 * with a new response from the given function. Without a function, every
 * call fails like fetch does for a server that cannot be reached.
 */
export function fakeFetch(t: TestContext, respond?: () => Response) {
  return t.mock.fn<typeof fetch>(() =>
    respond === undefined
      ? Promise.reject(new TypeError("fetch failed"))
      : Promise.resolve(respond()),
  );
}

/**
 * Creates the response of a Connect server to a streaming call over HTTP,
 * with the given envelopes as the body, or with the given stream as the
 * body. Headers add to, or replace, the content type for the JSON format.
 */
export function streamResponse(
  body: Uint8Array<ArrayBuffer>[] | ReadableStream<Uint8Array>,
  headers?: Record<string, string>,
): Response {
  return new Response(Array.isArray(body) ? new Blob(body) : body, {
    headers: { "content-type": "application/connect+json", ...headers },
  });
}

/**
 * Creates an envelope of the Connect protocol for a streaming body. Flags
 * are 0 for a message, or endStreamFlag for the EndStreamResponse.
 */
export function envelope(
  flags: number,
  data: string | Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  return encodeEnvelope(
    flags,
    typeof data === "string" ? new TextEncoder().encode(data) : data,
  );
}

/**
 * Reads a stream to its end.
 */
export async function readAll<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = [];
  for await (const item of stream) {
    all.push(item);
  }
  return all;
}

/**
 * Returns the ConnectError that a promise rejects with, for tests that look
 * at more than its code and message. Fails if the promise resolves, or
 * rejects with anything else.
 */
export async function rejection(
  promise: Promise<unknown>,
): Promise<ConnectError> {
  let reason: unknown;
  try {
    await promise;
  } catch (e) {
    reason = e;
  }
  assert.ok(
    reason instanceof ConnectError,
    `expected a rejection with a ConnectError, got: ${String(reason)}`,
  );
  return reason;
}

/**
 * For assert.rejects() and assert.throws(): expects a ConnectError with the
 * given code, and with a message that matches, if one is given.
 */
export function connectError(
  code: Code,
  message?: RegExp,
): (e: unknown) => true {
  return (e) => {
    assert.ok(
      e instanceof ConnectError,
      `expected a ConnectError, got: ${String(e)}`,
    );
    assert.strictEqual(Code[e.code], Code[code]);
    if (message !== undefined) {
      assert.match(e.message, message);
    }
    return true;
  };
}
