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

import type { DescMethod } from "@bufbuild/protobuf";
import type { Transport } from "@connectrpc/connect";
import type { ConnectTransportOptions } from "./connect-transport.js";
import { createConnectTransport } from "./connect-transport.js";
import { createWebSocketTransport } from "./websocket-transport.js";

/**
 * Options used to configure the transport.
 *
 * See createTransport().
 */
export interface TransportOptions extends ConnectTransportOptions {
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
   * Applies only to RPCs that run over HTTP.
   */
  useHttpGet?: boolean;

  /**
   * Decides whether an RPC runs over WebSocket (true) or HTTP (false).
   *
   * By default, client- and bidi-streaming RPCs run over WebSocket, and
   * unary and server-streaming RPCs over HTTP. The default is passed as
   * defaultValue.
   *
   * For example, to also run a server-streaming RPC over WebSocket:
   *
   * ```ts
   * useWebsocket: (method, defaultValue) =>
   *   defaultValue || method === ElizaService.method.introduce,
   * ```
   */
  useWebsocket?: (method: DescMethod, defaultValue: boolean) => boolean;
}

/**
 * Create a Transport for the Connect protocol, which makes all RPC types
 * available to web browsers. Each RPC runs either over HTTP, as with
 * createConnectTransport(), or over WebSocket, as with
 * createWebSocketTransport(). See the option useWebsocket.
 *
 * The server must support Connect over WebSocket. To send a request header
 * over WebSocket, add the name to the server's allow list first.
 */
export function createTransport(options: TransportOptions): Transport {
  const httpTransport = createConnectTransport(options);
  const webSocketTransport = createWebSocketTransport(options);
  function selectTransport(method: DescMethod): Transport {
    const defaultValue =
      method.methodKind === "client_streaming" ||
      method.methodKind === "bidi_streaming";
    const useWebsocket =
      options.useWebsocket?.(method, defaultValue) ?? defaultValue;
    return useWebsocket ? webSocketTransport : httpTransport;
  }
  return {
    async unary(method, ...rest) {
      const transport = selectTransport(method);
      return await transport.unary(method, ...rest);
    },
    async stream(method, ...rest) {
      const transport = selectTransport(method);
      return await transport.stream(method, ...rest);
    },
  };
}
