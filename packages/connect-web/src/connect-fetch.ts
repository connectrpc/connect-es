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
  JsonValue,
  MessageInitShape,
  MessageShape,
  DescMethodUnary,
  DescMethodServerStreaming,
} from "@bufbuild/protobuf";
import { fromJson } from "@bufbuild/protobuf";
import type {
  StreamRequest,
  StreamResponse,
  UnaryRequest,
  UnaryResponse,
  ContextValues,
} from "@connectrpc/connect";
import {
  Code,
  ConnectError,
  appendHeaders,
  createContextValues,
} from "@connectrpc/connect";
import {
  createClientMethodSerializers,
  createEnvelopeReadableStream,
  createMethodUrl,
  getJsonOptions,
  encodeEnvelope,
  runStreamingCall,
  runUnaryCall,
  compressedFlag,
} from "@connectrpc/connect/protocol";
import {
  endStreamFlag,
  endStreamFromJson,
  errorFromJson,
  requestHeader,
  trailerDemux,
  transformConnectPostToGetRequest,
  validateResponse,
} from "@connectrpc/connect/protocol-connect";
import { MethodOptions_IdempotencyLevel } from "@bufbuild/protobuf/wkt";
import type { ConnectTransportOptions } from "./connect-transport.js";

const fetchOptions: RequestInit = {
  redirect: "error",
};

/**
 * Runs a unary call with the fetch API.
 */
export async function fetchUnary<I extends DescMessage, O extends DescMessage>(
  options: ConnectTransportOptions,
  method: DescMethodUnary<I, O>,
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  header: HeadersInit | undefined,
  message: MessageInitShape<I>,
  contextValues?: ContextValues,
): Promise<UnaryResponse<I, O>> {
  const useBinaryFormat = options.useBinaryFormat ?? false;
  const { serialize, parse } = createClientMethodSerializers(
    method,
    useBinaryFormat,
    options.jsonOptions,
    options.binaryOptions,
  );
  return await runUnaryCall<I, O>({
    interceptors: options.interceptors,
    signal,
    timeoutMs,
    req: {
      stream: false,
      service: method.parent,
      method,
      requestMethod: "POST",
      url: createMethodUrl(options.baseUrl, method),
      header: requestHeader(
        method.methodKind,
        useBinaryFormat,
        timeoutMs,
        header,
        false,
      ),
      contextValues: contextValues ?? createContextValues(),
      message,
    },
    next: async (req: UnaryRequest<I, O>): Promise<UnaryResponse<I, O>> => {
      const useGet =
        options.useHttpGet === true &&
        method.idempotency === MethodOptions_IdempotencyLevel.NO_SIDE_EFFECTS;
      let body: BodyInit | null = null;
      if (useGet) {
        req = transformConnectPostToGetRequest(
          req,
          serialize(req.message),
          useBinaryFormat,
        );
      } else {
        body = serialize(req.message);
      }
      const fetch = options.fetch ?? globalThis.fetch;
      const response = await fetch(req.url, {
        ...fetchOptions,
        method: req.requestMethod,
        headers: req.header,
        signal: req.signal,
        body,
      });
      const { isUnaryError, unaryError } = validateResponse(
        method.methodKind,
        useBinaryFormat,
        response.status,
        response.headers,
      );
      if (isUnaryError) {
        let json: JsonValue;
        try {
          json = (await response.json()) as JsonValue;
        } catch (e) {
          // A body that is not JSON, for example from a proxy, leaves us
          // with the error for the HTTP status. We check the name because
          // a custom fetch may throw a SyntaxError from another realm.
          throw (e as Error | undefined)?.name === "SyntaxError"
            ? unaryError
            : e;
        }
        throw errorFromJson(
          json,
          appendHeaders(...trailerDemux(response.headers)),
          unaryError,
        );
      }
      const [demuxedHeader, demuxedTrailer] = trailerDemux(response.headers);

      return {
        stream: false,
        service: method.parent,
        method,
        header: demuxedHeader,
        message: useBinaryFormat
          ? parse(new Uint8Array(await response.arrayBuffer()))
          : fromJson(
              method.output,
              (await response.json()) as JsonValue,
              getJsonOptions(options.jsonOptions),
            ),
        trailer: demuxedTrailer,
      };
    },
  });
}

