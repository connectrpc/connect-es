# @connectrpc/connect-web

Connect is a family of libraries for building and consuming APIs on different languages and platforms.
[@connectrpc/connect](https://www.npmjs.com/package/@connectrpc/connect) brings type-safe APIs with Protobuf to
TypeScript.

`@connectrpc/connect-web` provides the following adapters for web browsers, and any other platform that has
the fetch API on board. `createTransport()` and `createWebSocketTransport()` also need the WebSocket API.

### createTransport()

Lets your clients running in the web browser talk to a server with the Connect protocol, for all RPC types.
Each RPC runs either over HTTP, as with `createConnectTransport()`, or over WebSocket, as with
`createWebSocketTransport()`:

```diff
import { createClient } from "@connectrpc/connect";
+ import { createTransport } from "@connectrpc/connect-web";
import { ElizaService } from "./gen/eliza_pb";

+ // A transport for clients using the Connect protocol with fetch() and WebSocket
+ const transport = createTransport({
+   baseUrl: "https://demo.connectrpc.com",
+ });

const client = createClient(ElizaService, transport);
const { sentence } = await client.say({ sentence: "I feel happy." });
console.log(sentence) // you said: I feel happy.
```

By default, client- and bidi-streaming RPCs run over WebSocket, and unary and server-streaming RPCs over HTTP.
The option `useWebsocket` changes this per RPC:

```ts
const transport = createTransport({
  baseUrl: "https://demo.connectrpc.com",
  // The default, plus one server-streaming RPC over WebSocket
  useWebsocket: (method, defaultValue) =>
    defaultValue || method === ElizaService.method.introduce,
});
```

The server must support Connect over WebSocket. To send a request header over WebSocket, add the name to the
server's allow list first. A page from another origin also needs that origin on the server's list of allowed
WebSocket origins, because CORS does not apply to WebSocket.

### createConnectTransport()

Lets your clients running in the web browser talk to a server with the Connect protocol:

```diff
import { createClient } from "@connectrpc/connect";
+ import { createConnectTransport } from "@connectrpc/connect-web";
import { ElizaService } from "./gen/eliza_pb";

+ // A transport for clients using the Connect protocol with fetch()
+ const transport = createConnectTransport({
+   baseUrl: "https://demo.connectrpc.com",
+ });

const client = createClient(ElizaService, transport);
const { sentence } = await client.say({ sentence: "I feel happy." });
console.log(sentence) // you said: I feel happy.
```

### createWebSocketTransport()

Lets your clients running in the web browser talk to a server with the Connect protocol over WebSocket, for
all RPC types. It opens one connection per call.

To send a request header over WebSocket, add the name to the server's allow list first.
A page from another origin also needs that origin on the server's list of allowed WebSocket origins, because
CORS does not apply to WebSocket.

### createGrpcWebTransport()

Lets your clients running in the web browser talk to a server with the gRPC-Web protocol:

```diff
import { createClient } from "@connectrpc/connect";
+ import { createGrpcWebTransport } from "@connectrpc/connect-web";
import { ElizaService } from "./gen/eliza_pb";

+ // A transport for clients using the gRPC-Web protocol with fetch()
+ const transport = createGrpcWebTransport({
+   baseUrl: "https://demo.connectrpc.com",
+ });

const client = createClient(ElizaService, transport);
const { sentence } = await client.say({ sentence: "I feel happy." });
console.log(sentence) // you said: I feel happy.
```

## Getting started

To get started with Connect, head over to the [docs](https://connectrpc.com/docs/web/getting-started)
for a tutorial, or take a look at [our example](https://github.com/connectrpc/connect-es/tree/main/packages/example).

Connect plays nice with Vue, Svelte, Remix, Next.js, Angular and many others. Take a look at
[our examples](https://github.com/connectrpc/examples-es) for various frameworks.
