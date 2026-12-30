// Regression tests for the December 2026 audit fixes: handshake gating,
// connection error handling, malformed frames, repeated response headers,
// handler failures, close()/reconnect, listen() errors and cancellation.
import { test } from "node:test";
import assert from "node:assert";
import net from "node:net";
import http from "node:http";
import { EventEmitter } from "node:events";
import { Agent, Server } from "../index.mjs";

class MockConnection {
  constructor() {
    this.listeners = new Map();
    this.closed = false;
    this.bufferedAmount = 0;
    this.sent = [];
  }
  addEventListener(event, callback) {
    if (!this.listeners.has(event)) this.listeners.set(event, []);
    this.listeners.get(event).push(callback);
  }
  send(data) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  get sentMessages() {
    return this.sent.map((raw) => JSON.parse(raw));
  }
}

const deliverRaw = (connection, data) => {
  for (const callback of connection.listeners.get("message") ?? []) {
    callback({ data });
  }
};
const deliver = (connection, message) =>
  deliverRaw(connection, JSON.stringify(message));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const flush = () => sleep(0);

const until = async (check, what, timeoutMs = 5000) => {
  const start = Date.now();
  while (true) {
    if (await check()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out: ${what}`);
    await sleep(20);
  }
};

const within = (promise, ms, what) =>
  Promise.race([
    promise,
    sleep(ms).then(() => {
      throw new Error(`still pending after ${ms} ms: ${what}`);
    }),
  ]);

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

/**
 * Let `server` listen on a free port, and return the port. Between the look for
 * a free port and `listen()` another process, or an outgoing connection, can
 * take it: then try another one.
 */
const listenOnFreePort = async (server, pick = freePort) => {
  for (let attempt = 1; ; attempt++) {
    const port = await pick();
    try {
      await server.listen(port);
      return port;
    } catch (error) {
      if (error.code !== "EADDRINUSE" || attempt === 20) throw error;
    }
  }
};

const none = () => new Response("no agent", { status: 503 });
const textOf = async (server, url = "http://test.local/") =>
  (await server.fetch(url)).text();

test("handshake gating", async (t) => {
  await t.test("a connection that has not completed the handshake is not routed requests", async () => {
    const server = new Server(none, { secret: "correct-secret" });
    const silent = new MockConnection();
    await server.addConnection(silent);

    const response = await within(
      server.fetch(new Request("http://test.local/", { headers: { authorization: "Bearer user-token" } })),
      1000,
      "fetch with only an unauthenticated connection"
    );
    assert.strictEqual(response.status, 503);
    assert.deepStrictEqual(silent.sentMessages, []);
    await server.close();
  });

  await t.test("an unauthenticated connection does not displace an authenticated agent", async () => {
    for (const strategy of ["first", "last", "random", "round-robin", "last-used", "most-recent"]) {
      const server = new Server(none, { secret: "correct-secret", strategy });
      const agent = new MockConnection();
      await server.addConnection(agent);
      deliver(agent, { kind: "agent", agent: "agent-a", secret: "correct-secret" });
      await flush();
      await sleep(2);
      const silent = new MockConnection();
      await server.addConnection(silent);

      for (let i = 0; i < 4; i++) server.fetch("http://test.local/").catch(() => {});
      assert.strictEqual(agent.sentMessages.filter((m) => m.kind === "request").length, 4, strategy);
      assert.deepStrictEqual(silent.sentMessages, [], strategy);
      await server.close();
    }
  });

  await t.test("messages other than the handshake are ignored before it completes", async () => {
    const server = new Server(none, { secret: "correct-secret" });
    const agent = new MockConnection();
    const silent = new MockConnection();
    await server.addConnection(agent);
    await server.addConnection(silent);
    deliver(agent, { kind: "agent", agent: "agent-a", secret: "correct-secret" });
    await flush();

    let settled = false;
    const pending = server.fetch("http://test.local/");
    pending.then(() => (settled = true), () => (settled = true));
    const { id } = agent.sentMessages.find((m) => m.kind === "request");
    deliver(silent, { kind: "response", id, payload: { status: 418, headers: {}, body: false } });
    await flush();
    assert.strictEqual(settled, false);

    deliver(agent, { kind: "response", id, payload: { status: 200, headers: {}, body: false } });
    assert.strictEqual((await pending).status, 200);
    await server.close();
  });

  await t.test("a response is only accepted from the connection the request was sent to", async () => {
    const server = new Server(none, { secret: "correct-secret", strategy: "first" });
    const a = new MockConnection();
    const b = new MockConnection();
    await server.addConnection(a);
    await server.addConnection(b);
    deliver(a, { kind: "agent", agent: "agent-a", secret: "correct-secret" });
    deliver(b, { kind: "agent", agent: "agent-b", secret: "correct-secret" });
    await flush();

    let settled = false;
    const pending = server.fetch("http://test.local/");
    pending.then(() => (settled = true), () => (settled = true));
    const { id } = a.sentMessages.find((m) => m.kind === "request");
    deliver(b, { kind: "response", id, payload: { status: 418, headers: {}, body: false } });
    await flush();
    assert.strictEqual(settled, false);
    deliver(a, { kind: "response", id, payload: { status: 204, headers: {}, body: false } });
    assert.strictEqual((await pending).status, 204);
    await server.close();
  });

  await t.test("a connection that never completes the handshake is closed after handshakeTimeout", async () => {
    const server = new Server(none, { secret: "correct-secret", handshakeTimeout: 30 });
    const silent = new MockConnection();
    const agent = new MockConnection();
    await server.addConnection(silent);
    await server.addConnection(agent);
    deliver(agent, { kind: "agent", agent: "agent-a", secret: "correct-secret" });
    await until(() => silent.closed, "silent connection closed");
    assert.strictEqual(server.getConnectionByIndex(0), agent);
    assert.strictEqual(server.getConnectionByIndex(1), undefined);
    assert.strictEqual(agent.closed, false);
    await server.close();
  });

  await t.test("allowUnauthenticatedAgents (no secret) still routes without a handshake", async () => {
    const server = new Server(none, { allowUnauthenticatedAgents: true });
    const raw = new MockConnection();
    await server.addConnection(raw);
    server.fetch("http://test.local/").catch(() => {});
    assert.strictEqual(raw.sentMessages[0].kind, "request");
    await server.close();
  });
});

test("malformed frames from a peer", async (t) => {
  await t.test("a frame that is not JSON is ignored", async () => {
    const server = new Server(none, { secret: "s" });
    const connection = new MockConnection();
    await server.addConnection(connection);
    assert.doesNotThrow(() => deliverRaw(connection, "not json"));
    assert.doesNotThrow(() => deliverRaw(connection, "null"));
    assert.doesNotThrow(() => deliverRaw(connection, "42"));
    await flush();
    // The connection still works afterwards.
    deliver(connection, { kind: "agent", agent: "agent-a", secret: "s" });
    await flush();
    assert.strictEqual(server.getConnectionById("agent-a"), connection);
    await server.close();
  });

  await t.test("a response the server cannot build fails that request only", async () => {
    const server = new Server(none, { secret: "s" });
    const connection = new MockConnection();
    await server.addConnection(connection);
    deliver(connection, { kind: "agent", agent: "agent-a", secret: "s" });
    await flush();

    const first = server.fetch("http://test.local/1");
    const firstId = connection.sentMessages.at(-1).id;
    deliver(connection, { kind: "response", id: firstId }); // no payload at all
    await assert.rejects(within(first, 1000, "request with an unusable response"));

    const second = server.fetch("http://test.local/2");
    const secondId = connection.sentMessages.at(-1).id;
    deliver(connection, {
      kind: "response",
      id: secondId,
      payload: { status: 500, statusText: "line one\nline two \u2713", headers: {}, body: false },
    });
    const response = await within(second, 1000, "request with an invalid statusText");
    assert.strictEqual(response.status, 500);

    const third = server.fetch("http://test.local/3");
    const thirdId = connection.sentMessages.at(-1).id;
    deliver(connection, { kind: "response", id: thirdId, payload: { status: 200, headers: {}, body: false } });
    assert.strictEqual((await within(third, 1000, "request after bad responses")).status, 200);
    await server.close();
  });

  await t.test("a protocol error on an agent socket does not take the server down", async () => {
    const server = new Server(none, { secret: "s" });
    const port = await listenOnFreePort(server);
    try {
      const socket = net.connect(port, "127.0.0.1");
      await new Promise((resolve, reject) => {
        socket.once("error", reject);
        socket.once("connect", resolve);
      });
      socket.on("error", () => {});
      socket.write(
        "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
      );
      await new Promise((resolve) => socket.once("data", resolve));
      // A frame with reserved bits set is a protocol violation.
      socket.write(Buffer.from([0xf1, 0x80, 0, 0, 0, 0]));
      await new Promise((resolve) => socket.once("close", resolve));
      await sleep(20);
      const response = await fetch(`http://127.0.0.1:${port}/`);
      assert.strictEqual(response.status, 503);
      await response.text();
    } finally {
      await server.close();
    }
  });
});

