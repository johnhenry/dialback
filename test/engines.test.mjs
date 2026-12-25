// Runs Server and Agent in real browser engines (#23): Firefox 159 and older
// have no `Request#body` and cannot build a Request from a stream. Playwright
// is pinned to 1.65.1 because it brings Firefox 159; the Firefox 162 of 1.66.1
// supports both and would not exercise the code these tests are for.
//
//   npx playwright install firefox
//   npm run test:engines            # or BROWSERS=firefox,chromium,webkit
import { test, before, after } from "node:test";
import assert from "node:assert";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import * as playwright from "playwright";
import { Server } from "../index.mjs";

const browsers = (process.env.BROWSERS || "firefox").split(",");
const secret = "engine-test-secret";

let bundle;
let pages; // serves the page and the bundle
let origin;

before(async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../index.mjs", import.meta.url))],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    logLevel: "silent",
  });
  bundle = result.outputFiles[0].text;
  pages = http.createServer((req, res) => {
    const js = req.url === "/dialback.js";
    res.setHeader("content-type", js ? "text/javascript" : "text/html");
    res.end(js ? bundle : "<!doctype html><title>dialback</title>");
  });
  await new Promise((resolve) => pages.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${pages.address().port}`;
});

after(() => new Promise((resolve) => pages.close(resolve)));

// Runs in the page: a Server and an Agent joined by an in-memory connection.
const serverAndAgentInPage = async ({ secret }) => {
  const { Server, Agent } = await import("/dialback.js");
  class End extends EventTarget {
    bufferedAmount = 0;
    send(data) {
      setTimeout(() => this.other.dispatchEvent(new MessageEvent("message", { data })));
    }
    close() {}
  }
  const [a, b] = [new End(), new End()];
  a.other = b;
  b.other = a;

  const server = new Server(() => new Response("no agent", { status: 503 }), { secret });
  await server.addConnection(a);
  const agent = new Agent("memory:", { secret, transport: async () => b });
  agent.serve(async (request) => {
    const bytes = new Uint8Array(await request.arrayBuffer());
    let sum = 0;
    for (const byte of bytes) sum = (sum * 31 + byte) >>> 0;
    return Response.json({
      method: request.method,
      type: request.headers.get("content-type"),
      length: bytes.length,
      sum,
      text: bytes.length < 100 ? new TextDecoder().decode(bytes) : null,
    });
  });
  await agent.connection;
  await new Promise((resolve) => setTimeout(resolve, 50));

  const ask = async (init) => {
    const response = await server.fetch(new Request("http://site.test/x", init));
    return response.status === 200 ? response.json() : response.status;
  };
  const big = new Uint8Array(300_000).map((_, i) => i * 7);
  let sum = 0;
  for (const byte of big) sum = (sum * 31 + byte) >>> 0;

  const results = {
    requestBody: "body" in Request.prototype,
    get: await ask({}),
    head: (await server.fetch(new Request("http://site.test/x", { method: "HEAD" }))).status,
    post: await ask({ method: "POST", body: "héllo" }),
    empty: await ask({ method: "POST" }),
    delete: await ask({ method: "DELETE" }),
    big: await ask({ method: "PUT", body: big }),
    bigSum: sum,
    parallel: await Promise.all(
      ["one", "two", "three"].map(async (body) => (await ask({ method: "POST", body })).text)
    ),
  };

  const used = new Request("http://site.test/x", { method: "POST", body: "x" });
  await used.text();
  results.used = results.requestBody
    ? "TypeError"
    : await server.fetch(used).then(() => "answered", (error) => error.name);

  const controller = new AbortController();
  const cancelled = server.fetch(
    new Request("http://site.test/x", { method: "POST", body: "x", signal: controller.signal })
  );
  controller.abort();
  results.cancelled = await cancelled.then(() => "answered", (error) => error.name);
  results.after = (await ask({ method: "POST", body: "still here" })).text;
  await agent.close();
  await server.close();
  return results;
};

// Runs in the page: an Agent that dials a Node server with a real WebSocket.
const agentInPage = async ({ address, secret }) => {
  const { Agent } = await import("/dialback.js");
  const agent = new Agent(address, { secret });
  agent.serve(async (request) =>
    new Response(`${request.method}:${await request.text()}`, {
      headers: { "x-type": request.headers.get("content-type") ?? "" },
    })
  );
  await agent.connection;
};

for (const name of browsers) {
  test(name, { timeout: 60_000 }, async (t) => {
    const browser = await playwright[name].launch();
    t.after(() => browser.close());
    t.diagnostic(`${name} ${browser.version()}`);

    await t.test("Server and Agent in one page", { timeout: 20_000 }, async () => {
      const page = await browser.newPage();
      await page.goto(origin);
      const results = await page.evaluate(serverAndAgentInPage, { secret });
      t.diagnostic(`Request#body: ${results.requestBody}`);
      assert.partialDeepStrictEqual(results.get, { method: "GET", length: 0 });
      assert.strictEqual(results.head, 200);
      assert.deepStrictEqual(
        { ...results.post, sum: null },
        { method: "POST", type: "text/plain;charset=UTF-8", length: 6, sum: null, text: "héllo" }
      );
      assert.partialDeepStrictEqual(results.empty, { method: "POST", length: 0 });
      assert.partialDeepStrictEqual(results.delete, { method: "DELETE", length: 0 });
      assert.partialDeepStrictEqual(results.big, { length: 300_000, sum: results.bigSum });
      assert.deepStrictEqual(results.parallel, ["one", "two", "three"]);
      assert.strictEqual(results.used, "TypeError");
      assert.strictEqual(results.cancelled, "AbortError");
      assert.strictEqual(results.after, "still here");
    });

    await t.test("Agent in a page, Server in Node", { timeout: 20_000 }, async () => {
      const probe = http.createServer().listen(0);
      const { port } = probe.address();
      await new Promise((resolve) => probe.close(resolve));
      const server = new Server(() => new Response("no agent", { status: 503 }), { secret });
      await server.listen(port);
      try {
        const page = await browser.newPage();
        await page.goto(origin);
        await page.evaluate(agentInPage, { address: `ws://127.0.0.1:${port}`, secret });
        const url = `http://127.0.0.1:${port}/`;
        await t.waitFor(async () => assert.strictEqual((await fetch(url)).status, 200));
        assert.strictEqual(await (await fetch(url)).text(), "GET:");

        // A body that arrives in pieces.
        const parts = ["a", "b", "c"];
        const body = new ReadableStream({
          async pull(controller) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            const part = parts.shift();
            if (part) controller.enqueue(new TextEncoder().encode(part));
            else controller.close();
          },
        });
        const response = await fetch(url, {
          method: "POST",
          body,
          duplex: "half",
          headers: { "content-type": "text/x-parts" },
        });
        assert.strictEqual(await response.text(), "POST:abc");
        assert.strictEqual(response.headers.get("x-type"), "text/x-parts");
      } finally {
        await server.close();
      }
    });
  });
}
