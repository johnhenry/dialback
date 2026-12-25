// Runtimes without request-body streams (Firefox, #23), imitated with a
// Request that has no `body` and turns a stream body into text. The same
// thing in a real Firefox: test/engines.test.mjs.
import { test } from "node:test";
import assert from "node:assert";
import { Agent, Server } from "../index.mjs";

const RealRequest = globalThis.Request;
class FirefoxRequest extends RealRequest {
  constructor(input, init = {}) {
    super(input, {
      ...init,
      ...(init.body instanceof ReadableStream ? { body: String(init.body) } : {}),
    });
  }
  get body() {
    return undefined;
  }
}

class MockConnection {
  listeners = [];
  bufferedAmount = 0;
  sent = [];
  addEventListener(event, callback) {
    if (event === "message") this.listeners.push(callback);
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {}
  deliver(message) {
    for (const callback of this.listeners) callback({ data: JSON.stringify(message) });
  }
}

const until = async (check) => {
  for (let i = 0; i < 200; i++) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out");
};
const base64 = (text) => Buffer.from(text).toString("base64");

test("without request-body streams", async (t) => {
  t.before(() => (globalThis.Request = FirefoxRequest));
  t.after(() => (globalThis.Request = RealRequest));

  const withServer = async () => {
    const server = new Server(undefined, { secret: "s" });
    const connection = new MockConnection();
    await server.addConnection(connection);
    connection.deliver({ kind: "agent", agent: "a", secret: "s" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { server, connection };
  };

  await t.test("Server announces no body for GET", async () => {
    const { server, connection } = await withServer();
    server.fetch(new Request("http://site.test/")).catch(() => {});
    assert.strictEqual(connection.sent[0].payload.body, false);
    await server.close();
  });

  await t.test("Server reads and sends a POST body", async () => {
    const { server, connection } = await withServer();
    server.fetch(new Request("http://site.test/", { method: "POST", body: "hello" })).catch(() => {});
    await until(() => connection.sent.some((m) => m.kind === "request:body:end"));
    assert.deepStrictEqual(connection.sent.map((m) => m.kind), ["request", "request:body", "request:body:end"]);
    assert.strictEqual(connection.sent[0].payload.body, true);
    assert.strictEqual(connection.sent[1].payload.body, base64("hello"));
    await server.close();
  });

  await t.test("Server announces no body for a POST without one", async () => {
    const { server, connection } = await withServer();
    server.fetch(new Request("http://site.test/", { method: "POST" })).catch(() => {});
    await until(() => connection.sent.length);
    assert.strictEqual(connection.sent[0].payload.body, false);
    await server.close();
  });

  await t.test("a request whose body was already read is rejected", async () => {
    const { server, connection } = await withServer();
    const request = new Request("http://site.test/", { method: "POST", body: "x" });
    await request.text();
    await assert.rejects(server.fetch(request), TypeError);
    assert.deepStrictEqual(connection.sent, []);
    await server.close();
  });

  const withAgent = async () => {
    const connection = new MockConnection();
    const agent = new Agent("mock:", { secret: "s", transport: async () => connection });
    const seen = [];
    agent.serve(async (request) => {
      seen.push(await request.text());
      return new Response(null, { status: 204 });
    });
    await agent.connection;
    const start = (id) =>
      connection.deliver({
        kind: "request",
        id,
        payload: { url: "http://site.test/", method: "POST", headers: {}, body: true },
      });
    const chunk = (id, text) =>
      connection.deliver({ kind: "request:body", id, payload: { body: base64(text), bodyKind: "base64" } });
    const status = (id) =>
      until(() => connection.sent.find((m) => m.kind === "response" && m.id === id)).then((m) => m.payload.status);
    return { agent, connection, seen, start, chunk, status };
  };

  await t.test("Agent collects interleaved bodies before calling the handler", async () => {
    const { agent, connection, seen, start, chunk, status } = await withAgent();
    start("1");
    start("2");
    chunk("1", "on");
    chunk("2", "tw");
    chunk("1", "e");
    chunk("2", "o");
    connection.deliver({ kind: "request:body:end", id: "2" });
    connection.deliver({ kind: "request:body:end", id: "1" });
    assert.strictEqual(await status("1"), 204);
    assert.strictEqual(await status("2"), 204);
    assert.deepStrictEqual(seen, ["two", "one"]);
    await agent.close();
  });

  await t.test("Agent drops a request aborted before its body is complete", async () => {
    const { agent, connection, seen, start, chunk, status } = await withAgent();
    start("1");
    chunk("1", "half");
    connection.deliver({ kind: "request:abort", id: "1" });
    connection.deliver({ kind: "request:body:end", id: "1" });
    start("2");
    connection.deliver({ kind: "request:body:end", id: "2" });
    assert.strictEqual(await status("2"), 204);
    assert.deepStrictEqual(seen, [""]);
    await agent.close();
  });

  await t.test("Agent answers 500 when the body fails on the way", async () => {
    const { agent, connection, seen, start, status } = await withAgent();
    start("1");
    connection.deliver({ kind: "request:body:error", id: "1", error: "gone" });
    assert.strictEqual(await status("1"), 500);
    assert.deepStrictEqual(seen, []);
    await agent.close();
  });
});