test("agent connection errors", async (t) => {
  await t.test("an unreachable server does not crash an agent with reconnect, and it connects once the server is up", async () => {
    const port = await freePort();
    const agent = new Agent(`ws://127.0.0.1:${port}`, { reconnect: 40, secret: "s" });
    const errors = [];
    agent.on("error", (error) => errors.push(error));
    agent.serve(async () => new Response("up"));
    const firstConnection = agent.connection;
    // (A refused connection can take a couple of seconds on Windows.)
    await until(() => errors.length >= 1, "connection error reported", 20_000);

    const server = new Server(none, { secret: "s" });
    await server.listen(port);
    await until(async () => (await textOf(server)) === "up", "agent connected after the server started", 20_000);
    await within(firstConnection, 1000, "the first `connection` promise");

    // A server restart is survived too.
    await server.close();
    const restarted = new Server(none, { secret: "s" });
    await until(
      () => restarted.listen(port).then(() => true, () => false),
      "restarted server listening"
    );
    await until(async () => (await textOf(restarted)) === "up", "agent reconnected after a restart", 20_000);

    await agent.close();
    await restarted.close();
  });

  await t.test("an unreachable server does not crash an agent that has no error listener", async () => {
    const port = await freePort();
    const agent = new Agent(`ws://127.0.0.1:${port}`, { reconnect: 30 });
    await sleep(150);
    await within(agent.close(), 1000, "close()");
  });

  await t.test("without reconnect, a failed first connection rejects `connection` and close() settles", async () => {
    const port = await freePort();
    const agent = new Agent(`ws://127.0.0.1:${port}`);
    agent.on("error", () => {});
    const connection = agent.connection;
    await assert.rejects(within(connection, 15_000, "`connection`"));
    await within(agent.close(), 1000, "close()");
  });

  await t.test("close() settles while the first connection is still being retried", async () => {
    const port = await freePort();
    const agent = new Agent(`ws://127.0.0.1:${port}`, { reconnect: 10_000 });
    agent.on("error", () => {});
    const connection = agent.connection;
    await sleep(100);
    await within(agent.close(), 1000, "close()");
    await assert.rejects(within(connection, 1000, "`connection`"));
  });

  await t.test("a failing transport is retried when reconnect is set", async () => {
    let attempts = 0;
    const connection = new MockConnection();
    const agent = new Agent("mock://x", {
      reconnect: 10,
      transport: async () => {
        attempts++;
        if (attempts < 3) throw new Error("transport down");
        return connection;
      },
    });
    const errors = [];
    agent.on("error", (error) => errors.push(error));
    assert.strictEqual(await within(agent.connection, 2000, "`connection`"), connection);
    assert.strictEqual(attempts, 3);
    assert.strictEqual(errors.length, 2);
    assert.strictEqual(connection.sentMessages[0].kind, "agent");
    await agent.close();
  });

  await t.test("close() with reconnect set does not reconnect", async () => {
    const server = new Server(none, { secret: "s" });
    const port = await listenOnFreePort(server);
    const agent = new Agent(`ws://127.0.0.1:${port}`, { reconnect: 20, secret: "s" });
    agent.serve(async () => new Response("up"));
    await until(async () => (await textOf(server)) === "up", "agent connected");
    await agent.close();
    await sleep(200);
    assert.strictEqual(server.getConnectionByIndex(0), undefined);
    assert.strictEqual((await server.fetch("http://test.local/")).status, 503);
    await server.close();
  });
});

