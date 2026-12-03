# @connectrpc/connect-web

Connect is a family of libraries for building and consuming APIs on different languages and platforms.
[@connectrpc/connect](https://www.npmjs.com/package/@connectrpc/connect) brings type-safe APIs with Protobuf to
TypeScript.

`@connectrpc/connect-web` provides the following adapters for web browsers, and any other platform that has
the fetch API on board. Client- and bidi-streaming RPCs with `createConnectTransport()` also need the WebSocket API.

### createConnectTransport()

Lets your clients running in the web browser talk to a server with the Connect protocol:

```diff
import { createClient } from "@connectrpc/connect";
+ import { createConnectTransport } from "@connectrpc/connect-web";
import { ElizaService } from "./gen/eliza_pb";

+ // A transport for clients using the Connect protocol with fetch() and WebSocket
+ const transport = createConnectTransport({
+   baseUrl: "https://demo.connectrpc.com",
+ });

const client = createClient(ElizaService, transport);
const { sentence } = await client.say({ sentence: "I feel happy." });
console.log(sentence) // you said: I feel happy.
```

Unary and server-streaming RPCs run over HTTP. Client- and bidi-streaming RPCs run over WebSocket, with one
connection per call.

Client- and bidi-streaming RPCs need a server with WebSocket support. To send a request header with them, add
its name to the server's allow list first. If your site is served from another origin than your API, add the
origin of your site to the server's allowed origins: CORS does not cover WebSocket.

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
