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

import { createRegistry } from "@bufbuild/protobuf";
import {
  Codec,
  HTTPVersion,
  Protocol,
  Compression as ConformanceCompression,
  UnaryRequestSchema,
  ServerStreamRequestSchema,
  ClientStreamRequestSchema,
  BidiStreamRequestSchema,
  IdempotentUnaryRequestSchema,
} from "@connectrpc/connect-conformance";
import type { ClientCompatRequest } from "@connectrpc/connect-conformance";
import { createTransport as createConnectTransport } from "@connectrpc/connect/protocol-connect";
import { createTransport as createGrpcWebTransport } from "@connectrpc/connect/protocol-grpc-web";
import { createFetchClient } from "@connectrpc/connect/protocol";
import type { Compression } from "@connectrpc/connect/protocol";
import type { RequestInitCfProperties } from "@cloudflare/workers-types";
import { compressionDeflate, compressionGzip } from "./compression.js";

/**
 * Cloudflare-specific fetch() init type.
 */
type CloudflareRequestInit = RequestInit & {
  cf?: RequestInitCfProperties;
};

/**
 * Debug only: the raw response of the last call, as hex chunks.
 */
export let lastResponseDump: Promise<string> | undefined;

/**
 * Debug only: records the status, headers, and raw body chunks of a response.
 */
function dumpResponse(fetched: Response): Response {
  if (fetched.body === null) {
    lastResponseDump = Promise.resolve(`status=${fetched.status} body=null`);
    return fetched;
  }
  const [forClient, forDump] = fetched.body.tee();
  const headers = [...fetched.headers].map(([k, v]) => `${k}: ${v}`).join("; ");
  lastResponseDump = (async () => {
    const chunks: string[] = [];
    const reader = forDump.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        chunks.push(
          Array.from(value as Uint8Array, (b) =>
            b.toString(16).padStart(2, "0"),
          ).join(""),
        );
      }
    } catch (e) {
      chunks.push(`READ-ERROR(${(e as Error).message})`);
    }
    return `status=${fetched.status} headers=[${headers}] chunks=[${chunks.join("|")}]`;
  })();
  return new Response(forClient, {
    headers: fetched.headers,
    status: fetched.status,
    statusText: fetched.statusText,
  });
}

function createWorkerHttpClient(cf?: RequestInitCfProperties) {
  return createFetchClient(async (input, init) => {
    const cfInit: CloudflareRequestInit | undefined =
      cf === undefined ? init : { ...init, cf };
    const res = dumpResponse(await fetch(input, cfInit));
    // Cloudflare decompresses the response, but retains the original content-encoding and
    // content-length headers.
    //
    // https://github.com/WinterTC55/fetch/issues/23
    if (res.headers.has("content-encoding")) {
      const headers = new Headers(res.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      return new Response(res.body, {
        headers,
        status: res.status,
        statusText: res.statusText,
      });
    }
    return res;
  });
}

/**
 * Configure a transport for a client running as a Cloudflare Worker under test.
 *
 * The conformance test runner Schemaribes the call we should make in the
 * message connectrpc.conformance.v1.ClientCompatRequest. We create a transport
 * for the call, with the corresponding protocol, HTTP version, compression, and
 * other details. If a configuration is not supported, we raise an error.
 */
export function createTransport(req: ClientCompatRequest) {
  let scheme = "https://";
  if (req.serverTlsCert.length > 0) {
    scheme = "https://";
  }
  const baseUrl = `${scheme}${req.host}`;
  switch (req.httpVersion) {
    case HTTPVersion.HTTP_VERSION_1:
    case HTTPVersion.HTTP_VERSION_2:
      break;
    case HTTPVersion.HTTP_VERSION_3:
      throw new Error("HTTP/3 is not supported");
    default:
      throw new Error("Unknown HTTP version");
  }
  let sendCompression: Compression | null = null;
  switch (req.compression) {
    case ConformanceCompression.GZIP:
      sendCompression = compressionGzip;
      break;
    case ConformanceCompression.DEFLATE:
      sendCompression = compressionDeflate;
      break;
    case ConformanceCompression.BR:
    case ConformanceCompression.SNAPPY:
    case ConformanceCompression.ZSTD:
      throw new Error("Unsupported compression");
    case ConformanceCompression.UNSPECIFIED:
    case ConformanceCompression.IDENTITY:
      break;
  }

  if (req.clientTlsCreds !== undefined) {
    throw new Error("Client TLS is not supported");
  }

  const sharedOptions = {
    baseUrl,
    httpClient: createWorkerHttpClient(),
    useBinaryFormat: req.codec === Codec.PROTO,
    interceptors: [],
    acceptCompression: sendCompression !== null ? [sendCompression] : [],
    sendCompression,
    readMaxBytes: 0xffffffff,
    writeMaxBytes: 0xffffffff,
    defaultTimeoutMs: req.timeoutMs,
    compressMinBytes: -1, // To account for empty messages
    jsonOptions: {
      registry: createRegistry(
        UnaryRequestSchema,
        ServerStreamRequestSchema,
        ClientStreamRequestSchema,
        BidiStreamRequestSchema,
        IdempotentUnaryRequestSchema,
      ),
    },
  } satisfies Parameters<typeof createConnectTransport>[0];
  switch (req.protocol) {
    case Protocol.CONNECT:
      return createConnectTransport({
        ...sharedOptions,
        useHttpGet: req.useGetHttpMethod,
      });
    case Protocol.GRPC:
      // Send gRPC-Web and let Cloudflare convert it to gRPC.
      return createGrpcWebTransport({
        ...sharedOptions,
        httpClient: createWorkerHttpClient({ grpcWeb: "convert" }),
      });
    case Protocol.GRPC_WEB:
      return createGrpcWebTransport(sharedOptions);
    default:
      throw new Error("Unknown protocol");
  }
}