test("agent handlers", async (t) => {
  let port, server, agent, errors;
  t.beforeEach(async () => {
    server = new Server(none, { secret: "s" });
    port = await listenOnFreePort(server);
    agent = new Agent(`ws://127.0.0.1:${port}`, { secret: "s" });
    errors = [];
    agent.on("error", (error) => errors.push(error));
    await agent.connection;
    // An answer, not only a listed connection: the server lists a connection
    // when it opens, and uses it once the handshake has arrived.
    agent.serve(() => new Response("ready"));
    await until(async () => (await textOf(server)) === "ready", "agent answers");
  });
  t.afterEach(async () => {
    await agent.close();
    await server.close();
  });

  await t.test("a handler may return a Response synchronously", async () => {
    agent.serve(() => new Response("sync"));
    const response = await within(server.fetch("http://test.local/"), 2000, "fetch");
    assert.strictEqual(await response.text(), "sync");
  });

  await t.test("repeated Set-Cookie headers are kept separate", async () => {
    agent.serve(async () => {
      const headers = new Headers({ "content-type": "text/plain" });
      headers.append("set-cookie", "a=1; Path=/");
      headers.append("set-cookie", "b=2; Path=/");
      return new Response("cookies", { headers });
    });
    const tunnelled = await within(server.fetch("http://test.local/"), 2000, "fetch");
    assert.deepStrictEqual(tunnelled.headers.getSetCookie(), ["a=1; Path=/", "b=2; Path=/"]);
    assert.strictEqual(tunnelled.headers.get("content-type"), "text/plain");
    await tunnelled.text();

    const overHttp = await fetch(`http://127.0.0.1:${port}/`);
    assert.deepStrictEqual(overHttp.headers.getSetCookie(), ["a=1; Path=/", "b=2; Path=/"]);
    await overHttp.text();
  });

  await t.test("a rejecting handler gives a generic 500 and the connection keeps working", async () => {
    agent.serve(async (request) => {
      if (new URL(request.url).pathname === "/boom") {
        throw new Error("internal detail\nsecond line \u2713");
      }
      return new Response("fine");
    });
    const failed = await within(server.fetch("http://test.local/boom"), 2000, "failing request");
    assert.strictEqual(failed.status, 500);
    assert.strictEqual(failed.statusText, "Internal Server Error");
    assert.strictEqual(errors.length, 1);

    const next = await within(server.fetch("http://test.local/ok"), 2000, "request after a failure");
    assert.strictEqual(await next.text(), "fine");
  });

  await t.test("a failing handler without an error listener still answers 500", async () => {
    agent.removeAllListeners("error");
    agent.serve(async () => {
      throw new Error("boom");
    });
    const failed = await within(server.fetch("http://test.local/"), 2000, "failing request");
    assert.strictEqual(failed.status, 500);
    agent.serve(() => {
      throw new Error("sync boom");
    });
    const failedSync = await within(server.fetch("http://test.local/"), 2000, "failing request");
    assert.strictEqual(failedSync.status, 500);
  });

  await t.test("aborting a request rejects fetch and aborts the handler's request", async () => {
    let handlerSignal;
    const handlerAborted = new Promise((resolve) => {
      agent.serve((request) => {
        handlerSignal = request.signal;
        request.signal.addEventListener("abort", resolve);
        return new Promise(() => {}); // never answers
      });
    });
    const controller = new AbortController();
    const pending = server.fetch(new Request("http://test.local/", { signal: controller.signal }));
    await until(() => handlerSignal, "handler called");
    controller.abort();
    await assert.rejects(within(pending, 1000, "aborted fetch"), { name: "AbortError" });
    await within(handlerAborted, 1000, "handler abort");

    agent.serve(() => new Response("still here"));
    assert.strictEqual(await textOf(server), "still here");
  });

  await t.test("a client that disconnects from listen() cancels the tunnelled request", async () => {
    let handlerCalled = false;
    const handlerAborted = new Promise((resolve) => {
      agent.serve((request) => {
        handlerCalled = true;
        request.signal.addEventListener("abort", resolve);
        return new Promise(() => {}); // never answers
      });
    });
    const client = http.get(`http://127.0.0.1:${port}/slow`);
    client.on("error", () => {});
    await until(() => handlerCalled, "handler called");
    client.destroy();
    await within(handlerAborted, 2000, "handler abort after the client went away");
  });
});