/**
 * Runs a server-streaming call with the fetch API.
 */
export async function fetchStream<I extends DescMessage, O extends DescMessage>(
  options: ConnectTransportOptions,
  method: DescMethodServerStreaming<I, O>,
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  header: HeadersInit | undefined,
  input: AsyncIterable<MessageInitShape<I>>,
  contextValues?: ContextValues,
): Promise<StreamResponse<I, O>> {
  const useBinaryFormat = options.useBinaryFormat ?? false;
  return await runStreamingCall<I, O>({
    interceptors: options.interceptors,
    timeoutMs,
    signal,
    req: {
      stream: true,
      service: method.parent,
      method,
      requestMethod: "POST",
      url: createMethodUrl(options.baseUrl, method),
      header: requestHeader(
        method.methodKind,
        useBinaryFormat,
        timeoutMs,
        header,
        false,
      ),
      contextValues: contextValues ?? createContextValues(),
      message: input,
    },
    next: (req) => openFetchStream(options, method, req),
  });
}

/**
 * Makes the request of a server-streaming call, and returns once the
 * response header is read.
 */
async function openFetchStream<I extends DescMessage, O extends DescMessage>(
  options: ConnectTransportOptions,
  method: DescMethodServerStreaming<I, O>,
  req: StreamRequest<I, O>,
): Promise<StreamResponse<I, O>> {
  const useBinaryFormat = options.useBinaryFormat ?? false;
  const { serialize, parse } = createClientMethodSerializers(
    method,
    useBinaryFormat,
    options.jsonOptions,
    options.binaryOptions,
  );
  const fetch = options.fetch ?? globalThis.fetch;
  const response = await fetch(req.url, {
    ...fetchOptions,
    method: req.requestMethod,
    headers: req.header,
    signal: req.signal,
    body: await createStreamRequestBody(req.message, serialize),
  });
  validateResponse(
    method.methodKind,
    useBinaryFormat,
    response.status,
    response.headers,
  );
  if (response.body === null) {
    throw "missing response body";
  }
  const trailer = new Headers();
  return {
    ...req,
    header: response.headers,
    trailer,
    message: parseStreamResponseBody(
      response.body,
      response.headers,
      trailer,
      parse,
    ),
  };
}

/**
 * Creates the request body of a server-streaming call: the request message
 * in an envelope.
 */
async function createStreamRequestBody<I extends DescMessage>(
  input: AsyncIterable<MessageShape<I>>,
  serialize: (message: MessageShape<I>) => Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const r = await input[Symbol.asyncIterator]().next();
  if (r.done == true) {
    throw "missing request message";
  }
  return encodeEnvelope(0, serialize(r.value));
}

/**
 * Parses the response body of a server-streaming call. Yields the messages, and
 * handles the EndStreamResponse: its metadata is set on the trailer, and
 * its error is raised, with the response header added to its metadata.
 */
async function* parseStreamResponseBody<O extends DescMessage>(
  body: ReadableStream<Uint8Array>,
  header: Headers,
  trailer: Headers,
  parse: (data: Uint8Array) => MessageShape<O>,
): AsyncIterable<MessageShape<O>> {
  const reader = createEnvelopeReadableStream(body).getReader();
  let endStreamReceived = false;
  for (;;) {
    const result = await reader.read();
    if (result.done) {
      break;
    }
    const { flags, data } = result.value;
    if ((flags & compressedFlag) === compressedFlag) {
      throw new ConnectError(
        `protocol error: received unsupported compressed output`,
        Code.Internal,
      );
    }
    if ((flags & endStreamFlag) === endStreamFlag) {
      endStreamReceived = true;
      const endStream = endStreamFromJson(data);
      if (endStream.error) {
        const error = endStream.error;
        header.forEach((value, key) => {
          error.metadata.append(key, value);
        });
        throw error;
      }
      endStream.metadata.forEach((value, key) => trailer.set(key, value));
      continue;
    }
    yield parse(data);
  }
  if (!endStreamReceived) {
    throw "missing EndStreamResponse";
  }
}
