// Type definitions for dialback

export type ServerStrategy =
  | "first"
  | "last-used"
  | "random"
  | "round-robin"
  | "most-recent"
  | "last";

export interface ServerOptions {
  strategy?: ServerStrategy;
  secret?: string;
  /**
   * Without `secret`, the server has nothing to validate an agent
   * handshake against and would accept any agent with zero verification.
   * That must be opted into explicitly — the constructor throws if
   * neither `secret` nor this flag is provided.
   */
  allowUnauthenticatedAgents?: boolean;
  log?: number;
  /**
   * With a `secret`: how long (ms) a registered connection may take to
   * complete the agent handshake before it is closed. Default `10000`;
   * `0` disables the timeout. A connection is never routed requests before
   * its handshake completes, whatever this is set to.
   */
  handshakeTimeout?: number;
}

/** Second argument passed to the handler given to `Agent#serve()`. */
export interface AgentRequestContext {
  /** The request id (same as `proxy.requestId`). */
  id: string;
  proxy: { agentId: string; requestId: string };
  /** A fresh, empty `Map` for each request. */
  state: Map<any, any>;
}

export type AgentHandler = (
  request: Request,
  context: AgentRequestContext
) => Response | Promise<Response>;

export interface AgentOptions {
  reconnect?: number;
  log?: number;
  /** Accepted, but not called by the current implementation. */
  abort?: () => Response | Promise<Response>;
  secret?: string;
  /** Runs before the handler; may return a replacement `Request`. */
  onRequest?: (request: Request) => Request | void | Promise<Request | void>;
  /** Runs after the handler; may return a replacement `Response`. */
  onResponse?: (
    request: Request,
    response: Response
  ) => Response | void | Promise<Response | void>;
  /**
   * Pluggable connection factory, used instead of `new WebSocket(address)`
   * when provided. Must resolve with an already-connected `Connection` --
   * any additional handshake the transport needs (e.g. an identity
   * challenge/response) should happen before this promise resolves. See
   * `dialback/browsermesh`'s `createBrowsermeshTransport()` for a concrete
   * implementation.
   */
  transport?: (address: string) => Promise<Connection>;
}

export interface Connection {
  send: (data: any) => void;
  addEventListener: (event: string, callback: (event: any) => void) => void;
  close: () => void;
  /**
   * `agent.mjs` and `server.mjs` also use a second, EventEmitter-style API
   * on top of the DOM-style one above (`.on("open"|"close", cb)`) and poll
   * `.bufferedAmount` for backpressure. The `ws` package's `WebSocket`
   * satisfies both simultaneously, which is why the existing code works
   * against it unmodified; any custom `Connection` (e.g. a `transport`
   * option's return value) needs to satisfy this same dual shape, not just
   * the narrower shape above. Declared optional here rather than folded
   * into the required shape, since not every caller passing a `Connection`
   * (e.g. into `Server#addConnection`) needs `"open"`/reconnect semantics.
   */
  on?: (event: string, callback: (...args: any[]) => void) => void;
  bufferedAmount?: number;
}

export interface ConnectionOptions {
  filter?: (data: any) => boolean;
  transform?: (data: any) => any;
  showSent?: boolean;
  showFiltered?: boolean;
  showRecieved?: boolean;
}

export type BufferOverRunStrategy = "error" | "drop" | "shift" | "die";

export interface InvertedAsyncIteratorOptions {
  bufferSize?: number;
  bufferOverrunStrategy?: BufferOverRunStrategy;
}

/**
 * `Server`/`Agent` are real, constructable classes at runtime
 * (`const Server = class { ... }` in server.mjs/agent.mjs, `new
 * Server(...)`/`new Agent(...)` -- confirmed by reading both files
 * directly), not plain interfaces -- declared as `declare class` here so
 * `new Server(...)` actually type-checks for consumers (previously
 * declared as bare `interface`s with no construct signature, which made
 * TypeScript reject `new Server(...)` with "only refers to a type, but is
 * being used as a value here"). `createServer`/`createAgent` factory
 * functions, previously declared below, were removed -- they don't exist
 * anywhere in the real runtime code (`index.mjs` only ever exports
 * `Server`/`Agent` directly), so they were phantom declarations.
 */
export declare class Server {
  constructor(
    defaultHandler?: (request: Request) => Response | Promise<Response>,
    options?: ServerOptions
  );
  addConnection(connection: Connection): Promise<Connection>;
  removeConnection(connection: Connection): void;
  removeConnectionById(id: string): void;
  removeConnectionByIndex(index: number): void;
  getConnectionById(id: string): Connection | undefined;
  getConnectionByIndex(index: number): Connection | undefined;
  setStrategy(newStrategy: ServerStrategy): void;
  strategy: ServerStrategy;
  listen(port: number): Promise<void>;
  close(): Promise<void>;
  readonly listening: boolean;
  fetch(
    request: Request | string,
    options?: RequestInit,
    moreOptions?: any
  ): Promise<Response>;
}

export declare class Agent {
  constructor(address: string, options?: AgentOptions);
  /**
   * Resolves once connected and the handshake message is sent (the server
   * does not acknowledge it). Rejects if the first connection fails and
   * `reconnect` is not set, or if `close()` is called first. `null` after
   * `close()`.
   */
  readonly connection: Promise<Connection> | null;
  serve(handler: AgentHandler): void;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
  /**
   * `Agent` is an event emitter (`node:events` under Node and Deno).
   * `"error"`: a connection, transport or handler error. `"close"`: after
   * `close()`.
   */
  on(event: "error", listener: (error: unknown) => void): this;
  on(event: "close", listener: () => void): this;
  on(event: string, listener: (...args: any[]) => void): this;
  once(event: string, listener: (...args: any[]) => void): this;
  off(event: string, listener: (...args: any[]) => void): this;
  addListener(event: string, listener: (...args: any[]) => void): this;
  removeListener(event: string, listener: (...args: any[]) => void): this;
  removeAllListeners(event?: string): this;
  listenerCount(event: string): number;
  emit(event: string, ...args: any[]): boolean;
}

// The two types below describe values that are not exported from the package
// root (`LOG_LEVELS` is exported by the `./server` and `./agent` subpaths
// only). They are types here, used by the JSDoc in the source files.
export type bufferOverRunStrategies = {
  ERROR: "error";
  DROP: "drop";
  SHIFT: "shift";
  DIE: "die";
};
export type LOG_LEVELS = {
  NONE: 0;
  ERROR: 1;
  WARN: 2;
  INFO: 3;
  DEBUG: 4;
};
