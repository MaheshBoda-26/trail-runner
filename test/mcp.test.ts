import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createMcpBridge, runnerOrigin } from "../mcp.ts";

const rpc = (method: string, id?: number, params?: unknown) => JSON.stringify({ jsonrpc: "2.0", method, id, params });

function result(response: Awaited<ReturnType<ReturnType<typeof createMcpBridge>["handle"]>>) {
  assert(response && "result" in response);
  return response.result as Record<string, unknown>;
}

test("MCP discovers tools and calls only the dashboard's fixed routes", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const bridge = createMcpBridge("48123", async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/api/runs") && init?.method === "GET")
      return Response.json({ runs: [{ id: "r1", sessionDir: "/private/session", published: "fixture-sha" }] });
    if (url.endsWith("/api/action")) return Response.json({ error: "Action unavailable" }, { status: 400 });
    return Response.json({ id: "job-1", ids: ["job-1"] });
  });
  const request = (method: string, id: number, params?: unknown) => bridge.handle(rpc(method, id, params));
  const call = (id: number, name: string, args?: unknown) => request("tools/call", id, { name, arguments: args });

  assert.match(JSON.stringify(await bridge.handle("{")), /-32700/);
  assert.match(JSON.stringify(await request("tools/list", 1)), /initialization handshake/);
  assert.equal(result(await request("initialize", 2, { protocolVersion: "future" })).protocolVersion, "2025-11-25");
  assert.equal(await bridge.handle(rpc("notifications/initialized")), undefined);
  const catalog = result(await request("tools/list", 3)).tools as { name: string; annotations: object }[];
  assert(catalog.some((tool) => tool.name === "create_epic"));
  assert(catalog.some((tool) => tool.name === "get_run" && "readOnlyHint" in tool.annotations));
  assert(!catalog.some((tool) => tool.name.includes("merge")));
  assert.match(JSON.stringify(await call(4, "merge", {})), /Unknown tool/);
  assert.equal(result(await call(5, "queue_runs", { repo: "https://example.test", trail: "1", models: ["codex-model"] })).isError, true);
  assert.equal(calls.length, 0);

  const queue = result(await call(6, "queue_runs", { repo: "et/project/repo", trail: "1", models: ["codex-model"] }));
  assert.deepEqual(queue.structuredContent, { id: "job-1", ids: ["job-1"] });
  assert.equal(calls[0].url, "http://127.0.0.1:48123/api/runs");
  assert.equal(calls[0].init?.redirect, "error");
  assert.deepEqual(calls[0].init?.headers, { Origin: "http://127.0.0.1:48123", "Content-Type": "application/json" });
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { repo: "et/project/repo", trail: "1", models: ["codex-model"], test: "" });

  const run = result(await call(7, "get_run", { id: "r1" }));
  assert.deepEqual(run.structuredContent, { id: "r1", published: "fixture-sha" });
  const review = result(await call(8, "review_run", { id: "r1" }));
  assert.deepEqual(review, { isError: true, content: [{ type: "text", text: "Action unavailable" }] });
  assert.deepEqual(JSON.parse(String(calls.at(-1)?.init?.body)), { id: "r1", action: "review" });
  assert.throws(() => runnerOrigin("4173/evil"), /TCP port/);
  assert.throws(() => runnerOrigin("0"), /TCP port/);
});

test("MCP supports cancellation notifications and keeps older tool replies compatible", async () => {
  const bridge = createMcpBridge("4173", async (input, init) => {
    if (!String(input).includes("/draft")) return Response.json({ runs: [] });
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
  });
  assert.equal(result(await bridge.handle(rpc("initialize", 1, { protocolVersion: "2024-11-05" }))).protocolVersion, "2024-11-05");
  await bridge.handle(rpc("notifications/initialized"));
  const oldReply = result(await bridge.handle(rpc("tools/call", 2, { name: "list_runs" })));
  assert.deepEqual(oldReply, { content: [{ type: "text", text: '{"runs":[]}' }] });
  const pending = bridge.handle(rpc("tools/call", 3, { name: "draft_plan", arguments: { repo: "et/project/repo", model: "codex", prompt: "Brief" } }));
  await bridge.handle(rpc("notifications/cancelled", undefined, { requestId: 3 }));
  assert.equal(await pending, undefined);
});

test("the executable emits only newline-delimited JSON-RPC on stdout", { timeout: 5_000 }, async (t) => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../mcp.ts", import.meta.url))], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const lines = createInterface({ input: child.stdout });
  const messages = lines[Symbol.asyncIterator]();
  const next = async () => {
    const { value } = await messages.next();
    assert(typeof value === "string");
    return JSON.parse(value);
  };
  child.stdin.write(rpc("initialize", 1, { protocolVersion: "2025-06-18" }) + "\n");
  const first = await next();
  assert.equal(first.result.protocolVersion, "2025-06-18");
  child.stdin.write(rpc("notifications/initialized") + "\n" + rpc("ping", 2) + "\n");
  assert.deepEqual(await next(), { jsonrpc: "2.0", id: 2, result: {} });
  const exit = once(child, "exit");
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
});
