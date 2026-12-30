# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project will adhere to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) once it reaches 1.0.0.

## [Unreleased]

### Fixed

- Tests only: `test/regressions.test.mjs` no longer fails now and then because
  its port was taken before `listen()`, or because it sent a request before the
  agent's handshake had arrived. `test/node.test.mjs` no longer needs port 8080
  to be free (#26).

## [0.2.0] - 2026-12-24

**Upgrade the server before its agents.** An older server ignores the new
`response:body:error` message, so with a new agent and an old server a
response body that fails part way leaves the client waiting.

**Breaking for 0.1.0 users** (details below):

- With a `secret`, requests go only to agents that completed the handshake,
  and a connection that has not done so within `handshakeTimeout` (10 seconds)
  is closed.
- `Agent#connection` rejects when the first connection fails without
  `reconnect`, and is now typed `Promise<Connection> | null`: strict
  TypeScript code needs a null check before `.then()`.
- A handler's error message is no longer sent to the client.
- Type declarations for exports that never existed, and the `start` script,
  are gone.

### Security

- **A connection is only routed requests after its handshake presented the
  `secret`.** `addConnection()` used to make a socket a routing candidate at
  once, before any handshake, so a peer that connected and sent nothing could
  be handed proxied requests. With a `secret` set, the server now routes only
  to connections that completed the handshake, ignores every other message
  from a connection until then, accepts a response only from the connection
  the request was sent to, and closes a connection that has not completed the
  handshake within the new `handshakeTimeout` option (default 10000 ms, `0`
  disables). `allowUnauthenticatedAgents` without a `secret` is unchanged.
- **A frame that is not a JSON object no longer throws out of the socket
  listener** (it could end the server process); it is ignored. A response the
  server cannot build (missing payload, invalid status or headers) now fails
  that one request instead of ending the connection's read loop, and an
  invalid `statusText` is dropped.
- **A socket `error` on an agent connection** (for example a protocol
  violation by the peer) is now handled by `addConnection()` instead of being
  thrown as an uncaught exception.
- **One request can no longer end the agent.** In Node an unhandled rejection
  ends the process, and several things a request can cause were unhandled: a
  handler that cancels `request.body` or stops reading it part way, a client
  that disconnects during an upload, a response body that fails part way
  (such as a proxied `fetch()` that is cut off), an `onRequest` that throws,
  and a request message the agent cannot use. Each now fails that one request
  and is reported on the `error` event. The server also learns of a response
  body that failed (new `response:body:error` message) and errors the client's
  response instead of leaving it open.
- **`onRequest` no longer holds up the agent.** The agent waited for it before
  reading its next message, so an `onRequest` that read the request body
  stopped the agent for good on the first request with a body, and a slow one
  delayed every other request. Requests now run `onRequest` side by side.
- **Agent: errors of a `transport` connection** (a peer that resets it or stops
  reading) and a handshake that cannot be sent are reported on the `error`
  event instead of ending the process.
- **Agent: requests in flight end with their connection or client.** When the
  connection closes, `request.signal` aborts and an unfinished request body
  fails; a response body is cancelled at once instead of at its next chunk. A
  request body that fails at its source now fails in the handler too. The agent
  also kept every request and response in memory until it exited.
- **Server: a request body that fails without an `Error`** no longer ends the
  process.
- A handler error's message is no longer sent to the client as the response
  status text; the client gets `500 Internal Server Error`.

### Added

- **Cancellation.** `Server#fetch()` honours `request.signal`: when it aborts,
  the returned promise rejects with the signal's reason (or the response body
  errors, if already streaming) and the agent receives a new `request:abort`
  message, which aborts `request.signal` in the agent's handler. `listen()`
  passes the client connection to webwire, so a client that disconnects
  cancels its tunnelled request. There is still no built-in timeout; use
  `AbortSignal.timeout(ms)` on the request.
- `types/server.d.ts` and `types/agent.d.ts` for the `./server` and `./agent`
  subpaths (`LOG_LEVELS`, `upgradeWebSocket`, default exports).

