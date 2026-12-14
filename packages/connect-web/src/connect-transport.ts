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
  BinaryReadOptions,
  BinaryWriteOptions,
  JsonReadOptions,
  JsonWriteOptions,
} from "@bufbuild/protobuf";
import type { Interceptor, Transport } from "@connectrpc/connect";
import { fetchStream, fetchUnary } from "./connect-fetch.js";
import { webSocketStream } from "./connect-websocket.js";

/**
 * Options used to configure the Connect transport.
 *
 * See createConnectTransport().
 */
export interface ConnectTransportOptions {
  /**
   * Base URI for all requests.
   *
   * Requests will be made to <baseUrl>/<package>.<service>/method
   *
   * Example: `baseUrl: "https://example.com/my-api"`
   *
   * This will make a `POST /my-api/my_package.MyService/Foo` to
   * `example.com` via HTTPS, or open a WebSocket connection to
   * `wss://example.com/my-api/my_package.MyService/Foo`.
   *
   * The scheme must be http or https. RPCs over WebSocket use ws and wss
   * instead.
   *
   * If your API is served from the same domain as your site, use
   * `baseUrl: window.location.origin` or simply "/".
   */
  baseUrl: string;

  /**
   * Uses the Protobuf binary format instead of JSON.
   * Disabled by default.
   */
  useBinaryFormat?: boolean;

  /**
   * Interceptors that should be applied to all calls running through
   * this transport. See the Interceptor type for details.
   */
  interceptors?: Interceptor[];

  /**
   * Options for the JSON format.
   * By default, unknown fields are ignored.
   */
  jsonOptions?: Partial<JsonReadOptions & JsonWriteOptions>;

  /**
   * Options for the binary wire format.
   */
  binaryOptions?: Partial<BinaryReadOptions & BinaryWriteOptions>;

  /**
   * Optional override of the fetch implementation used by the transport.
   *
   * This option can be used to set fetch options such as "credentials".
   *
   * Applies only to RPCs that run over HTTP.
   */
  fetch?: typeof globalThis.fetch;

  /**
   * Controls whether or not Connect GET requests should be used when
   * available, on side-effect free methods. Defaults to false.
   *
   * Applies only to unary RPCs.
   */
  useHttpGet?: boolean;

  /**
   * The timeout in milliseconds to apply to all requests.
   *
   * This can be overridden on a per-request basis by passing a timeoutMs.
   */
  defaultTimeoutMs?: number;
}

/**
 * Create a Transport for the Connect protocol, which makes all RPC types
 * available to web browsers. Unary and server-streaming RPCs run over HTTP
 * with the fetch API. Client- and bidi-streaming RPCs run over WebSocket,
 * with one connection per call.
 *
 * Client- and bidi-streaming RPCs need a server with WebSocket support. To
 * send a request header with them, add its name to the server's allow list
 * first. If your site is served from another origin than your API, add the
 * origin of your site to the server's allowed origins: CORS does not cover
 * WebSocket.
 */
export function createConnectTransport(
  options: ConnectTransportOptions,
): Transport {
  return {
    async unary(method, signal, timeoutMs, header, message, contextValues) {
      return await fetchUnary(
        options,
        method,
        signal,
        resolveTimeoutMs(options, timeoutMs),
        header,
        message,
        contextValues,
      );
    },

    async stream(method, signal, timeoutMs, header, input, contextValues) {
      if (method.methodKind === "server_streaming") {
        return await fetchStream(
          options,
          method,
          signal,
          resolveTimeoutMs(options, timeoutMs),
          header,
          input,
          contextValues,
        );
      }
      return await webSocketStream(
        options,
        method,
        signal,
        resolveTimeoutMs(options, timeoutMs),
        header,
        input,
        contextValues,
      );
    },
  };
}

/**
 * Returns the timeout for a call: the timeout of the call if it is given,
 * or the default of the transport. A call timeout of zero or less disables
 * the timeout.
 */
function resolveTimeoutMs(
  options: ConnectTransportOptions,
  timeoutMs: number | undefined,
): number | undefined {
  if (timeoutMs === undefined) {
    return options.defaultTimeoutMs;
  }
  return timeoutMs <= 0 ? undefined : timeoutMs;
}
