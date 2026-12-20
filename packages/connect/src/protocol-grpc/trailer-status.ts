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

import { StatusSchema } from "./gen/status_pb.js";
import { ConnectError } from "../connect-error.js";
import { decodeBinaryHeader, encodeBinaryHeader } from "../http-headers.js";
import { mergeNonProtocolHeaders } from "../protocol/protocol-headers.js";
import { Code } from "../code.js";
import { anyPack } from "@bufbuild/protobuf/wkt";
import {
  headerGrpcMessage,
  headerGrpcStatus,
  headerStatusDetailsBin,
} from "./headers.js";
import { create } from "@bufbuild/protobuf";

/**
 * The value of the Grpc-Status header or trailer in case of success.
 * Used by the gRPC and gRPC-web protocols.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export const grpcStatusOk = "0";

/**
 * Sets the fields "grpc-status" and "grpc-message" in the given
 * Headers object.
 * If an error is given and contains error details, the function
 * will also set the field "grpc-status-details-bin" with an encoded
 * google.rpc.Status message including the error details.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function setTrailerStatus(
  target: Headers,
  error: ConnectError | undefined,
): Headers {
  if (error) {
    // Copy any metadata specified in the error into the target Headers.
    // For errors parsed from the wire, we only relay the structured payload
    // and ignore the metadata.
    if (!error.isWireError) {
      mergeNonProtocolHeaders(target, error.metadata);
    }

    target.set(headerGrpcStatus, error.code.toString(10));
    target.set(headerGrpcMessage, encodeURIComponent(error.rawMessage));
    if (error.details.length > 0) {
      const status = create(StatusSchema, {
        code: error.code,
        message: error.rawMessage,
        details: error.details.map((detail) =>
          "desc" in detail
            ? anyPack(detail.desc, create(detail.desc, detail.value))
            : {
                typeUrl: `type.googleapis.com/${detail.type}`,
                value: detail.value,
              },
        ),
      });
      target.set(
        headerStatusDetailsBin,
        encodeBinaryHeader(status, StatusSchema),
      );
    }
  } else {
    target.set(headerGrpcStatus, grpcStatusOk.toString());
  }
  return target;
}

/**
 * Decodes a percent-encoded grpc-message, or returns it as-is if invalid.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function decodeGrpcMessage(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Find an error status in the given Headers object, which can be either
 * a trailer, or a header (as allowed for so-called trailers-only responses).
 * The field "grpc-status-details-bin" is inspected, and if not present, or if
 * its code is 0, the fields "grpc-status" and "grpc-message" are used.
 * Returns an error only if the gRPC status code is > 0.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function findTrailerError(
  headerOrTrailer: Headers,
): ConnectError | undefined {
  // TODO
  // let code: Code;
  // let message: string = "";

  // Prefer the protobuf-encoded data to the grpc-status header.
  const statusBytes = headerOrTrailer.get(headerStatusDetailsBin);
  const status =
    statusBytes != null
      ? decodeBinaryHeader(statusBytes, StatusSchema)
      : undefined;
  // The code 0 does not describe an error, so it must not hide grpc-status.
  if (status !== undefined && status.code != 0) {
    const error = new ConnectError(
      status.message,
      status.code,
      headerOrTrailer,
    );
    error.details = status.details.map((any) => ({
      type: any.typeUrl.substring(any.typeUrl.lastIndexOf("/") + 1),
      value: any.value,
    }));
    error.isWireError = true;
    return error;
  }
  const grpcStatus = headerOrTrailer.get(headerGrpcStatus);
  if (grpcStatus != null) {
    if (grpcStatus === grpcStatusOk) {
      return undefined;
    }
    const code = parseInt(grpcStatus, 10);
    let error: ConnectError;
    if (code in Code) {
      error = new ConnectError(
        decodeGrpcMessage(headerOrTrailer.get(headerGrpcMessage) ?? ""),
        code,
        headerOrTrailer,
      );
    } else {
      error = new ConnectError(
        `invalid grpc-status: ${grpcStatus}`,
        Code.Internal,
        headerOrTrailer,
      );
    }
    error.isWireError = true;
    return error;
  }
  return undefined;
}