### Fixed

- **Agent: an unreachable or restarting server no longer ends the process.**
  The WebSocket had no `error` listener, so `ECONNREFUSED` was thrown as an
  uncaught exception even with `reconnect` set. Connection errors are now
  reported on the agent's `error` event, and a failed first attempt is retried
  when `reconnect` is set (also for a `transport` that rejects).
- **Agent: `connection` and `close()` settle when the first connection
  fails.** Without `reconnect`, `connection` now rejects (it used to stay
  pending forever, and `close()` with it). `close()` during a connection
  attempt or a reconnect delay cancels it.
- **Agent: `close()` with `reconnect` set no longer reconnects.**
- **Agent: a handler may return a `Response` synchronously** (it used to throw
  `response.then is not a function`).
- **Agent: a handler that throws or rejects no longer breaks the
  connection.** The error message was sent as the status text, which the
  server could not put in a `Response`, ending its read loop. Agent errors are
  also no longer thrown when nothing listens for `error`, so the `500` is
  always sent.
- **Repeated response headers such as `Set-Cookie` survive the tunnel.** The
  agent sent headers as an object, which kept only the last value; it now
  sends a list of pairs. Older servers accept the new form and newer servers
  accept the old one.
- **`dialback/browsermesh`: a disconnected agent is unregistered** (requests
  kept being routed to it and hung).
- **`listen()` on a port in use rejects** instead of ending the process with
  an unhandled `EADDRINUSE`.
- Types: the root declarations no longer declare exports that do not exist
  (`doConnection`, `invertedAsyncIterator`, `withResolvers`, `resolveAfter`,
  `KILLED`, `bufferOverRunStrategies`, `LOG_LEVELS`); `AgentOptions` gains
  `onRequest`/`onResponse`, `Agent` gains the event-emitter methods and
  `Symbol.asyncDispose`, handlers may return a `Response` synchronously, and
  `ServerOptions` gains `handshakeTimeout`.
- README: examples pass a `secret` (they threw without one) and write the
  response correctly; corrected the notes on the secret comparison, browser
  bundles, `upgradeWebSocket`, the `abort` option and the license link.

