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

import type {
  DescMessage,
  DescMethodStreaming,
  MessageInitShape,
  MessageShape,
} from "@bufbuild/protobuf";
import type {
  ContextValues,
  StreamRequest,
  StreamResponse,
} from "@connectrpc/connect";
import { Code, ConnectError, createContextValues } from "@connectrpc/connect";
import {
  createMethodUrl,
  getAbortSignalReason,
  runStreamingCall,
} from "@connectrpc/connect/protocol";
import {
  closeCodeConnectClientError,
  closeCodeInvalidFramePayloadData,
  closeCodeMessageTooBig,
  closeCodeNormalClosure,
  deserializeMessage,
  protocolError,
  queryParamTimeoutMs,
  serializeMessage,
  subprotocolJson,
  subprotocolProto,
  validateMetadata,
} from "@connectrpc/connect/protocol-connect-websocket";
import type {
  ClientMessage,
  MessageSerializationOptions,
} from "@connectrpc/connect/protocol-connect-websocket";
import { createAsyncQueue } from "./async-queue.js";
import type { ConnectTransportOptions } from "./connect-transport.js";

/**
 * Runs a streaming call over WebSocket, on a new connection.
 */
export async function webSocketStream<
  I extends DescMessage,
  O extends DescMessage,
>(
  options: ConnectTransportOptions,
  method: DescMethodStreaming<I, O>,
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  header: HeadersInit | undefined,
  input: AsyncIterable<MessageInitShape<I>>,
  contextValues?: ContextValues,
): Promise<StreamResponse<I, O>> {
  return await runStreamingCall<I, O>({
    interceptors: options.interceptors,
    timeoutMs,
    signal,
    req: {
      stream: true,
      service: method.parent,
      method,
      requestMethod: "GET",
      url: createWebSocketUrl(options.baseUrl, method, timeoutMs),
      header: new Headers(header),
      contextValues: contextValues ?? createContextValues(),
      message: input,
    },
    next: (req) => openWebSocketStream(options, method, req),
  });
}

/**
 * Creates the WebSocket URL of a call from the base URL of the transport.
 */
export function createWebSocketUrl(
  baseUrl: string,
  method: DescMethodStreaming,
  timeoutMs: number | undefined,
): string {
  // Resolve a relative base URL the same way as fetch does: against the base
  // URL of the document, which a <base> element can change, or against the
  // location where there is no document, for example in a worker.
  let url: URL;
  try {
    url = new URL(
      baseUrl || "/",
      globalThis.document?.baseURI ?? globalThis.location?.href,
    );
  } catch (_) {
    throw new ConnectError(
      `cannot resolve base URL "${baseUrl}"`,
      Code.Internal,
    );
  }
  switch (url.protocol) {
    case "http:":
      url.protocol = "ws:";
      break;
    case "https:":
      url.protocol = "wss:";
      break;
    default:
      throw new ConnectError(
        `base URL scheme "${url.protocol}" must be http or https`,
        Code.Internal,
      );
  }

  url.pathname = createMethodUrl(url.pathname, method);
  url.hash = "";
  if (timeoutMs !== undefined) {
    url.searchParams.set(queryParamTimeoutMs, `${timeoutMs}`);
  }
  return url.toString();
}

/**
 * Runs one call on a new connection, and returns once the header is read.
 */
async function openWebSocketStream<
  I extends DescMessage,
  O extends DescMessage,
