# Connect-Web Conformance Tests

This directory provides conformance test coverage for @connectrpc/connect-web. It implements the conformance service described [here](https://buf.build/connectrpc/conformance).

It uses the [conformance runner](https://github.com/connectrpc/conformance/releases) to run the tests.

## Running conformance tests

Tests can run in the following environments:

- Chrome
- Firefox
- Safari (only if running on macOS. Safari requires users to enable the "Allow Remote Automation" option in Safari's Develop menu)
- Node.js

Browsers are instrumented with [webdriverio](https://webdriver.io/).

For every environment, two client flavors are available:

- Promise (using `createClient`)
- Callback (using `createCallbackClient`)

The callback client has no client-streaming or bidi-streaming calls. It has configs of its own (`conformance-web-callback.yaml` and `conformance-web-node-callback.yaml`) without the stream types that run over WebSocket.

For every combination, a task is available:

`npx turbo run conformance:<chrome|firefox|safari|node>:<promise|callback>`

CI runs every combination. The `conformance` task only runs the Node.js ones.

## Using a local browser

To launch a browser window with access to the browser's network inspector, append the `--openBrowser` flag to the npm script:

```bash
npx turbo run conformance:chrome:promise -- --openBrowser
```
