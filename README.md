# dialback

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fdialback.svg)](https://www.npmjs.com/package/@johnhenry/dialback)
[![CI](https://github.com/johnhenry/dialback/actions/workflows/ci.yml/badge.svg)](https://github.com/johnhenry/dialback/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Fdialback.svg)](https://www.npmjs.com/package/@johnhenry/dialback)

Full documentation: [opensource.johnhenry.me/dialback](https://opensource.johnhenry.me/dialback/)

<img alt="dialback logo" width="512" height="512" src="./logo.jpeg" style="width:512px;height:512px"/>

Library for creating a reverse proxy over websockets: an `Agent` dials out
(through a NAT/firewall it's behind), and the `Server` dials back through
that same connection to reach it -- the name is the mechanism, not just a
label.

> **Provenance:** previously developed as `leproxy` (itself a rename of the
> original `proxy-socks`), but never actually published to npm under either
> name. Renamed and adopted into the `@johnhenry` scope, starting fresh at
> `0.0.0`.

Request/Response <-HTTP-> [Server] <-WS-> [Agent]

## Contents

- [Quick Start](#quick-start)
  - [Installation](#installation)
  - [Usage with Node.js](#usage-with-nodejs)
  - [Usage with Deno](#usage-with-deno)
- [API Documentation](#api-documentation)
  - [Server](#server)
  - [Agent](#agent)
  - [Utility Functions](#utility-functions)
- [Security model](#security-model)
- [Optional: the `dialback/browsermesh` transport](#optional-the-dialbackbrowsermesh-transport)
- [Family](#family)
- [Contributing](#contributing)
- [License](#license)

## Quick Start

### Installation

```bash
npm install @johnhenry/dialback
```

### Usage with Node.js

1. Create Server (Node.js)

```javascript
import { Server } from "@johnhenry/dialback";
import http from 'http';
import { Readable } from 'stream';
import { WebSocketServer } from 'ws';

// `secret` is required (see "A note on authentication" below); agents must
// present the same value.
const server = new Server(
  () => new Response("no responder", { status: 500 }),
  { secret: process.env.DIALBACK_SECRET }
);

// Server#fetch() requires a real Request instance (or a URL string) --
// Node's IncomingMessage isn't one, so convert it first.
function toWebRequest(req) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const init = { method: req.method, headers: req.headers };
  if (req.method !== "GET" && req.method !== "HEAD") {
    init.body = req;
    init.duplex = "half";
  }
  return new Request(url, init);
}

const httpServer = http.createServer(async (req, res) => {
  const response = await server.fetch(toWebRequest(req));
  // A list of [name, value] pairs keeps repeated headers (Set-Cookie) apart.
  res.writeHead(response.status, response.statusText, [...response.headers]);
  if (response.body) {
    Readable.fromWeb(response.body).pipe(res);
  } else {
    res.end();
  }
});

const wss = new WebSocketServer({ server: httpServer });

wss.on('connection', (ws) => {
  server.addConnection(ws);
  ws.on('close', () => {
    server.removeConnection(ws);
  });
});

httpServer.listen(8082, () => {
  console.log('Server running on http://localhost:8082');
});

// Shutting down: `close()` is safe in this bring-your-own-listener mode. It
// closes and unregisters every agent connection and rejects requests still
// in flight; it only touches an HTTP/WebSocket listener if `server.listen()`
// created one. Close your own listener yourself.
// await server.close();
// wss.close(); httpServer.close();
```

If you do not need your own HTTP server, `await server.listen(8082)` does all
of the above (and cancels a tunnelled request when its client disconnects).

2. Create Agent

```javascript
import { Agent } from "@johnhenry/dialback";

const address = `ws://localhost:8082`;
const { serve } = new Agent(address, {
  reconnect: 1000,
  log: 2,
  secret: process.env.DIALBACK_SECRET,
});

serve(async (request, { id }) => {
  return new Response(`Hello there!`, {
    status: 200,
    statusText: "OK",
    headers: {
      "content-type": "application/text",
      etag: id,
    },
  });
});
```

### Usage with Deno

1. Create Server (Deno)

```javascript
import { Server } from "npm:@johnhenry/dialback";
const server = new Server(
  () => new Response("no responder", { status: 500 }),
  { secret: Deno.env.get("DIALBACK_SECRET") }
);
Deno.serve({ port: 8082 }, (req) => {
  if (req.headers.get("upgrade") !== "websocket") {
    return server.fetch(req);
  }
  const { socket: connection, response } = Deno.upgradeWebSocket(req);
  server.addConnection(connection);
  connection.addEventListener("close", () => {
    server.removeConnection(connection);
  });
  return response;
});
```

2. Create Agent (Same as Node.js version)

### Usage in a browser bundle

The root entry (`Server` and `Agent`) and `dialback/browsermesh` contain no Node built-in imports that a browser bundler (Vite, esbuild, Rollup) cannot resolve. Two things are routed through the package's `imports` map: the Node-only HTTP/WebSocket listener behind `Server#listen()` (`#node-listener`), and the `EventEmitter` base class (`#events`, the real `node:events` under Node and Deno, a tiny built-in emitter elsewhere). The `node` condition gets the real implementations, so Node and Deno behave exactly as before; everything else gets import-free stand-ins, so a bundle pulls in neither `node:stream/promises`, `node:events`, `http` nor `@johnhenry/webwire`. In a page, drive the server with `server.fetch(request)` and `server.addConnection(connection)`; `server.listen()` rejects with an error there. The default `Agent` transport is routed the same way (`#websocket`): the `ws` package under the `node` condition, the platform `WebSocket` elsewhere, so `new Agent("wss://...")` works in a page without a `transport`.

#### Firefox without request-body streams

Older Firefox (seen up to 159; the Firefox 162 build tested has both) has no `Request#body` and cannot build a `Request` from a stream. There, request bodies are not streamed: `server.fetch(request)` reads the whole body before it sends the request to the agent, and an `Agent` collects the whole body before it calls the handler. The body is held in memory, so avoid large uploads there, and a handler cannot answer before the upload is complete. Response bodies are streamed as everywhere else. `Server` and `Agent` detect this on their own; there is nothing to set.

## API Documentation

### Server

The `Server` class is responsible for handling incoming HTTP requests and managing WebSocket connections to agents.

#### Constructor

```javascript
new Server(defaultHandler, options)
```

- `defaultHandler`: A function that returns a `Response` object when no agent is available to handle the request.
- `options`: An object with the following properties:
  - `strategy` (optional): A string specifying the agent selection strategy. Default is "first". One of `"first"`, `"last"`, `"random"`, `"round-robin"`, `"last-used"` (the agent that most recently completed a request/response cycle), or `"most-recent"` (the agent that most recently connected).
  - `secret`: A string used for authentication between the server and agents. **Required** unless `allowUnauthenticatedAgents` is set — the constructor throws otherwise, since without a secret the server has nothing to validate an agent handshake against and would accept any agent unverified.
  - `allowUnauthenticatedAgents` (optional): Set to `true` to explicitly opt out of the `secret` requirement and accept any agent handshake with no verification. Default is `false`.
  - `log` (optional): An integer log level (0-4, matching `LOG_LEVELS`/`Agent`'s `log` option). Default is `0` (no logging).
  - `handshakeTimeout` (optional): With a `secret`, how many milliseconds a registered connection may take to complete the agent handshake before the server closes it. Default is `10000`; `0` disables the timeout.

#### Methods

- `addConnection(connection)`: Registers a WebSocket-like connection (anything implementing `send`/`addEventListener`/`close`) as a candidate agent connection and starts consuming its messages. Returns a `Promise` that resolves to the connection.
- `removeConnection(connection)`: Unregisters a connection. Any request still in flight against it is rejected instead of hanging forever.
- `removeConnectionById(id)`: Removes the connection registered under the given agent id (the `agent` field from that connection's handshake).
- `removeConnectionByIndex(index)`: Removes the connection at the given position in connection order.
- `getConnectionById(id)`: Returns the connection registered under the given agent id, or `undefined`.
- `getConnectionByIndex(index)`: Returns the connection at the given position, or `undefined`.
- `listen(port)`: Starts a built-in Node.js HTTP + WebSocket listener. Node only; in a browser bundle it rejects with an error telling you to use `fetch()` + `addConnection()` instead.
- `close()`: Closes and unregisters every registered agent connection (rejecting requests still in flight) and, if `listen()` was used, stops the listener. Safe to call when you only ever used `addConnection()` (there is no listener to stop), and safe to call more than once.
- `fetch(request)`: Handles an incoming HTTP request and returns a `Promise` that resolves to a `Response` object. If `request.signal` aborts, the promise rejects with the signal's reason (or the response body errors, if it is already streaming) and the agent is told to stop. There is no built-in timeout: pass a signal such as `AbortSignal.timeout(ms)` if a request must not wait forever on an agent that never answers.
- `setStrategy(newStrategy)`: Sets the agent selection strategy; throws on an unrecognized value.

#### Properties

- `strategy`: Gets or sets the current agent selection strategy (setting it validates the same way as `setStrategy`).
- `fetch`: A bound version of the `fetch` method that can be used directly with HTTP server libraries.

#### Upgrading from 0.1.x

Upgrade the server before its agents: an older server ignores the message a 0.2 agent sends when a response body fails part way, and its client keeps waiting. The [CHANGELOG](./CHANGELOG.md) lists the breaking changes.

### A note on authentication

The `secret` option is a single shared secret compared (in constant time) against whatever every agent sends in its handshake. A connection is registered by `addConnection()` (or by `listen()`), but it is only routed requests, and its response messages are only accepted, after its handshake has presented the secret; a wrong secret closes it at once, and one that sends no handshake is closed after `handshakeTimeout`. With `allowUnauthenticatedAgents` and no `secret` there is nothing to check, so every registered connection is routed requests straight away. Beyond that there's no per-agent identity, rotation, or session/token model. That's an intentional simplification for now, not an oversight; if you need per-agent credentials or anything more sophisticated, put this behind your own auth layer (e.g. a reverse proxy or VPN in front of the WebSocket port) rather than expecting `dialback` to provide it.

`secret` is required precisely because omitting it isn't a safe default — a `Server` with no secret configured would accept a handshake from *any* agent with no verification at all. If that's genuinely what you want (e.g. local development, or a deployment secured entirely at the network layer), pass `allowUnauthenticatedAgents: true` explicitly so it's visible in the code that authentication was deliberately skipped, not merely forgotten.

### Agent

The `Agent` class is responsible for connecting to a Server and handling proxied requests.

#### Constructor

```javascript
new Agent(address, options)
```

- `address`: A string representing the WebSocket address of the server to connect to (or whatever address shape a custom `transport` expects — see below).
- `options`: An object with the following properties:
  - `reconnect` (optional): The number of milliseconds to wait before attempting to reconnect if the connection is lost.
  - `log` (optional): An integer representing the log level (0-4).
  - `abort` (optional): Accepted, but not called by the current implementation. A cancelled request aborts `request.signal` in the handler instead (see `serve` below).
  - `secret` (optional): A string used for authentication between the server and agents.
  - `onRequest` (optional): `(request) => Request`. Runs before the handler; may return a replacement `Request`.
  - `onResponse` (optional): `(request, response) => Response`. Runs after the handler; may return a replacement `Response`.
  - `transport` (optional): `(address) => Promise<Connection>`. When provided, used instead of `new WebSocket(address)` to establish the connection — see [Optional: the `dialback/browsermesh` transport](#optional-the-dialbackbrowsermesh-transport) below.

#### Methods

- `serve(handler)`: Sets the request handler function for the agent. The handler receives a `Request` and a context object (`{ id, proxy: { agentId, requestId }, state }`) and returns a `Response` or a `Promise` of one. `request.signal` aborts if the server cancels the request. If the handler throws or rejects, the client gets a `500 Internal Server Error` (the error's message is not sent to it) and the error is emitted as an `error` event.
- `close()`: Closes the connection and stops reconnecting, then emits `close`. It also settles when the agent never managed to connect.

#### Properties

- `serve`: A bound version of the `serve` method that can be used to set the request handler.
- `connection`: A `Promise` for the underlying connection. It resolves once the socket is open and the handshake message has been sent; the server does not acknowledge the handshake, so this does not tell you the secret was accepted. With `reconnect` set, a failed first attempt is retried and the promise resolves when one succeeds. Without it, the promise rejects when the first attempt fails. It also rejects if `close()` is called while still connecting.

#### Events

`Agent` is an event emitter (`node:events` under Node and Deno).

- `error`: a connection error (for example a refused connection or a failing `transport`), a handler error, a request or response body that failed part way, or an `onRequest` that threw. If nothing listens for `error`, these are not thrown: a refused connection or a failing handler does not end the process.
- `close`: emitted by `close()`.

### Utility Functions

#### upgradeWebSocket(req)

Exported from `@johnhenry/dialback/agent` only (not from the package root). It returns `new Response(null, { websocket: true })`, which is a plain empty `200` response; it does not upgrade a connection. In Deno use `Deno.upgradeWebSocket(req)` as in the example above.

## Security model

`Server` gates every connecting agent behind a single shared secret before
it's ever handed to application code. That's the whole boundary the core
transport draws -- everything past the handshake (which requests go to
which agent, what those requests contain) is unauthenticated at this layer.

**What dialback guarantees:**

- **Every agent handshake is checked against `secret`.** The comparison
  is constant-time (a plain JS loop over every byte, so it also works in a
  browser bundle), not `!==`, so a wrong guess can't be timed to leak how
  many leading bytes matched.
- **A connection that has not passed that check gets nothing.** When a
  `secret` is set, requests are only routed to connections whose handshake
  presented it, every other message from a connection is ignored until
  then, and a response is only accepted from the connection its request was
  sent to. A connection that never completes the handshake is closed after
  `handshakeTimeout` (10 seconds by default).
- **Authentication cannot be silently skipped.** `new Server(handler,
  options)` throws unless either `secret` is set or
  `allowUnauthenticatedAgents: true` is passed explicitly -- there is no
  code path that ends up accepting unverified agents by omission. See
  ["A note on authentication"](#a-note-on-authentication) above.
- **A request in flight against a removed connection is rejected, not left
  hanging.** `removeConnection()`/`removeConnectionById()` reject any
  pending request against that agent instead of leaving the caller to time
  out.

**What is still yours:**

- **The `secret` model has no per-agent identity, rotation, or session
  model.** Every agent presents the same string; there's no way to tell
  agents apart at the auth layer, and revoking one agent means rotating the
  secret for all of them. If you need per-agent credentials, put dialback
  behind your own auth layer (a reverse proxy or VPN in front of the
  WebSocket port), or use the [`dialback/browsermesh`
  transport](#optional-the-dialbackbrowsermesh-transport) below, which
  replaces the shared secret with real per-agent Ed25519 identity. Tracked
  as a possible core replacement in dialback #2.
- **Transport confidentiality is your deployment's responsibility.**
  dialback does not manage TLS itself -- run the WebSocket server behind
  `wss://` (or an equivalent terminating proxy) if the secret or proxied
  request/response bodies must not be visible on the wire.
- **`fetch(request)` forwards whatever the selected agent returns.**
  `Server` does not inspect, sanitize, or rate-limit request/response
  bodies -- that's the `defaultHandler`'s and the agent's own handler's
  job.

## Optional: the `dialback/browsermesh` transport

`dialback`'s built-in transport is a WebSocket plus a single shared `secret` string, compared against whatever every connecting agent sends. `dialback/browsermesh` is an **optional, additive** module — never imported by `dialback`'s own `index.mjs`/`server.mjs`/`agent.mjs`, so requiring plain `dialback` never touches it — that swaps that in for real, per-agent Ed25519 identity, built on [`@johnhenry/browsermesh-netway`](https://www.npmjs.com/package/@johnhenry/browsermesh-netway) (virtual networking: `StreamSocket`/`VirtualNetwork`/`Listener`) and [`@johnhenry/browsermesh-primitives`](https://www.npmjs.com/package/@johnhenry/browsermesh-primitives) (`PodIdentity`, an Ed25519 keypair whose `podId` is a base64url hash of its public key).

Why: a shared secret authenticates *that you're some agent this server trusts*, not *which* agent — every agent presents the same string, there's no revocation short of rotating the secret for everyone, and no way to tell agents apart at the auth layer. `dialback/browsermesh` gives each agent its own keypair; the server verifies a signed challenge before the connection is ever handed to `Server#addConnection()`, so a compromised or retired agent's key can simply stop being trusted without affecting any other agent.

Both `@johnhenry/browsermesh-netway` and `@johnhenry/browsermesh-primitives` are optional `peerDependencies` — install them yourself to use this module:

```bash
npm install @johnhenry/browsermesh-netway @johnhenry/browsermesh-primitives
```

### Usage

```javascript
import { Server, Agent } from "@johnhenry/dialback";
import {
  createBrowsermeshTransport,
  acceptBrowsermeshConnections,
} from "@johnhenry/dialback/browsermesh";
import { VirtualNetwork } from "@johnhenry/browsermesh-netway";
import { PodIdentity } from "@johnhenry/browsermesh-primitives";

// A VirtualNetwork is *your* responsibility to construct and configure. The
// default one (used below) only has its built-in LoopbackBackend, i.e.
// `mem://` addresses — real, in-process networking, good for same-process
// use and tests, but not cross-machine. For real cross-machine deployment,
// configure a `GatewayBackend` on your `VirtualNetwork` yourself (see
// `@johnhenry/browsermesh-netway`'s own docs) — this module takes whatever
// `VirtualNetwork` it's given and doesn't care which backend is behind it.
const net = new VirtualNetwork();

const serverIdentity = await PodIdentity.generate();
const agentIdentity = await PodIdentity.generate();

// `allowUnauthenticatedAgents: true` is correct and intentional here, not a
// security downgrade: by the time acceptBrowsermeshConnections() ever calls
// server.addConnection(), the connecting agent has already passed the
// identity handshake below — a connection that fails it is closed and never
// reaches the Server at all.
const server = new Server(undefined, { allowUnauthenticatedAgents: true });

const listener = await net.listen("mem://localhost:9000");
acceptBrowsermeshConnections(listener, server, serverIdentity); // long-running; don't await

const transport = createBrowsermeshTransport(net, agentIdentity);
const { serve } = new Agent("mem://localhost:9000", { transport });

serve(async (request) => new Response("Hello there!", { status: 200 }));
```

### The handshake

Run entirely inside the transport, before either side ever sees a `Connection`: the listener (mirroring how `Server` already validates incoming agents against its `secret` today) sends a random nonce; the connecting peer signs it with its `PodIdentity` and replies with `{ podId, publicKey, signature }`; the listener verifies the signature and that `podId` really is the hash of the supplied `publicKey`, then sends accept or reject. A rejected or malformed handshake closes the connection immediately — it's never wrapped as a `Connection` or handed to `Server#addConnection()`. See `transports/handshake.mjs` for the exact wire format and `transports/framing.mjs` for how `dialback`'s message-oriented protocol is framed (newline-delimited JSON) over `StreamSocket`'s raw byte stream.

#### Using the handshake directly

If you bring your own `StreamSocket` transport instead of using `createBrowsermeshTransport` / `acceptBrowsermeshConnections`, the two halves of the handshake are importable by subpath (no deep import into `node_modules` needed):

```javascript
import {
  challengeConnectingPeer, // listener side: challenge, verify, accept/reject
  respondToChallenge, // connecting side: sign the nonce with your PodIdentity
} from "@johnhenry/dialback/transports/handshake"; // or the short alias "@johnhenry/dialback/handshake"
```

They are also re-exported from `@johnhenry/dialback/browsermesh`, and both subpaths ship types (`types/handshake.d.ts`, `types/browsermesh.d.ts`). They are deliberately **not** re-exported from the package root, which stays transport-agnostic (the handshake is only meaningful with the optional `@johnhenry/browsermesh-primitives` peer dependency; `@johnhenry/browsermesh-netway` is not needed). See `transports/handshake.mjs` for signatures and error behaviour.

The socket you pass in needs only two methods, so the handshake runs over a plain WebSocket, a `MessagePort`, or an in-memory pair, not just a netway `StreamSocket`:

```typescript
interface HandshakeSocket {
  read(): Promise<Uint8Array | null>; // next chunk, or null at end of stream
  write(bytes: Uint8Array): Promise<unknown> | unknown;
  close?(): Promise<unknown> | unknown;
}
```

```javascript
// listener side, e.g. in your own WebSocket server's "connection" handler
const { podId, reader } = await challengeConnectingPeer(socket, serverIdentity);
// connecting side
await respondToChallenge(socket, agentIdentity);
```


This handshake is intentionally **one-directional** — the listener authenticates the connecting agent, not the other way around — exactly matching the asymmetry of the existing shared-`secret` model (an agent today has no way to verify the server's secret either). The listener does include its own `podId` in the initial challenge, but only informationally (not signed) — a connecting agent can log/identify which listener it reached, but that isn't cryptographic proof of the listener's identity.

### Honest limitations

- **No real backpressure signal.** `StreamSocket` has no `bufferedAmount`-equivalent — `write()` either succeeds or throws once the peer's buffer has already overflowed, with no graduated "getting full" signal in between. This transport's `Connection.bufferedAmount` always reports `0`, so `agent.mjs`'s/`server.mjs`'s backpressure-wait loops never actually block on it; writes are attempted eagerly and fail (loudly) only once the peer is already overwhelmed.
- **No mutual authentication.** As above, the connecting agent does not cryptographically verify the listener.

## Family

dialback isn't just a standalone WebSocket reverse proxy -- its optional
transport layer is the designed consumer of two sibling packages' identity
and networking primitives.

- **[`@johnhenry/browsermesh-primitives`](https://github.com/johnhenry/browsermesh)**
  -- `PodIdentity` (an Ed25519 keypair whose `podId` is a base64url hash of
  its public key) is what `dialback/browsermesh`'s handshake signs and
  verifies, replacing the built-in transport's single shared `secret`
  string with real per-agent identity. A real dependency on
  `@johnhenry/browsermesh-primitives`, **not** the other way around -- it's
  an optional `peerDependency`, never imported by plain `dialback`.
- **[`@johnhenry/browsermesh-netway`](https://github.com/johnhenry/browsermesh)**
  -- `VirtualNetwork`/`StreamSocket`/`Listener` are the virtual networking
  layer `dialback/browsermesh`'s transport runs Server/Agent connections
  over, in place of a raw WebSocket. Same optional-`peerDependency`
  relationship as above. See
  [Optional: the `dialback/browsermesh` transport](#optional-the-dialbackbrowsermesh-transport)
  for the full usage and handshake protocol.
- **[`@johnhenry/webwire`](https://github.com/johnhenry/webwire)** -- the
  Node `req`/`res` <-> Web `Request`/`Response` conversion `Server.listen()`
  uses. This used to be an independent, hand-rolled copy of the same logic
  `@johnhenry/leserve` also had (see webwire's own README for the full
  story); depending on webwire directly, rather than each side maintaining
  its own copy, fixed a real bug (multi-value response headers like
  `Set-Cookie` were being silently collapsed to one).

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

### Requirements

- **Node.js 26 or later, and npm** (`engines.node`). `npm ci`, then `npm test`
  runs the Node suite. CI also runs `test:browsermesh`, `test:exports`,
  `test:browser`, `test:close` and `test:int`, on Linux and Windows; all of
  them need only Node.
- **A browser**, only for `npm run test:engines`, which runs `Server` and
  `Agent` in real Firefox, or in the engines listed in
  `BROWSERS=firefox,chromium,webkit`. Get it with
  `npx playwright install firefox`.
- **Deno 2**, only for `npm run test:deno` and `npm run test:all` (which runs
  the Node suite and then the Deno one). The script is
  `deno test --allow-all test/deno.test.ts`; it resolves the package's
  dependencies from `node_modules`, so run `npm ci` first, and it downloads
  `jsr:@std/assert` on first use. Without Deno on `PATH` those two scripts
  fail with `deno: command not found`; `npm test` is unaffected. The
  `deno.json` demo tasks need Deno too.

On NixOS the nixpkgs attribute is `deno`.

## License

This project is licensed under the MIT License - see the [license](license) file for details.
