import {
  bytesToBase64,
  base64ToBytes,
  randId,
  doConnection,
} from "./util/index.mjs";
// Resolved via package.json "imports": real Node listener under the `node`
// condition, an import-free stub everywhere else (browser bundles).
import { createNodeListener } from "#node-listener";

/** @type {Set<import('./types/types.d.ts').ServerStrategy>} */
const serverStrategies = new Set([
  "first",
  "last-used",
  "random",
  "round-robin",
  "most-recent",
  "last",
]);

/**
 * Same shape as the `LOG_LEVELS` in `agent.mjs` (duplicated here rather than
 * imported so `server.mjs` and `agent.mjs` stay independently importable).
 * @type {import('./types/types.d.ts').LOG_LEVELS}
 */
const LOG_LEVELS = {
  NONE: 0,
  ERROR: 1,
  WARN: 2,
  INFO: 3,
  DEBUG: 4,
};

/**
 * @class
 * @implements {import('./types/types.d.ts').Server}
 */
const Server = class {
  /** @type {import('./types/types.d.ts').ServerStrategy} */
  #strategy = "first";
  /** @type {() => Response} */
  #defaultHandler = null;
  /** @type {import('./types/types.d.ts').Connection[]} */
  #connections = [];
  /** @type {number} */
  #currentIndex = 0;
  /**
   * Pending in-flight requests, keyed by request id, awaiting a
   * `response`/`response:body`/`response:body:end` cycle from an agent.
   * @type {Map<string, { resolve: (value: Response) => void, reject: (reason?: any) => void, connection: import('./types/types.d.ts').Connection, bodyController: ReadableStreamDefaultController | null, detach: () => void }>}
   */
  #pendingRequests = new Map();
  /**
   * Per-connection bookkeeping for every registered (agent) connection.
   * @type {Map<import('./types/types.d.ts').Connection, { send: (data: any) => void, receive: AsyncGenerator<any, void, unknown>, close: () => void, agentId: string | null, authenticated: boolean, handshakeTimer: any, connectedAt: number, lastUsedAt: number | null, readLoop: Promise<void> | null }>}
   */
  #agents = new Map();
  /** @type {Map<string, import('./types/types.d.ts').Connection>} */
  #agentsById = new Map();
  /** @type {string} */
  #id = null;
  /** @type {(request: Request | string, options?: RequestInit, moreOptions?: any) => Promise<Response>} */
  #boundFetch = null;
  /** @type {string | null} */
  #secret = null;
  /** @type {boolean} */
  #allowUnauthenticatedAgents = false;
  /** @type {{ listen: (port: number) => Promise<void>, close: () => Promise<void> } | null} */
  #listener = null;
  /** @type {boolean} */
  #listening = false;
  /** @type {number} */
  #logLevel = LOG_LEVELS.NONE;
  /** @type {number} */
  #handshakeTimeout = 10_000;

  /**
   * @param {() => Response} defaultHandler
   * @param {import('./types/types.d.ts').ServerOptions} options
   */
  constructor(defaultHandler = () => new Response(null), options = {}) {
    const {
      strategy = "first",
      secret = null,
      allowUnauthenticatedAgents = false,
      log = LOG_LEVELS.NONE,
      handshakeTimeout = 10_000,
    } = options;
    if (!secret && !allowUnauthenticatedAgents) {
      // Without a secret, `#handleAgentMessage`'s "agent" case has nothing
      // to check an incoming handshake against and would silently accept
      // *any* agent with zero verification. That's a footgun a caller is
      // unlikely to intend, so it must be opted into explicitly and loudly
      // rather than falling out of an omitted option.
      throw new Error(
        "Server requires a `secret` to authenticate agents (pass " +
          "`{ secret: '...' }`). If you understand the risk and want to " +
          "accept any agent with no verification, pass " +
          "`{ allowUnauthenticatedAgents: true }` explicitly."
      );
    }
    this.#id = randId("proxy-");
    this.#defaultHandler = defaultHandler;
    this.#connections = [];
    this.#boundFetch = this.unBoundFetch.bind(this);
    this.#logLevel = log;
    this.strategy = strategy;
    this.#secret = secret;
    this.#allowUnauthenticatedAgents = allowUnauthenticatedAgents;
    this.#handshakeTimeout = handshakeTimeout;
    this.#log(LOG_LEVELS.INFO, "Server initialized with ID:", this.#id);
  }

  /**
   * Constant-time comparison against the configured secret, so a mismatch
   * can't be timed to leak how many leading bytes of a guess were correct.
   * @param {unknown} candidate
   * @returns {boolean}
   */
  #secretMatches(candidate) {
    const encoder = new TextEncoder();
    const expected = encoder.encode(String(this.#secret));
    const actual = encoder.encode(String(candidate ?? ""));
    // Always walk `expected.length` bytes. On a length mismatch compare
    // `expected` against itself (result discarded) so the mismatch doesn't
    // return measurably faster than a same-length mismatch. Pure JS rather
    // than `node:crypto`'s `timingSafeEqual` so this file has no Node
    // built-in imports and bundles for the browser.
    const other = expected.length === actual.length ? actual : expected;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= expected[i] ^ other[i];
    return diff === 0 && expected.length === actual.length;
  }

  /**
   * @param {number} level
   * @param {...any} args
   */
  #log(level, ...args) {
    if (this.#logLevel >= level) {
      console.log(...args);
    }
  }

  /**
   * @param {...any} args
   */
  #logError(...args) {
    if (this.#logLevel >= LOG_LEVELS.ERROR) {
      console.error(...args);
    }
  }

  /**
   * @param {number} port
   * @returns {Promise<void>}
   */
  async listen(port) {
    if (this.#listening) {
      throw new Error("Server is already listening");
    }

    const listener = createNodeListener({
      fetch: this.#boundFetch,
      addConnection: (connection) => this.addConnection(connection),
      removeConnection: (connection) => this.removeConnection(connection),
      log: (level, ...args) => this.#log(level, ...args),
      logError: (...args) => this.#logError(...args),
      levels: LOG_LEVELS,
    });
    await listener.listen(port);
    this.#listener = listener;
    this.#listening = true;
  }

  /**
   * Shut the server down. Safe in both modes: if `listen()` was used it
   * also stops the HTTP/WebSocket listener; either way every registered
   * agent connection is closed and unregistered, and tunnelled requests
   * still in flight are rejected. Calling it again (or on a server that was
   * only ever used through `addConnection()`) is a no-op beyond that.
   * @returns {Promise<void>}
   */
  async close() {
    // Connections first: closing the listener while upgraded sockets are
    // still open can otherwise leave it waiting on them.
    for (const connection of [...this.#connections]) {
      const record = this.#agents.get(connection);
      this.removeConnection(connection);
      try {
        record?.close();
      } catch (error) {
        this.#logError("Error closing agent connection:", error);
      }
    }

    const listener = this.#listener;
    if (!listener) return;
    this.#listener = null;
    this.#listening = false;
    await listener.close();
    this.#log(LOG_LEVELS.INFO, "Server closed");
  }

  /**
   * Register a raw connection (a `ws` WebSocket server-side or a
   * Deno-native WebSocket, anything matching the `Connection` interface) as
   * a candidate agent connection, and start consuming its incoming
   * messages.
   * @param {import('./types/types.d.ts').Connection} connection
   * @returns {Promise<import('./types/types.d.ts').Connection>}
   */
  async addConnection(connection) {
    if (this.#agents.has(connection)) {
      return connection;
    }
    const [send, receive] = doConnection(connection);
    const record = {
      send,
      receive,
      close: connection.close ? connection.close.bind(connection) : () => {},
      agentId: null,
      // With a `secret`, a connection is only routed requests (and only has
      // its response messages accepted) once its handshake has presented
      // that secret. Without one (`allowUnauthenticatedAgents`) there is
      // nothing to check, so it is usable as soon as it is registered.
      authenticated: !this.#secret,
      handshakeTimer: null,
      // "Connected" is tracked from registration time, so `most-recent`
      // orders agents the same way with and without a secret.
      connectedAt: Date.now(),
      lastUsedAt: null,
      readLoop: null,
    };
    this.#agents.set(connection, record);
    this.#connections.push(connection);

    // A socket "error" with no listener is thrown by `ws` as an uncaught
    // exception (a peer can cause one with an invalid frame).
    try {
      connection.addEventListener("error", (event) => {
        this.#logError("Agent connection error:", event?.error ?? event);
      });
    } catch {}

    if (!record.authenticated && this.#handshakeTimeout > 0) {
      record.handshakeTimer = setTimeout(() => {
        if (record.authenticated || this.#agents.get(connection) !== record) {
          return;
        }
        this.#logError("Closing connection: no handshake in time");
        this.removeConnection(connection);
        try {
          record.close();
        } catch {}
      }, this.#handshakeTimeout);
      // Never keep the process alive just for this timer.
      record.handshakeTimer.unref?.();
    }

    record.readLoop = this.#runReceiveLoop(connection, record).catch(
      (error) => {
        this.#logError("Agent connection read loop error:", error);
      }
    );

    return connection;
  }

  /**
   * @param {import('./types/types.d.ts').Connection} connection
   */
  removeConnection(connection) {
    const record = this.#agents.get(connection);
    if (!record) return;

    this.#agents.delete(connection);
    clearTimeout(record.handshakeTimer);
    const index = this.#connections.indexOf(connection);
    if (index !== -1) {
      this.#connections.splice(index, 1);
    }
    if (record.agentId && this.#agentsById.get(record.agentId) === connection) {
      this.#agentsById.delete(record.agentId);
    }

    // Any request still in flight against this connection can never
    // receive a response now; reject it instead of leaving `fetch()`
    // hanging forever.
    for (const [id, entry] of this.#pendingRequests) {
      if (entry.connection !== connection) continue;
      this.#pendingRequests.delete(id);
      entry.detach();
      const error = new Error(
        "Agent connection closed before response completed"
      );
      try {
        entry.bodyController?.error(error);
      } catch {}
      entry.reject(error);
    }
  }

  /**
   * @param {string} id
   */
  removeConnectionById(id) {
    const connection = this.#agentsById.get(id);
    if (connection) {
      this.removeConnection(connection);
    }
  }

  /**
   * @param {number} index
   */
  removeConnectionByIndex(index) {
    const connection = this.#connections[index];
    if (connection) {
      this.removeConnection(connection);
    }
  }

  /**
   * @param {string} id
   * @returns {import('./types/types.d.ts').Connection | undefined}
   */
  getConnectionById(id) {
    return this.#agentsById.get(id);
  }

  /**
   * @param {number} index
   * @returns {import('./types/types.d.ts').Connection | undefined}
   */
  getConnectionByIndex(index) {
    return this.#connections[index];
  }

  /**
   * @param {import('./types/types.d.ts').ServerStrategy} newStrategy
   */
  setStrategy(newStrategy) {
    if (!serverStrategies.has(newStrategy)) {
      throw new Error(`Invalid strategy: ${newStrategy}`);
    }
    this.#strategy = newStrategy;
  }

  /**
   * @returns {import('./types/types.d.ts').ServerStrategy}
   */
  get strategy() {
    return this.#strategy;
  }

  /**
   * @param {import('./types/types.d.ts').ServerStrategy} newStrategy
   */
  set strategy(newStrategy) {
    this.setStrategy(newStrategy);
  }

  /**
   * Consume every incoming message on a registered connection: handshake,
   * responses, and streamed response bodies.
   * @param {import('./types/types.d.ts').Connection} connection
   * @param {{ send: (data: any) => void, receive: AsyncGenerator<any, void, unknown>, agentId: string | null, connectedAt: number, lastUsedAt: number | null }} record
   */
  async #runReceiveLoop(connection, record) {
    for await (const message of record.receive) {
      try {
        this.#handleAgentMessage(connection, record, message);
      } catch (error) {
        // One malformed message must not end the loop for this connection.
        this.#logError("Error handling agent message:", error);
      }
    }
  }

  /**
   * @param {import('./types/types.d.ts').Connection} connection
   * @param {{ send: (data: any) => void, agentId: string | null, connectedAt: number, lastUsedAt: number | null }} record
   * @param {any} message
   */
  #handleAgentMessage(connection, record, message) {
    const { kind, id, payload } = message;
    if (kind !== "agent" && !record.authenticated) {
      this.#log(
        LOG_LEVELS.WARN,
        "Ignored message before handshake completed:",
        kind
      );
      return;
    }
    switch (kind) {
      case "agent": {
        if (this.#secret !== null && !this.#secretMatches(message.secret)) {
          this.#logError(
            "Rejected agent handshake: invalid secret for agent",
            message.agent
          );
          this.removeConnection(connection);
          try {
            record.close();
          } catch {}
          return;
        }
        record.authenticated = true;
        clearTimeout(record.handshakeTimer);
        record.agentId = message.agent;
        this.#agentsById.set(message.agent, connection);
        this.#log(LOG_LEVELS.INFO, "Agent registered:", message.agent);
        break;
      }
      case "response": {
        const entry = this.#pendingRequests.get(id);
        // Only the connection the request was sent to may answer it.
        if (!entry || entry.connection !== connection) {
          this.#log(
            LOG_LEVELS.WARN,
            "Received response for unknown/expired request:",
            id
          );
          return;
        }
        let controller = null;
        let response;
        try {
          // `headers` is an object from agents up to 0.1.0 and a list of
          // [name, value] pairs from later ones (keeps repeated headers such
          // as Set-Cookie apart); `Headers` accepts both.
          const headers = new Headers(payload.headers || {});
          const stream = payload.body
            ? new ReadableStream({
                start(c) {
                  controller = c;
                },
              })
            : null;
          const init = { status: payload.status, headers };
          try {
            response = new Response(stream, {
              ...init,
              statusText: payload.statusText,
            });
          } catch {
            // A statusText `Response` refuses (not Latin-1, multi-line).
            response = new Response(stream, init);
          }
        } catch (error) {
          this.#pendingRequests.delete(id);
          entry.detach();
          entry.reject(
            new Error("Agent sent a response that could not be used", {
              cause: error,
            })
          );
          return;
        }
        if (payload.body) {
          entry.bodyController = controller;
          entry.resolve(response);
          record.send({ kind: "response:body?", id });
        } else {
          entry.resolve(response);
          // No body means the request/response cycle is already complete.
          record.lastUsedAt = Date.now();
          this.#pendingRequests.delete(id);
          entry.detach();
        }
        break;
      }
      case "response:body": {
        const entry = this.#pendingRequests.get(id);
        if (!entry || entry.connection !== connection || !entry.bodyController) {
          this.#log(
            LOG_LEVELS.WARN,
            "Received response:body for unknown/non-streaming request:",
            id
          );
          return;
        }
        try {
          const bytes =
            payload.bodyKind === "base64"
              ? base64ToBytes(payload.body)
              : payload.body;
          entry.bodyController.enqueue(bytes);
        } catch (error) {
          this.#logError("Error enqueuing response body chunk:", error);
        }
        break;
      }
      case "response:body:end": {
        const entry = this.#pendingRequests.get(id);
        if (!entry || entry.connection !== connection || !entry.bodyController) {
          this.#log(
            LOG_LEVELS.WARN,
            "Received response:body:end for unknown/non-streaming request:",
            id
          );
          return;
        }
        try {
          entry.bodyController.close();
        } catch (error) {
          this.#logError("Error closing response body stream:", error);
        }
        // The body finished draining: the cycle is now complete.
        record.lastUsedAt = Date.now();
        this.#pendingRequests.delete(id);
        entry.detach();
        break;
      }
      case "response:body:error": {
        const entry = this.#pendingRequests.get(id);
        if (!entry || entry.connection !== connection || !entry.bodyController) {
          return;
        }
        this.#pendingRequests.delete(id);
        entry.detach();
        entry.bodyController.error(new Error("Agent's response body failed"));
        break;
      }
      default:
        this.#log(LOG_LEVELS.DEBUG, "Unhandled message kind from agent:", kind);
    }
  }

  /**
   * @param {Request | string} request
   * @param {RequestInit} [options]
   * @param {any} [moreOptions]
   * @returns {Promise<Response>}
   */
  unBoundFetch(request, options = {}, moreOptions = {}) {
    this.#log(
      LOG_LEVELS.DEBUG,
      "unBoundFetch called with request:",
      request?.url
    );
    let req;
    let opts;
    if (!(request instanceof Request)) {
      if (typeof request !== "string") {
        throw new Error("req must be a string or Request");
      }
      req = new Request(request, options);
      opts = moreOptions;
    } else {
      req = request;
      opts = { options, ...moreOptions };
    }
    // Manual executor rather than Promise.withResolvers() (see AGENTS.md).
    let resolve, reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.commit(req, opts, resolve, reject);
    return promise;
  }

  /**
   * @returns {(request: Request | string, options?: RequestInit, moreOptions?: any) => Promise<Response>}
   */
  get fetch() {
    return this.#boundFetch;
  }

  /**
   * @returns {boolean}
   */
  get listening() {
    return this.#listening;
  }

  /**
   * Select a connection according to the current strategy, preferring
   * whichever bookkeeping timestamp the strategy needs.
   * @param {"connectedAt" | "lastUsedAt"} field
   * @param {import('./types/types.d.ts').Connection[]} connections
   * @returns {import('./types/types.d.ts').Connection | null}
   */
  #pickByTimestamp(field, connections) {
    let best = null;
    let bestTime = -Infinity;
    for (const connection of connections) {
      const record = this.#agents.get(connection);
      const time = record?.[field];
      if (typeof time === "number" && time > bestTime) {
        bestTime = time;
        best = connection;
      }
    }
    return best;
  }

  /**
   * @param {Request} request
   * @param {any} options
   * @param {(value: Response) => void} resolve
   * @param {(reason: any) => void} reject
   */
  commit(request, options, resolve, reject) {
    const id = randId("req-");
    const signal = request.signal;
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    // Only connections that completed the handshake are candidates.
    const connections = this.#connections.filter(
      (candidate) => this.#agents.get(candidate)?.authenticated
    );
    if (connections.length === 0) {
      this.#log(LOG_LEVELS.DEBUG, "No agents available, using default handler");
      try {
        resolve(this.#defaultHandler(request));
      } catch (error) {
        reject(error);
      }
      return;
    }

    let connection;
    switch (this.#strategy) {
      case "first":
        connection = connections[0];
        break;
      case "last":
        connection = connections[connections.length - 1];
        break;
      case "random":
        connection = connections[Math.floor(Math.random() * connections.length)];
        break;
      case "round-robin":
        connection = connections[this.#currentIndex % connections.length];
        this.#currentIndex = (this.#currentIndex + 1) % connections.length;
        break;
      case "last-used":
        // Falls back to the first connection if no agent has completed a
        // request/response cycle yet.
        connection = this.#pickByTimestamp("lastUsedAt", connections) ?? connections[0];
        break;
      case "most-recent":
        connection = this.#pickByTimestamp("connectedAt", connections) ?? connections[0];
        break;
      default:
        reject(new Error(`Invalid strategy: ${this.#strategy}`));
        return;
    }

    const record = this.#agents.get(connection);
    if (!record) {
      reject(new Error("Selected agent connection is no longer registered"));
      return;
    }

    const entry = {
      resolve,
      reject,
      connection,
      bodyController: null,
      detach: () => {},
    };
    this.#pendingRequests.set(id, entry);

    // Cancellation: when the request's signal aborts, stop waiting, fail the
    // response body if it is already streaming, and tell the agent.
    if (signal) {
      const onAbort = () => {
        if (this.#pendingRequests.get(id) !== entry) return;
        this.#pendingRequests.delete(id);
        try {
          entry.bodyController?.error(signal.reason);
        } catch {}
        reject(signal.reason);
        try {
          record.send({ kind: "request:abort", id });
        } catch {}
      };
      signal.addEventListener("abort", onAbort, { once: true });
      entry.detach = () => signal.removeEventListener("abort", onAbort);
    }

    const headers = {};
    for (const [key, value] of request.headers.entries()) {
      headers[key] = value;
    }

    /** @param {ReadableStream | null} body */
    const sendRequest = (body) => {
      record.send({
        kind: "request",
        id,
        payload: {
          url: request.url,
          method: request.method,
          headers,
          body: body !== null,
        },
      });
      if (body) {
        this.#streamRequestBody(body, id, record.send, connection);
      }
    };

    if (request.body !== undefined) {
      sendRequest(request.body);
    } else if (request.method === "GET" || request.method === "HEAD") {
      sendRequest(null);
    } else {
      // Firefox has no `Request#body`, so the only way to learn whether there
      // is a body is to read all of it first.
      request.arrayBuffer().then(
        (bytes) => {
          // Cancelled, or the agent went away, in the meantime.
          if (this.#pendingRequests.get(id) !== entry) return;
          sendRequest(bytes.byteLength > 0 ? new Blob([bytes]).stream() : null);
        }
      ).catch((error) => {
        if (this.#pendingRequests.get(id) !== entry) return;
        this.#pendingRequests.delete(id);
        entry.detach();
        reject(error);
      });
    }
  }

  /**
   * @param {ReadableStream} body
   * @param {string} id
   * @param {(message: any) => void} send
   * @param {import('./types/types.d.ts').Connection} connection
   */
  async #streamRequestBody(body, id, send, connection) {
    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          send({ kind: "request:body:end", id });
          break;
        }
        send({
          kind: "request:body",
          id,
          payload: { body: bytesToBase64(value), bodyKind: "base64" },
        });
        // Backpressure: wait if the WebSocket's outgoing buffer is full,
        // mirroring the same pattern used for response bodies in agent.mjs.
        while (connection.bufferedAmount > 1024 * 64) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
    } catch (error) {
      this.#logError("Error streaming request body:", error);
      // The reason can be anything, and the connection may be gone: neither
      // may become an unhandled rejection.
      try {
        send({
          kind: "request:body:error",
          id,
          error: String(error?.message ?? error),
        });
      } catch {}
    } finally {
      reader.releaseLock();
    }
  }
};

export { Server, LOG_LEVELS };
export default Server;
