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
import * as http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { ConnectRouter } from "@connectrpc/connect";
import express from "express";
import { expressConnectMiddleware } from "./express-connect-middleware.js";
import { ElizaService } from "./testdata/gen/connectrpc/eliza/v1/eliza_pb.js";

describe("expressConnectMiddleware()", () => {
  function routes(router: ConnectRouter) {
    router.rpc(ElizaService.method.say, async () => ({}));
  }

  it("should respond with HTTP 400 to an invalid Host header", async (t) => {
    const app = express();
    app.use(expressConnectMiddleware({ routes }));
    const server = http.createServer(app).listen(0);
    t.after(() => server.close());
    await once(server, "listening");
    const request = http.request({
      port: (server.address() as AddressInfo).port,
      path: `/${ElizaService.typeName}/${ElizaService.method.say.name}`,
      method: "POST",
      agent: false,
      headers: { host: "a b" },
    });
    request.end();
    const [response] = (await once(request, "response")) as [
      http.IncomingMessage,
    ];
    response.resume();
    assert.strictEqual(response.statusCode, 400);
  });
});