test("cancellation on the server", async (t) => {
  const setup = async () => {
    const server = new Server(none, { secret: "s" });
    const connection = new MockConnection();
    await server.addConnection(connection);
    deliver(connection, { kind: "agent", agent: "agent-a", secret: "s" });
    await flush();
    return { server, connection };
  };

  await t.test("an already aborted request is rejected without reaching an agent", async () => {
    const { server, connection } = await setup();
    const request = new Request("http://test.local/", { signal: AbortSignal.abort() });
    await assert.rejects(within(server.fetch(request), 1000, "fetch"), { name: "AbortError" });
    assert.deepStrictEqual(connection.sentMessages, []);
    await server.close();
  });

  await t.test("a request signal with a timeout rejects a request a silent agent never answers", async () => {
    const { server, connection } = await setup();
    const request = new Request("http://test.local/", { signal: AbortSignal.timeout(30) });
    await assert.rejects(within(server.fetch(request), 1000, "fetch"), { name: "TimeoutError" });
    const kinds = connection.sentMessages.map((m) => m.kind);
    assert.deepStrictEqual(kinds, ["request", "request:abort"]);
    assert.strictEqual(connection.sentMessages[1].id, connection.sentMessages[0].id);
    await server.close();
  });

  await t.test("aborting while the response body streams errors the body", async () => {
    const { server, connection } = await setup();
    const controller = new AbortController();
    const pending = server.fetch(new Request("http://test.local/", { signal: controller.signal }));
    const { id } = connection.sentMessages[0];
    deliver(connection, { kind: "response", id, payload: { status: 200, headers: {}, body: true } });
    const response = await pending;
    controller.abort();
    await assert.rejects(within(response.text(), 1000, "body"), { name: "AbortError" });
    await server.close();
  });
});

