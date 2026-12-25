// `ws` under the `node` condition, the platform WebSocket elsewhere (see package.json "imports").
import WebSocket from "#websocket";
// Real `node:events` under Node/Deno; a tiny emitter elsewhere (see package.json "imports").
import EventEmitter from "#events";
import {
  bytesToBase64,
  base64ToBytes,
  doConnection,
  randId,
  supportsRequestStreams,
} from "./util/index.mjs";

/** @type {import('./types/types.d.ts').LOG_LEVELS} */
const LOG_LEVELS = {
  NONE: 0,
  ERROR: 1,
  WARN: 2,
  INFO: 3,
  DEBUG: 4,
};

const ignore = () => {};

/**
 * @class
 * @implements {import('./types/types.d.ts').Agent}
 */
const Agent = class extends EventEmitter {
  /** @type {Promise<import('./types/types.d.ts').Connection> | null} */
  #connection = null;
  /** @type {string | null} */
  #id = null;
  /** @type {(data: any) => void} */
  #send = null;
  /** @type {AsyncGenerator<any, void, unknown>} */
  #recieve = null;
  /** @type {number | undefined} */
  #reconnect = undefined;
  /** @type {(handler: (request: Request, options: { id: string }) => Promise<Response>) => void} */
  #boundServe = (handler) => {};
  /** @type {number} */
  #log = 0;
  /** @type {() => Response} */
  #abort = () => {};
  /** @type {(request: Request, options: { id: string }) => Promise<Response>} */
  #handler = () => new Response("empty responder", { status: 500 });
  /** @type {((request: Request) => Request | Promise<Request>) | null} */
  #onRequest = null;
  /** @type {((request: Request, response: Response) => Response | Promise<Response>) | null} */
  #onResponse = null;

  /** @type {((address: string) => Promise<import('./types/types.d.ts').Connection>) | null} */
  #transportFactory = null;
  /** Set by `close()`: no reconnecting after that. @type {boolean} */
  #closed = false;
  /**
   * Gives up on the connection attempt (or reconnect delay) in progress and
   * rejects its promise; `null` once a connection is established.
   * @type {(() => void) | null}
   */
  #cancelPending = null;

  /**
   * @param {string} address
   * @param {import('./types/types.d.ts').AgentOptions} options
   */
  constructor(
    address,
    { reconnect, log, abort, secret, onRequest, onResponse, transport } = {
      reconnect: undefined,
      log: 0,
      abort: () => new Response("aborted", { status: 500 }),
      secret: undefined,
      onRequest: null,
      onResponse: null,
      transport: undefined,
    }
  ) {
    super();
    this.#log = log;
    this.#reconnect = reconnect;
    this.#id = randId("agent-");
    this.#abort = abort;
    this.#onRequest = onRequest || null;
    this.#onResponse = onResponse || null;
    this.#transportFactory = transport || null;
    if (this.#log > LOG_LEVELS.WARN) {
      console.log("AgentID", this.#id);
    }
    this.#connection = this.createConnection(address, secret);
    this.#boundServe = this.unboundServe.bind(this);
  }

  /**
   * Report an error on the "error" event. Unlike a bare `emit("error")`, this
   * does not throw when nobody is listening: a refused connection or a
   * failing handler must not take the process down.
   * @param {string} label
   * @param {unknown} error
   */
  #reportError(label, error) {
    if (this.#log >= LOG_LEVELS.ERROR) {
      console.error(label, error);
    }
    if (this.listenerCount("error") > 0) {
      this.emit("error", error);
    }
  }

  /**
   * Runs the dialback wire-protocol handshake (send the `"agent"` message)
   * and starts the message-dispatch loop against an already-connected
   * `Connection`, then resolves `success` with it. Shared by both the
   * default `WebSocket` path and the pluggable `transport` path in
   * `createConnection()` below, so the two stay behaviorally identical past
   * the point where a `Connection` exists.
   * @param {import('./types/types.d.ts').Connection} connection
   * @param {string | undefined} secret
   * @param {(connection: import('./types/types.d.ts').Connection) => void} success
   */
  #runHandshake(connection, secret, success) {
    const [send, recieve] = doConnection(connection);
    send({
      kind: "agent",
      secret,
      agent: this.#id,
    });
    this.#send = send;
    this.#recieve = recieve;
    // Request-body writers, keyed by request id, for requests whose
    // body hasn't finished streaming in yet.
    //
    // NOTE: this used to open a *second*, per-request-scoped
    // `doConnection(connection, {filter, transform})` channel (its own
    // extra "message" listener) the moment a "request" message was
    // handled, and consume "request:body"/"request:body:end" there
    // instead of in this loop. That has a real race: the server can
    // send "request:body" chunks fast enough (e.g. over a same-process
    // loopback connection where the incoming body is already buffered)
    // that they arrive and fire before the per-request listener has
    // been registered. Since only the *outer* (unfiltered) listener
    // exists at that point, and this loop below ignores anything that
    // isn't `kind === "request"`, those early chunks were silently
    // dropped forever, truncating the reconstructed request body. Using
    // a single loop with id-keyed lookups (like the server side) avoids
    // the window entirely: every message is seen by exactly one
    // listener, in arrival order, regardless of timing.
    const requestBodyWriters = new Map();
    // Where a Request cannot take a stream as its body (Firefox), a request
    // with a body waits here, keyed by id, until the whole body has arrived.
    const streamsRequestBodies = supportsRequestStreams();
    const collectedRequests = new Map();
    // For telling the server about a failure: the connection itself may be
    // what failed, and then there is nobody left to tell.
    const trySend = (message) => {
      try {
        send(message);
      } catch {}
    };
    const sendFailure = (id) =>
      trySend({
        kind: "response",
        id,
        payload: {
          headers: {},
          statusText: "Internal Server Error",
          status: 500,
          body: false,
        },
      });
    // One AbortController per request in flight, aborted when the server
    // sends "request:abort" (its caller cancelled the request).
    const requestAborters = new Map();
    // Something about request `id` failed: a message that cannot be used, or an
    // `onRequest` that throws. That ends this request only.
    const failRequest = (kind, id, err) => {
      const writer = requestBodyWriters.get(id);
      requestBodyWriters.delete(id);
      writer?.abort(err).catch(ignore);
      collectedRequests.delete(id);
      const aborted = requestAborters.get(id)?.signal.aborted;
      // With a writer the handler is already running: its body has just
      // failed, and it answers the request itself.
      if (kind === "request" || !writer) {
        requestAborters.delete(id);
        // After an abort nobody is waiting, and the failure is expected.
        if (aborted) return;
        sendFailure(id);
      }
      this.#reportError("Request error:", err);
    };
    const handleRequest = async (id, request, aborter) => {
      let response;
      if (this.#onRequest) {
        request = (await this.#onRequest(request)) || request;
      }
      try {
        // The handler may return a Response or a Promise of one.
        response = Promise.resolve(
          this.#handler(request, {
            id,
            proxy: { agentId: this.#id, requestId: id },
            state: new Map(),
          })
        );
      } catch (err) {
        this.#reportError("Handler error:", err);
        response = Promise.resolve(
          new Response("Internal Server Error", { status: 500 })
        );
      }
      response.then(
        async (response = new Response(null, { status: 500 })) => {
          if (this.#onResponse) {
            response =
              (await this.#onResponse(request, response)) || response;
          }
          if (aborter.signal.aborted) {
            // Nobody is waiting for this response any more.
            requestAborters.delete(id);
            response.body?.cancel().catch(() => {});
            return;
          }
          send({
            kind: "response",
            id,
            payload: {
              // A list of [name, value] pairs, not an object: an object
              // keeps only the last of several Set-Cookie headers.
              headers: [...response.headers],
              statusText: response.statusText,
              status: response.status,
              body: !!response.body,
            },
          });
          if (!response.body) {
            requestAborters.delete(id);
          }
          if (response.body) {
            setTimeout(async () => {
              let reader;
              // Stops the source at once, also while a read is waiting for it.
              const cancel = () => reader?.cancel().catch(ignore);
              try {
                reader = response.body.getReader();
                aborter.signal.addEventListener("abort", cancel);
                if (aborter.signal.aborted) return cancel();
                let { value, done } = await reader.read();
                while (!done && !aborter.signal.aborted) {
                  send({
                    kind: "response:body",
                    id,
                    payload: {
                      body: bytesToBase64(value),
                      bodyKind: "base64",
                    },
                  });
                  // Backpressure: wait if WebSocket buffer is full
                  while (
                    connection.bufferedAmount > 1024 * 64 &&
                    !aborter.signal.aborted
                  ) {
                    await new Promise((r) => setTimeout(r, 10));
                  }
                  ({ value, done } = await reader.read());
                }
                if (aborter.signal.aborted) return;
                send({ kind: "response:body:end", id });
              } catch (err) {
                cancel();
                // The body failed part way. After an abort that is
                // expected (the handler's own fetch was cancelled too).
                if (aborter.signal.aborted) return;
                trySend({ kind: "response:body:error", id });
                this.#reportError("Response body error:", err);
              } finally {
                aborter.signal.removeEventListener("abort", cancel);
                requestAborters.delete(id);
              }
            });
          }
        }
      ).catch((err) => {
        requestAborters.delete(id);
        if (aborter.signal.aborted) return;
        // The error's own message stays here (log and "error" event);
        // it is not sent to the client, and it may not be a valid
        // status text anyway.
        sendFailure(id);
        this.#reportError("Response error:", err);
      });
    };
    // Not async, so that messages take effect in the order they arrive.
    const handleMessage = (message) => {
      let { kind, id, payload } = message;
      let body = null;
      if (!streamsRequestBodies) {
        if (kind === "request" && payload.body) {
          collectedRequests.set(id, { payload, chunks: [] });
          return;
        }
        const collected = collectedRequests.get(id);
        if (collected && kind === "request:body") {
          collected.chunks.push(
            payload.bodyKind === "base64"
              ? base64ToBytes(payload.body)
              : payload.body
          );
          return;
        }
        if (collected) {
          collectedRequests.delete(id);
          if (kind === "request:body:error") {
            sendFailure(id);
            return;
          }
          if (kind === "request:body:end" || kind === "request:end") {
            // Complete: handle it now, as a request with a whole body.
            kind = "request";
            payload = collected.payload;
            body = new Blob(collected.chunks);
          }
        }
      }
      if (kind === "request") {
        if (payload.body && !body) {
          const stream = new TransformStream();
          body = stream.readable;
          requestBodyWriters.set(id, stream.writable.getWriter());
        }
        const aborter = new AbortController();
        requestAborters.set(id, aborter);
        const request = new Request(payload.url, {
          method: payload.method,
          headers: payload.headers,
          body: body,
          duplex: "half",
          signal: aborter.signal,
        });
        // Not awaited: an `onRequest` that reads the body needs the messages
        // that come after this one, and a slow one must not hold up others.
        handleRequest(id, request, aborter).catch((err) =>
          failRequest(kind, id, err)
        );
      } else if (kind === "request:abort") {
        const aborter = requestAborters.get(id);
        aborter?.abort();
        const writer = requestBodyWriters.get(id);
        requestBodyWriters.delete(id);
        writer?.abort(aborter?.signal.reason).catch(ignore);
      } else if (kind === "request:body") {
        const writer = requestBodyWriters.get(id);
        // Rejects when the handler cancels the body, or the request is
        // aborted with chunks still unread. Both are normal.
        writer
          ?.write(
            payload.bodyKind === "base64"
              ? base64ToBytes(payload.body)
              : payload.body
          )
          .catch(ignore);
      } else if (kind === "request:body:end" || kind === "request:end") {
        const writer = requestBodyWriters.get(id);
        writer?.close().catch(ignore);
        requestBodyWriters.delete(id);
      } else if (kind === "request:body:error") {
        const writer = requestBodyWriters.get(id);
        requestBodyWriters.delete(id);
        writer?.abort(new Error("Request body failed")).catch(ignore);
      }
    };
    // When the connection is gone nobody is waiting for any of its requests.
    // Deferred, so that messages that arrived before the close come first.
    connection.addEventListener("close", () => {
      setTimeout(() => {
        for (const aborter of requestAborters.values()) aborter.abort();
        for (const [id, writer] of requestBodyWriters) {
          writer.abort(requestAborters.get(id)?.signal.reason).catch(ignore);
        }
        requestBodyWriters.clear();
        collectedRequests.clear();
      });
    });
    setTimeout(async () => {
      for await (const message of this.#recieve) {
        try {
          handleMessage(message);
        } catch (err) {
          failRequest(message.kind, message.id, err);
        }
      }
    });
    this.#cancelPending = null;
    success(connection);
  }

  /**
   * @param {string} address
   * @param {string | undefined} secret
   * @returns {Promise<import('./types/types.d.ts').Connection>}
   */
  createConnection(address, secret) {
    const promise = new Promise((success, failure) => {
      // Whether this attempt got as far as an open connection.
      let established = false;
      const closedError = () => new Error("Agent closed before connecting");

      // Wait `reconnect` ms, then try again. Returns a promise for the next
      // connection, which `close()` can cancel.
      const retryLater = () => {
        const retry = new Promise((success, failure) => {
          const timer = setTimeout(() => {
            success(this.createConnection(address, secret));
          }, this.#reconnect);
          this.#cancelPending = () => {
            clearTimeout(timer);
            failure(closedError());
          };
        });
        retry.catch(() => {});
        return retry;
      };

      // The attempt ended without ever opening: retry if `reconnect` is
      // set, otherwise reject `connection` instead of leaving it pending.
      const failed = (error) => {
        if (this.#closed) {
          failure(closedError());
        } else if (this.#reconnect !== undefined) {
          success(retryLater());
        } else {
          failure(error);
        }
      };

      const closer = () => {
        if (!established) {
          failed(new Error(`Could not connect to ${address}`));
          return;
        }
        if (this.#closed || this.#reconnect === undefined) {
          return;
        }
        if (this.#log > LOG_LEVELS.WARN) {
          console.log(`reconnecting in ${this.#reconnect} ms`);
        }
        this.#connection = retryLater();
      };

      // Pluggable transport: when provided, used instead of `new
      // WebSocket(address)` below. The factory does its own connecting
      // (e.g. `VirtualNetwork#connect()` plus an identity handshake, see
      // `transports/browsermesh.mjs`) and resolves with an
      // already-connected `Connection` -- there's no separate "open" event
      // to wait for, so the handshake runs as soon as the factory's promise
      // resolves.
      if (this.#transportFactory) {
        let cancelled = false;
        this.#cancelPending = () => {
          cancelled = true;
          failure(closedError());
        };
        Promise.resolve()
          .then(() => this.#transportFactory(address))
          .then(
            (connection) => {
              if (cancelled) {
                connection.close?.();
                return;
              }
              // As for the WebSocket below: an "error" nobody listens for is
              // thrown (a peer that sends a bad frame or stops reading).
              connection.on?.("error", (error) =>
                this.#reportError("Connection error:", error)
              );
              try {
                this.#runHandshake(connection, secret, success);
              } catch (error) {
                this.#reportError("Transport connection error:", error);
                failed(error);
                return;
              }
              established = true;
              connection.on?.("close", closer);
            },
            (error) => {
              if (cancelled) return;
              this.#reportError("Transport connection error:", error);
              failed(error);
            }
          );
        return;
      }

      const connection = new WebSocket(address);
      this.#cancelPending = () => {
        try {
          connection.close();
        } catch {}
        failure(closedError());
      };
      // addEventListener exists on both `ws` and the platform WebSocket.
      connection.addEventListener("open", () => {
        established = true;
        this.#runHandshake(connection, secret, success);
      });
      // Without an "error" listener `ws` throws the error as an uncaught
      // exception (a refused connection, a server that went away). A
      // "close" always follows, which is where retrying happens.
      connection.addEventListener("error", (event) => {
        this.#reportError(
          "Connection error:",
          event?.error ?? new Error(event?.message || "WebSocket error")
        );
      });
      connection.addEventListener("close", closer);
    });
    // `connection` can now reject (failed first connection without
    // `reconnect`, or `close()` while connecting); that must not count as an
    // unhandled rejection when nobody awaits it.
    promise.catch(() => {});
    return promise;
  }

  /**
   * @returns {Promise<import('./types/types.d.ts').Connection>}
   */
  get connection() {
    return this.#connection;
  }

  /**
   * @param {(request: Request, options: { id: string }) => Promise<Response>} handler
   */
  unboundServe(handler) {
    this.#handler = handler;
  }

  /**
   * @returns {(handler: (request: Request, options: { id: string }) => Promise<Response>) => void}
   */
  get serve() {
    return this.#boundServe;
  }

  /**
   * Close the WebSocket connection and emit a 'close' event
   */
  async close() {
    const pending = this.#connection;
    if (!pending) return;
    this.#connection = null;
    // Stops reconnecting, and stops waiting on an attempt still in progress
    // (so this settles even if the server was never reachable).
    this.#closed = true;
    this.#cancelPending?.();
    this.#cancelPending = null;
    let connection;
    try {
      connection = await pending;
    } catch {}
    connection?.close();
    this.emit("close");
  }

  async [Symbol.asyncDispose]() {
    await this.close();
  }
};

/**
 * @param {Request} req
 * @returns {Response}
 */
const upgradeWebSocket = (req) => {
  const response = new Response(null, { websocket: true });
  return response;
};

export { Agent, upgradeWebSocket, LOG_LEVELS };

export default Agent;