- **`Server` and `Agent` work in Firefox versions without request-body
  streams (#23).** There, `Request` has no `body`, so `Server#fetch()`
  announced a body on every `GET`, never sent one, and the request was never
  answered; and the agent's handler read the text `[object ReadableStream]`
  instead of the body. Both now detect this and pass the body on whole, read
  into memory first. Runtimes with request streams behave as before.
  `npm run test:engines` checks it in real browsers, in CI too.

### Changed

- `@johnhenry/webwire` range is now `^0.1.0` (`^0.0.0` could only ever match
  `0.0.0`).
- `npm run test:node` also runs `test/strategies.test.mjs`,
  `test/regressions.test.mjs` and `util/PromisesPlus.test.mjs`. Removed the
  `start` script (`node server.mjs` only loaded the module and exited).

## [0.1.0] - 2026-10-08

### Added

- **Browser-safe Agent (#6).** The default `Agent` transport is now the
  platform `WebSocket` outside Node, resolved through a `#websocket` entry in
  package.json `imports` (`ws` under the `node` condition, unchanged for Node
  and Deno). A bundle of the root entry for the browser no longer contains
  `ws`, and `new Agent("wss://...")` works in a page.
- `./server` and `./agent` subpath exports.
- `docs/adr/0001-netway-transport.md` (#2): netway stays an optional transport
  (`./browsermesh`); the shared-secret WebSocket path remains the default.

### Fixed

- Agent reconnect dropped the `secret` (it called `createConnection(address)`),
  so a reconnecting agent failed authentication.

## [0.0.7] - 2026-10-07

### Fixed

- **The whole root entry (and `dialback/browsermesh`) now bundles for the browser
  with no Node built-ins** (#16, follow-up to 0.0.6). 0.0.6 made `server.mjs`
  bundle-safe, but `agent.mjs` and `transports/stream-socket-connection.mjs`
  still imported `node:events`, so a bundle of `import { Server } from
  "@johnhenry/dialback"` (which also pulls in `Agent`) still failed. The
  EventEmitter base class now comes from a `#events` entry in package.json
  `imports`: `node:events` under the `node` condition (Node and Deno unchanged),
  a minimal built-in emitter (`util/emitter.mjs`, same on/once/off/emit
  semantics including "unhandled `error` throws") otherwise. The esbuild bundle
  test now covers `index.mjs` and `transports/browsermesh.mjs`. The default
  `ws`-based `Agent` transport still does not work in a browser (use a
  `transport`); that is tracked in #6.

## [0.0.6] - 2026-10-07

### Fixed

- **`Server` no longer drags Node-only modules into browser bundles** (#16).
  `server.mjs` imported `@johnhenry/webwire` (which imports
  `node:stream/promises`), `http`, `ws` and `node:crypto` at module scope, so a
  Vite/Rollup bundle containing `Server` failed to build. The HTTP/WebSocket
  listener behind `Server#listen()` now lives in `util/node-listener.mjs`,
  reached through a `#node-listener` entry in package.json `imports` (`node`
  condition: the real listener; any other condition: an import-free stub whose
  `listen()` rejects with a clear message). The constant-time secret comparison
  is now plain JS (no `node:crypto`/`Buffer`). Covered by an esbuild
  browser-bundle test (`npm run test:browser`).
- **`Server#close()` no longer throws "Server is not listening" in
  `addConnection`-only mode** (#9). It now always closes and unregisters every
  agent connection (rejecting in-flight requests), stops the built-in listener
  only if `listen()` created one, and is safe to call twice. Under `listen()`,
  agent connections are now closed before the listener is.

### Added

- Types for `@johnhenry/dialback/handshake`, `@johnhenry/dialback/transports/handshake`
  and `@johnhenry/dialback/browsermesh` (`types/handshake.d.ts`,
  `types/browsermesh.d.ts`), and `challengeConnectingPeer` /
  `respondToChallenge` are re-exported from `@johnhenry/dialback/browsermesh`
  (#10). The `./handshake` subpath itself shipped in 0.0.4. README documents
  the minimal socket contract.

### Changed

- CI and the publish gate also run `test:browser` and `test:close`. AGENTS.md's
  release section now describes the publish-from-main flow (the publish
  workflow has a single trigger: push to `main`).

## [0.0.5] - 2026-10-07

### Fixed

- **The identity handshake works against `@johnhenry/browsermesh-primitives` 0.2.0
  again** (#12). `challengeConnectingPeer` called
  `PodIdentity.verify(publicKey, nonce, signature)`, the pre-0.2.0 argument
  order; primitives 0.2.0 switched to the WebCrypto order
  `verify(publicKey, signature, data)` and throws on the old one, so every
  handshake failed with "could not verify signature". It now calls
  `PodIdentity.verify(publicKey, signature, nonce)`. This was the only
  `verify` call site (`sign(nonce)` on the connecting side was already
  order-independent).
- The optional peer range for `@johnhenry/browsermesh-primitives` is now
  `>=0.2.0 <1.0.0` (was `>=0.0.1`, which admitted versions where the old
  order was the right one). The dev dependency used by the tests is `^0.2.0`.

### Added

- Regression tests in `test/browsermesh.test.mjs` that run the full
  identity handshake over an in-memory socket pair with real
  `PodIdentity.generate()` keys, asserting the learned `podId` matches and
  that a one-bit-tampered signature is rejected.

### Changed

- **`Server.listen()`'s inline Node `req`/`res` <-> Web `Request`/`Response`
  conversion now uses `@johnhenry/webwire`** (`toWebRequest`/
  `writeWebResponse`) instead of its own independent, slightly-diverged
  copy. Fixes a real bug in the process: the old response-writing code did
  `res.writeHead(status, statusText, Object.fromEntries(response.headers))`,
  which silently collapses multi-value headers (e.g. repeated `Set-Cookie`)
  down to just the last one -- `Object.fromEntries()` on a `Headers`
  iterator can't represent more than one value per key.
  `writeWebResponse()` sends them as separate header lines instead. The
  `X-Forwarded-Host`-before-`Host` priority this server relies on (so the
  agent sees the client-facing host, not this proxy's own) is preserved via
  webwire's `hostHeaders` option. Verified against both the Node
  (`test:node`) and Deno (`test:deno`) test suites -- `@johnhenry/webwire`
  resolves correctly as a bare specifier under Deno's npm compatibility the
  same way `ws` already does here.

## [0.0.4] - 2026-10-06

### Added

- **`@johnhenry/dialback/transports/handshake`** (alias
  `@johnhenry/dialback/handshake`) is now in the `exports` map, exposing
  `challengeConnectingPeer` and `respondToChallenge` so consumers no longer
  deep-import `node_modules/@johnhenry/dialback/transports/handshake.mjs`.
  Not re-exported from `.`, which stays transport-agnostic.

### Fixed

- Republishing refreshes the npm package metadata: the published 0.0.3 still
  declared `engines.node >=18`; the repo has required `>=26` since.

## [0.0.3] - 2026-09-19

### Fixed

- **`Server`'s `defaultHandler`/`AgentOptions.abort` were typed as
  `() => Response` (synchronous only)**, but the real runtime accepts
  async handlers fine (`resolve(this.#defaultHandler(request))` in
  `server.mjs` -- `resolve()` unwraps a returned `Promise` the same way
  any Promise executor does). Widened both to `() => Response |
  Promise<Response>`. Found while building `@johnhenry/hostable`, whose
  `Upstream app={dialbackServer}` integration test uses an async
  `defaultHandler`.

## [0.0.2] - 2026-09-19

### Fixed

- **`types/types.d.ts` declared `Server`/`Agent` as plain `interface`s**
  (instance shape only, no construct signature), but both are real,
  constructable classes at runtime (`const Server = class { ... }` in
  `server.mjs`/`agent.mjs`) -- so `new Server(...)`/`new Agent(...)`
  failed to type-check for any TypeScript consumer with `"'Server' only
  refers to a type, but is being used as a value here."` Changed both to
  `declare class` with real constructor signatures. Also removed
  `createServer`/`createAgent`, two factory-function declarations that
  don't correspond to anything in the real runtime code (`index.mjs` only
  ever exports `Server`/`Agent` directly) -- phantom API surface, found
  while cross-checking the type declarations against the actual exports.

## [0.0.1] - 2026-09-19

### Fixed

- **`package.json`'s `exports["."]` had no `types` condition** (a plain
  string pointing at `index.mjs`, not `{types, default}`), so any consumer
  using `moduleResolution: "NodeNext"`/`"Node16"` couldn't resolve this
  package's types at all -- TypeScript reported "types exist... but could
  not be resolved when respecting package.json exports." Found while
  building `@johnhenry/hostable` against a real published install, not a
  `file:` link. Same bug class already fixed once for `@johnhenry/packfile`.
- **The Node.js usage example in the README passed a raw `IncomingMessage`
  directly to `Server#fetch()`**, which throws `"req must be a string or
  Request"` -- `unBoundFetch()` requires a real `Request` instance or a
  URL string (verified by reading `server.mjs` directly), and Node's
  `IncomingMessage` is neither. The Deno example was already correct
  (`Deno.serve`'s callback hands a real `Request`); only the Node.js one
  needed a fix. Added a minimal inline `toWebRequest()` conversion to the
  example rather than introducing a new suggested dependency.

### Added

- **Renamed to `dialback`, adopted into the `@johnhenry` npm scope.** Previously developed as `leproxy` (itself a rename of the original `proxy-socks`, see below) but never actually published under either name, so this is a clean rename rather than a real migration -- no deprecation notice or version restart needed, no existing installs to redirect. The new name describes the actual mechanism: an `Agent` dials out through a NAT/firewall, and the `Server` dials back through that same connection to reach it.
- **Optional `dialback/browsermesh` transport**: a new, additive-only module (`transports/browsermesh.mjs`, `handshake.mjs`, `framing.mjs`, `stream-socket-connection.mjs`) that runs `Server`/`Agent` connections over `@johnhenry/browsermesh-netway`'s `VirtualNetwork`/`StreamSocket` instead of a raw WebSocket, with per-agent Ed25519 identity (`@johnhenry/browsermesh-primitives`' `PodIdentity`) replacing the single shared `secret` — see the readme's new "Optional: the `dialback/browsermesh` transport" section for the handshake protocol and usage. Exposed via a new `"./browsermesh"` package-export subpath and a new `Agent` constructor option, `transport: (address) => Promise<Connection>`, that when provided is used instead of `new WebSocket(address)` — with no `transport` option, `Agent`'s behavior is unchanged (verified by re-running the full pre-existing test suite unmodified). `@johnhenry/browsermesh-netway` and `@johnhenry/browsermesh-primitives` are optional `peerDependencies`, never imported by `index.mjs`/`server.mjs`/`agent.mjs` — requiring plain `dialback` never touches either package.
- **`Server#commit()` and the server-side response pipeline**: previously, `Server#fetch()` called `this.commit()`, which didn't exist anywhere in the codebase — every request unconditionally threw `TypeError: this.commit is not a function`. Implemented request dispatch (agent selection, request forwarding, request-body streaming with backpressure) and, critically, the response side: a per-connection receive loop that consumes incoming `response`/`response:body`/`response:body:end` messages from the selected agent and resolves/rejects/streams into the pending `Response`. This closes the loop the wire protocol was designed around but never actually implemented on the server side.
- Full connection-management API on `Server`: `addConnection`, `removeConnection`, `removeConnectionById`, `removeConnectionByIndex`, `getConnectionById`, `getConnectionByIndex`, `setStrategy`/`strategy` — all previously declared in `types/types.d.ts` but not implemented.
- Two previously-unimplemented agent-selection strategies: `last-used` and `most-recent` (`first`, `last`, `random`, `round-robin` already existed). All six now have dedicated test coverage (`test/strategies.test.mjs` — this API had zero coverage before).
- Backpressure on the server→agent request-body streaming path (`#streamRequestBody`), matching the backpressure already present on `agent.mjs`'s response-body path.
- `LOG_LEVELS`-gated logging in `server.mjs`, matching the pattern already used in `agent.mjs`, replacing raw `console.log` calls left over from in-progress debugging.

### Fixed

- **`Promise.withResolvers()` (Node 22+ only) was used despite this package's own declared `engines.node` floor**: `util/invertedAsyncIterator.mjs`, `util/PromisesPlus.mjs`'s `withResolvers()` wrapper, and `server.mjs`'s `unBoundFetch()` all called it directly, which fails outright on Node 18/20. Replaced all three call sites with the portable manual-Promise-executor equivalent, restoring real compatibility with the Node versions this project actually claims to support. Surfaced immediately once CI was actually standing up a Node matrix rather than assumed to be fine.
- **`test:deno` failed on a clean checkout**: `deno.lock` references `npm:@types/node` (needed by Deno's Node-compat layer to type-check JSDoc referencing Node's `http`/`crypto` types), but it was never declared as a real `devDependency` -- it had only ever worked locally by accident, via unrelated global state on the machine running it. Declared it for real, pinned to the version `deno.lock` already expected, and verified against a genuinely empty `DENO_DIR`.
- **`test/browsermesh.test.mjs` failed outright on Node 18**, which has no global `crypto` object at all (`PodIdentity.generate()` threw `crypto is not defined`) -- a genuine WebCrypto Ed25519 platform floor for the optional identity-handshake layer, not a portability bug that a shim can paper over. Added `hasWebCryptoEd25519` feature-detection and scoped `{skip: ...}` to just the three test blocks that actually call `PodIdentity.generate()` (identity, handshake, e2e), leaving the rest of the suite -- including `FrameDecoder`, which needs no crypto -- running on every supported Node version. The core `dialback/browsermesh` transport itself isn't Node-18-incompatible; only this optional identity layer is.
- **`listen()`'s request handler threw outside its own try/catch, hanging every request indefinitely**: `new Request(req.url, ...)` fails because Node's `req.url` is a relative path and `Request` requires an absolute URL; this also attached a body to GET/HEAD requests, which `Request` rejects. Both are now handled (absolute-URL construction + a GET/HEAD guard) inside a dedicated try/catch that returns a real error response instead of hanging the socket. Also added `X-Forwarded-Host` support.
- **Messages could be silently dropped when two arrived in the same tick**: `util/invertedAsyncIterator.mjs`'s `enqueue` reused a stale `resolve` reference instead of clearing it after use, so resolving it a second time in the same tick was a silent no-op. This was the root cause of intermittent hangs across every multi-message exchange in the protocol (agent registration, response headers, response-body chunks).
- **Responses could never be correlated back to their originating request**: `agent.mjs` tagged outgoing `response`/`response:body`/`response:body:end` messages via `request: message.request`, but the actual field on incoming request messages is `id` — `message.request` was always `undefined`. Fixed to use `id` consistently.
- **The first request-body chunk could be silently dropped**: the per-request body-chunk listener was registered only while handling the `"request"` message via a second `doConnection()` call; on a fast loopback connection, `"request:body"` could arrive before that listener existed. Replaced the per-request-channel pattern with a single dispatch loop keyed by request id.
- **Large payloads (~64KB+) crashed the base64 encoder**: `bytesToBase64` used `String.fromCodePoint(...bytes)`, which blows the call stack on large inputs. Fixed by chunking the spread.
- `test/integration.test.mjs`'s setup fired HTTP requests immediately after constructing the `Agent`, without waiting for its handshake to complete — occasionally hitting the server before the agent had registered. Now awaits `agent.connection` first.
- `package.json`'s `"types"` field pointed at `types/types.dts` (a near-empty placeholder with no `.d`), while the real, complete declarations were in `types/types.d.ts`. Fixed to point at the real file; deleted the placeholder.
- `package.json`'s `repository`/`bugs`/`homepage` URLs still pointed at this project's old name, `proxy-socks` (the repo was already renamed to `leproxy` on GitHub). Corrected.
- Deno type-checking (`deno test`) was broken by JSDoc `import('./types/types')` paths missing the `.d.ts` extension, and `test:deno`'s script was missing `--allow-all` (needed by the `ws` polyfill under Deno) — both pre-existing, found while verifying `test/deno.test.ts`.

### Removed

- `demo/perpetual.mjs`, an unrelated "perpetual calendar" scratch script with no connection to proxying.

### Security

- **`Server` silently accepted any agent handshake with zero verification whenever constructed without a `secret`** (the validation check itself was skipped entirely, not just weak). The constructor now throws unless either `secret` or an explicit `allowUnauthenticatedAgents: true` is passed, so skipping authentication is a visible, deliberate choice.
- The secret comparison now uses a constant-time compare (`node:crypto timingSafeEqual`) instead of `!==`, so a mismatch can't be timed to leak how many leading bytes of a guess were correct.
- Remaining known limitation, documented rather than fixed: authentication is still a single shared `secret` string for every agent (no per-agent identity, rotation, or session/token model), meaningfully weaker than e.g. `wsh`'s signed Ed25519 challenge-response handshake. A full swap to signed-challenge auth was investigated and scoped as a deliberate future breaking-change effort (see the design note this project's maintainer has, comparing against `wsh`'s and `browsermesh-primitives`' approaches) — not undertaken here, since it's infrastructure work disconnected from any current deployment pressure. Fine for the tunnel's current standalone scope; worth revisiting if this is ever used to expose real backends across a trust boundary.