test("listen() on a port that is already in use rejects", async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, resolve));
  const { port } = blocker.address();
  const server = new Server(none, { secret: "s" });
  try {
    await assert.rejects(within(server.listen(port), 2000, "listen()"), { code: "EADDRINUSE" });
    assert.strictEqual(server.listening, false);
    await new Promise((resolve) => blocker.close(resolve));
    // The same Server can listen once the port is free.
    await server.listen(port);
    assert.strictEqual(server.listening, true);
  } finally {
    if (blocker.listening) await new Promise((resolve) => blocker.close(resolve));
    await server.close();
  }
});

test("these tests take another port when theirs is taken before listen()", async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, resolve));
  const taken = blocker.address().port;
  const picks = [taken, taken];
  const server = new Server(none, { secret: "s" });
  try {
    const port = await listenOnFreePort(server, async () => picks.shift() ?? freePort());
    assert.notStrictEqual(port, taken);
    assert.strictEqual(server.listening, true);
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
    if (server.listening) await server.close();
  }
});

test("one request cannot end the agent", async (t) => {
  // An unhandled rejection fails these tests, as it would end a process.
  const withTunnel = async (t, handler, agentOptions = {}) => {
    const server = new Server(none, { secret: "s" });
    const port = await listenOnFreePort(server);
    const agent = new Agent(`ws://127.0.0.1:${port}`, { secret: "s", ...agentOptions });
    const errors = [];
    agent.on("error", (error) => errors.push(error));
    agent.serve(handler);
    t.after(async () => {
      await agent.close();
      await server.close();
    });
    const url = `http://127.0.0.1:${port}/`;
    const stillServes = () =>
      until(async () => (await fetch(`${url}ok`)).status === 200, "agent answers", 2000);
    await until(async () => (await fetch(`${url}ok`)).status === 200, "agent connected");
    return { url, port, errors, stillServes };
  };
  const big = "a".repeat(500_000);

  await t.test("a handler that cancels the request body", async (t) => {
    const { url, stillServes } = await withTunnel(t, async (request) => {
      await request.body?.cancel();
      return new Response("done");
    });
    const response = await within(fetch(url, { method: "POST", body: big }), 2000, "POST");
    assert.strictEqual(await response.text(), "done");
    await stillServes();
  });

  await t.test("a handler that stops reading the request body part way", async (t) => {
    const { url, stillServes } = await withTunnel(t, async (request) => {
      if (!request.body) return new Response("ok");
      const reader = request.body.getReader();
      await reader.read();
      await reader.cancel();
      return new Response("too large", { status: 413 });
    });
    const response = await within(fetch(url, { method: "POST", body: big }), 2000, "POST");
    assert.strictEqual(response.status, 413);
    await stillServes();
  });

  await t.test("a client that disconnects during an upload", async (t) => {
    let aborted = false;
    const { port, stillServes } = await withTunnel(t, async (request) => {
      if (!request.body) return new Response("ok");
      await new Promise((resolve) => request.signal.addEventListener("abort", resolve));
      aborted = true;
      // Reads late, like a handler that checks the caller first.
      return new Response(await request.arrayBuffer());
    });
    const socket = net.connect(port, "127.0.0.1");
    socket.on("error", () => {});
    socket.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 1000000\r\n\r\n${"a".repeat(200_000)}`);
    await sleep(100);
    socket.destroy();
    await until(() => aborted, "handler's signal aborted");
    await sleep(50);
    await stillServes();
  });

  await t.test("a response body that fails part way", async (t) => {
    const { url, errors, stillServes } = await withTunnel(t, (request) => {
      if (request.url.endsWith("/ok")) return new Response("ok");
      let sent = false;
      return new Response(
        new ReadableStream({
          async pull(controller) {
            if (sent) throw new Error("upstream went away");
            sent = true;
            controller.enqueue(new TextEncoder().encode("part"));
            await sleep(20);
          },
        })
      );
    });
    await assert.rejects(within(fetch(url).then((r) => r.text()), 2000, "body"), TypeError);
    await stillServes();
    assert.strictEqual(errors[0]?.message, "upstream went away");
  });

  await t.test("an onRequest that throws", async (t) => {
    const onRequest = (request) => {
      if (request.url.endsWith("/bad")) throw new Error("hook");
    };
    const { url, errors, stillServes } = await withTunnel(t, () => new Response("ok"), { onRequest });
    const response = await within(fetch(`${url}bad`), 2000, "GET /bad");
    assert.strictEqual(response.status, 500);
    assert.strictEqual(errors[0]?.message, "hook");
    await stillServes();
  });

  await t.test("an onRequest that reads the body, or never settles", async (t) => {
    const onRequest = async (request) => {
      if (request.url.endsWith("/hang")) await new Promise(() => {});
      if (request.method === "POST") await request.clone().text();
    };
    const { url, stillServes } = await withTunnel(
      t,
      async (request) => new Response(await request.text()),
      { onRequest }
    );
    const response = await within(fetch(url, { method: "POST", body: big }), 2000, "POST");
    assert.strictEqual((await response.text()).length, big.length);
    fetch(`${url}hang`).catch(() => {});
    await sleep(50);
    await stillServes();
  });

  await t.test("a response whose source is waiting is cancelled with its client", async (t) => {
    let cancelled = false;
    const { url, stillServes } = await withTunnel(t, (request) => {
      if (request.url.endsWith("/ok")) return new Response("ok");
      return new Response(
        new ReadableStream({
          start: (controller) => controller.enqueue(new Uint8Array(3)),
          cancel: () => void (cancelled = true),
        })
      );
    });
    const client = new AbortController();
    await within(fetch(url, { signal: client.signal }), 2000, "headers");
    client.abort();
    await until(() => cancelled, "source cancelled");
    await stillServes();
  });

  await t.test("a request body that fails at its source", async () => {
    const connection = new MockConnection();
    const agent = new Agent("mock:", { secret: "s", transport: async () => connection });
    agent.serve(async (request) => new Response(await request.text()));
    await agent.connection;
    const payload = { url: "http://a.test/", method: "POST", headers: {}, body: true };
    deliver(connection, { kind: "request", id: "1", payload });
    deliver(connection, { kind: "request:body:error", id: "1", error: "gone" });
    await until(() => connection.sentMessages.some((m) => m.id === "1"), "answered");
    assert.strictEqual(connection.sentMessages.find((m) => m.id === "1").payload.status, 500);
    await agent.close();

    // The reason a body fails with can be anything, also nothing.
    const server = new Server(none, { allowUnauthenticatedAgents: true });
    const peer = new MockConnection();
    await server.addConnection(peer);
    const body = new ReadableStream({ pull: (controller) => controller.error(undefined) });
    server.fetch(new Request("http://a.test/", { method: "POST", body, duplex: "half" })).catch(() => {});
    await until(() => peer.sentMessages.some((m) => m.kind === "request:body:error"), "told the agent");
    await server.close();
  });

  await t.test("a connection that closes or fails", async () => {
    const connection = Object.assign(new EventEmitter(), {
      send() {},
      close() {},
      addEventListener: EventEmitter.prototype.on,
    });
    const agent = new Agent("mock:", { transport: async () => connection });
    const errors = [];
    agent.on("error", (error) => errors.push(error.message));
    let request, bodyError;
    agent.serve(async (r) => {
      request = r;
      await r.text().catch((error) => (bodyError = error));
      return new Response("late");
    });
    await agent.connection;
    const payload = { url: "http://a.test/", method: "POST", headers: {}, body: true };
    connection.emit("message", { data: JSON.stringify({ kind: "request", id: "1", payload }) });
    connection.emit("error", new Error("reset"));
    connection.emit("close");
    await until(() => request?.signal.aborted && bodyError, "handler told");
    assert.deepStrictEqual(errors, ["reset"]);

    const broken = Object.assign(new EventEmitter(), connection, {
      send() {
        throw new Error("cannot send");
      },
    });
    const second = new Agent("mock:", { transport: async () => broken });
    await assert.rejects(within(second.connection, 1000, "connection"), /cannot send/);
  });

  await t.test("request messages that cannot be used", async () => {
    const connection = new MockConnection();
    const agent = new Agent("mock:", { secret: "s", transport: async () => connection });
    agent.serve(async (request) => new Response(await request.text()));
    await agent.connection;
    const start = { url: "http://a.test/", method: "POST", headers: {}, body: true };
    deliver(connection, { kind: "request", id: "no-payload" });
    deliver(connection, { kind: "request", id: "bad-url", payload: { ...start, url: "::" } });
    deliver(connection, { kind: "request", id: "get-body", payload: { ...start, method: "GET" } });
    deliver(connection, { kind: "request", id: "bad-base64", payload: start });
    deliver(connection, { kind: "request:body", id: "bad-base64", payload: { body: "*", bodyKind: "base64" } });
    deliver(connection, { kind: "request:body", id: "unknown" });
    deliver(connection, { kind: "request", id: "good", payload: { ...start, body: false } });
    const status = (id) =>
      connection.sentMessages.find((m) => m.kind === "response" && m.id === id)?.payload.status;
    await until(() => status("good"), "the good request is answered");
    assert.strictEqual(status("good"), 200);
    for (const id of ["no-payload", "bad-url", "get-body", "bad-base64"]) {
      await until(() => status(id), id);
      assert.strictEqual(status(id), 500, id);
    }
    await agent.close();
  });
});