>(
  options: ConnectTransportOptions,
  method: DescMethodStreaming<I, O>,
  req: StreamRequest<I, O>,
): Promise<StreamResponse<I, O>> {
  // We send the headers as they are now. An interceptor cannot change them
  // after it called next().
  const requestHeader = new Headers(req.header);
  validateMetadata(requestHeader);
  const serializationOptions: MessageSerializationOptions = {
    jsonOptions: options.jsonOptions,
    binaryOptions: options.binaryOptions,
    useBinaryFormat: options.useBinaryFormat ?? false,
  };
  const subprotocol = serializationOptions.useBinaryFormat
    ? subprotocolProto
    : subprotocolJson;
  req.signal.throwIfAborted();
  const socket = new WebSocket(req.url, [subprotocol]);
  socket.binaryType = "arraybuffer";
  const messageQueue = createAsyncQueue<string | Uint8Array>();

  function close(closeCode: number, reason?: string): void {
    messageQueue.end();
    // A Close frame holds at most 125 bytes:
    //
    // - code: 2 bytes
    // - reason: 123 UTF-8 bytes
    //
    // close() throws a SyntaxError for a reason that won't fit, so we truncate it here.
    const { read } = new TextEncoder().encodeInto(
      reason ?? "",
      new Uint8Array(123),
    );
    socket.close(closeCode, reason?.slice(0, read));
  }
  req.signal.addEventListener("abort", () => close(closeCodeNormalClosure), {
    once: true,
  });

  const closed = new Promise<number>((resolve) => {
    socket.addEventListener("close", (event) => {
      messageQueue.end();
      resolve(event.code);
    });
  });
  // Once the connection has failed, the close event that follows is the
  // outcome of the call. A runtime must not deliver a message after that, but
  // Node.js 22 does, if it has one buffered: we ignore it.
  let failed = false;
  socket.addEventListener("error", () => {
    failed = true;
    messageQueue.end();
  });
  // After the S message of the server, we must not send anything but a Close
  // frame: see the Connect protocol, "Message Ordering and Cardinality".
  let serverEnded = false;
  socket.addEventListener("message", (event) => {
    if (failed) {
      return;
    }
    // "S" is the marker of the S message, which is always a text frame. See
    // deserializeMessage().
    serverEnded ||= typeof event.data === "string" && event.data[0] === "S";
    // TODO: Limit the queue, since WebSocket cannot pause for backpressure.
    messageQueue.push(
      typeof event.data === "string"
        ? event.data
        : new Uint8Array(event.data as ArrayBuffer),
    );
  });

  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    req.signal.addEventListener(
      "abort",
      () => reject(getAbortSignalReason(req.signal)),
      {
        once: true,
      },
    );
    void closed.then(() =>
      reject(
        new ConnectError(
          "WebSocket connection failed: check that the server supports WebSocket for Connect and allows this origin",
          Code.Unavailable,
        ),
      ),
    );
  });
  if (socket.protocol !== subprotocol) {
    const error = protocolError(`unexpected subprotocol "${socket.protocol}"`);
    close(closeCodeConnectClientError, error.rawMessage);
    throw error;
  }

  let sendError: ConnectError | undefined;
  function send(message: ClientMessage<MessageShape<I>>): void {
    if (!req.signal.aborted && !serverEnded) {
      socket.send(
        serializeMessage(message, method.input, serializationOptions),
      );
    }
  }
  async function sendMessages(): Promise<void> {
    try {
      send({ type: "metadata", value: requestHeader });
      for await (const message of req.message) {
        // TODO: Wait while socket.bufferedAmount is high, for backpressure.
        send({ type: "body", value: message });
      }
      send({ type: "end", value: undefined });
    } catch (e) {
      if (serverEnded) {
        // The outcome of the call is the one of the server. The connection
        // closes when the S message is read.
        return;
      }
      sendError = ConnectError.from(e);
      close(closeCodeConnectClientError, sendError.rawMessage);
    }
  }
  void sendMessages();

  const trailer = new Headers();

  async function read() {
    try {
      const result = await messageQueue.next();
      if (result.done !== true) {
        return deserializeMessage(
          result.value,
          method.output,
          serializationOptions,
        );
      }
    } catch (e) {
      const error = ConnectError.from(e);
      close(closeCodeConnectClientError, error.rawMessage);
      throw error;
    }
    if (req.signal.aborted) {
      throw ConnectError.from(getAbortSignalReason(req.signal), Code.Canceled);
    }
    throw sendError ?? errorFromCloseCode(await closed);
  }

  const message = await read();
  if (message.type !== "metadata") {
    const error = protocolError("first message is not metadata");
    close(closeCodeConnectClientError, error.rawMessage);
    throw error;
  }
  const header = message.value;

  async function* readBodies(): AsyncIterable<MessageShape<O>> {
    let message = await read();
    let count = 0;
    while (message.type === "body") {
      // A second B on a client-streaming RPC fails the call at once: see the
      // Connect protocol, "Message Ordering and Cardinality".
      if (method.methodKind === "client_streaming" && ++count > 1) {
        const error = protocolError(
          "received extra messages for client streaming method",
          undefined,
          Code.Unimplemented,
        );
        close(closeCodeConnectClientError, error.rawMessage);
        throw error;
      }
      yield message.value;
      message = await read();
    }

    // deserializeMessage() also parses the messages of a client: an end
    // without a value is a C message, which a server must not send.
    if (message.type !== "end" || message.value === undefined) {
      const error = protocolError(
        `unexpected ${message.type === "metadata" ? "M" : "C"} message`,
      );
      close(closeCodeConnectClientError, error.rawMessage);
      throw error;
    }

    close(closeCodeNormalClosure);
    const { error, metadata } = message.value;
    if (error !== undefined) {
      header.forEach((value, key) => {
        error.metadata.append(key, value);
      });
      throw error;
    }

    metadata.forEach((value, key) => {
      trailer.append(key, value);
    });
  }

  return { ...req, header, trailer, message: readBodies() };
}

/**
 * Creates the error for a connection that closed before the end message.
 * This is always an error, also for close code 1000: see the Connect
 * protocol, "Connection Closure".
 */
function errorFromCloseCode(closeCode: number): ConnectError {
  let code: Code;
  switch (closeCode) {
    case closeCodeMessageTooBig:
      code = Code.ResourceExhausted;
      break;
    case closeCodeInvalidFramePayloadData:
      code = Code.Internal;
      break;
    default:
      code = Code.Unavailable;
  }
  return new ConnectError(
    `connection closed with code ${closeCode} before the end of the stream`,
    code,
  );
}
