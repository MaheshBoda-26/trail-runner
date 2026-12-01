import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

type RecordValue = Record<string, unknown>;
type StringInput = { type: "string"; minLength?: number; maxLength: number; pattern?: string; description?: string };
type ObjectInput = {
  type: "object";
  properties: Record<string, Input>;
  required: string[];
  additionalProperties: false;
};
type Input = StringInput | ObjectInput | { type: "boolean" }
  | { type: "integer"; minimum: number; maximum: number }
  | { type: "array"; items: Input; minItems: number; maxItems: number; uniqueItems?: boolean };
type Annotations = { readOnlyHint: boolean; openWorldHint: boolean; destructiveHint: boolean; idempotentHint: boolean };
type Request = { path: string; data?: RecordValue; timeout?: number };
type Tool = {
  name: string;
  description: string;
  inputSchema: ObjectInput;
  annotations: Annotations;
  request: (args: RecordValue) => Request;
  result?: (value: unknown, args: RecordValue) => unknown;
};

const repos: StringInput = { type: "string", maxLength: 300, pattern: "^et/[\\w.-]+/[\\w.-]+$" };
const trail: StringInput = { type: "string", maxLength: 26, pattern: "^(?:\\d+|[A-Z0-9]{26})$" };
const model: StringInput = { type: "string", maxLength: 100, pattern: "^[-\\w.]{1,100}$" };
const id: StringInput = { type: "string", minLength: 1, maxLength: 100 };
const testCommand: StringInput = { type: "string", maxLength: 2000, description: "Optional repository test command run in an isolated container." };
const objectSchema = (properties: Record<string, Input>, required = Object.keys(properties)): ObjectInput => ({
  type: "object", properties, required, additionalProperties: false,
});
const readOnly = (openWorldHint: boolean): Annotations => ({
  readOnlyHint: true, openWorldHint, destructiveHint: false, idempotentHint: true,
});
const write = (destructiveHint = false, idempotentHint = false): Annotations => ({
  readOnlyHint: false, openWorldHint: true, destructiveHint, idempotentHint,
});

function getTool(
  name: string, description: string, path: string, properties: Record<string, Input> = {}, openWorld = false,
): Tool {
  return {
    name, description, inputSchema: objectSchema(properties), annotations: readOnly(openWorld),
    request: (args) => {
      const search = new URLSearchParams(Object.entries(args).map(([key, value]) => [key, String(value)]));
      return { path: search.size ? `${path}?${search}` : path };
    },
  };
}

function postTool(
  name: string, description: string, inputSchema: ObjectInput, request: Tool["request"], annotations = write(),
): Tool {
  return { name, description, inputSchema, annotations, request };
}

function runAction(name: string, description: string, action: string, destructive = false): Tool {
  const properties: Record<string, Input> = { id };
  if (action === "followup") properties.instruction = { type: "string", minLength: 1, maxLength: 4000 };
  return postTool(name, description, objectSchema(properties),
    (args) => ({ path: "/api/action", data: { ...args, action } }), write(destructive));
}

function safeRun(value: unknown) {
  if (!isRecord(value)) return value;
  const { container, sessionDir, queued, remote, ...run } = value;
  return run;
}

const tools: Tool[] = [
  getTool("list_catalog", "List writable Entire-native repositories and available Codex models.", "/api/catalog", {}, true),
  getTool("list_trails", "List open Trails scoped to the selected Entire repository.", "/api/trails", { repo: repos }, true),
  getTool("get_trail", "Read the Trail brief, base branch, and linked Changes.", "/api/trail", { repo: repos, trail }, true),
  {
    name: "list_runs", description: "List recent runner jobs, Change links, and worker capacity.",
    inputSchema: objectSchema({ limit: { type: "integer", minimum: 1, maximum: 100 } }, []),
    annotations: readOnly(false), request: () => ({ path: "/api/runs" }),
    result: (value, { limit = 20 }) => isRecord(value) && Array.isArray(value.runs)
      ? { ...value, runs: value.runs.slice(0, Number(limit)).map(safeRun) } : value,
  },
  {
    name: "get_run", description: "Read a specific run, including its review findings and published Change link.",
    inputSchema: objectSchema({ id }), annotations: readOnly(false),
    request: () => ({ path: "/api/runs" }),
    result: (value, args) => {
      const found = isRecord(value) && Array.isArray(value.runs)
        && value.runs.find((run) => isRecord(run) && run.id === args.id);
      if (!found) throw Error("Run not found");
      return safeRun(found);
    },
  },
  getTool("list_run_attempts", "List recorded attempts and usage for a run.", "/api/attempts", { id }),
  postTool("draft_plan", "Use Codex and read-only repository context to draft reviewable Trails from a brief.",
    objectSchema({ repo: repos, prompt: { type: "string", minLength: 1, maxLength: 6000 }, model }),
    (data) => ({ path: "/api/plans/draft", data, timeout: 330_000 })),
  postTool("file_trails", "File approved drafts as branchless Trails in Entire. Reuse the same request ID and drafts for retries.",
    objectSchema({ repo: repos, requestId: { type: "string", maxLength: 80, pattern: "^[a-zA-Z0-9-]{8,80}$" },
      items: { type: "array", minItems: 1, maxItems: 6, items: objectSchema({
        title: { type: "string", minLength: 1, maxLength: 120 },
        body: { type: "string", minLength: 1, maxLength: 1600 },
      }) },
    }), (data) => ({ path: "/api/plans/publish", data, timeout: 120_000 }), write(false, true)),
  postTool("queue_runs", "Queue up to four distinct Codex models on the same Trail, each with its own branch and Change.",
    objectSchema({ repo: repos, trail, models: { type: "array", items: model, minItems: 1, maxItems: 4, uniqueItems: true },
      test: testCommand, autoReview: { type: "boolean" } }, ["repo", "trail", "models"]),
    (args) => ({ path: "/api/runs", data: { test: "", ...args } })),
  runAction("review_run", "Queue a read-only review of a run's published commit.", "review"),
  runAction("fix_run", "Queue repairs for the recorded review findings and re-review the Change.", "fix", true),
  runAction("review_and_fix_run", "Queue a fresh review and up to three repair rounds on its Change.", "review-fix", true),
  runAction("follow_up_run", "Queue a new instruction against the existing published Change.", "followup", true),
  runAction("retry_publication", "Retry publication for a run with a partial or unattached result.", "retry"),
  runAction("cancel_run", "Cancel an active or queued run operation.", "cancel", true),
  getTool("list_epics", "List ordered Trail epics and the status of each step.", "/api/epics"),
  postTool("create_epic", "Queue an ordered epic. Each Trail starts after the previous Change is merged in Entire.",
    objectSchema({ name: { type: "string", minLength: 1, maxLength: 120 }, repo: repos, model,
      trails: { type: "array", minItems: 2, maxItems: 10, items: trail, uniqueItems: true }, test: testCommand,
    }, ["name", "repo", "model", "trails"]),
    (args) => ({ path: "/api/epics", data: { test: "", ...args } })),
  postTool("retry_epic", "Resume a blocked epic at its current step.", objectSchema({ id }),
    (args) => ({ path: "/api/epics/action", data: { ...args, action: "retry" } })),
  postTool("cancel_epic", "Stop scheduling subsequent steps of an epic.", objectSchema({ id }),
    (args) => ({ path: "/api/epics/action", data: { ...args, action: "cancel" } }), write(true)),
];

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validate(input: Input, value: unknown, label: string): void {
  if (input.type === "object" && isRecord(value)) {
    for (const key of input.required) if (!Object.hasOwn(value, key)) throw Error(`${label}.${key} is required`);
    for (const [key, entry] of Object.entries(value)) {
      if (!Object.hasOwn(input.properties, key)) throw Error(`${label}.${key} is not a supported argument`);
      validate(input.properties[key], entry, `${label}.${key}`);
    }
    return;
  }
  if (input.type === "boolean" && typeof value === "boolean") return;
  if (input.type === "integer" && typeof value === "number" && Number.isInteger(value)
    && value >= input.minimum && value <= input.maximum) return;
  if (input.type === "string" && typeof value === "string" && value.length <= input.maxLength
    && value.trim().length >= (input.minLength ?? 0) && !value.includes("\0")
    && (!input.pattern || new RegExp(input.pattern).test(value))) return;
  if (input.type === "array" && Array.isArray(value) && value.length >= input.minItems && value.length <= input.maxItems
    && (!input.uniqueItems || new Set(value).size === value.length)) {
    for (const [index, entry] of value.entries()) validate(input.items, entry, `${label}[${index}]`);
    return;
  }
  throw Error(`${label} does not match the tool input schema`);
}

export function runnerOrigin(port = process.env.PORT || "4173") {
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)
    throw Error("PORT must be a TCP port between 1 and 65535");
  return `http://127.0.0.1:${Number(port)}`;
}

async function runnerRequest(origin: string, { path, data, timeout = 30_000 }: Request, signal: AbortSignal, fetcher: typeof fetch) {
  let response: Response;
  try {
    response = await fetcher(origin + path, {
      method: data ? "POST" : "GET",
      headers: data ? { Origin: origin, "Content-Type": "application/json" } : undefined,
      body: data ? JSON.stringify(data) : undefined,
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") throw Error("Trail Runner did not respond in time");
    throw Error(`Cannot reach Trail Runner at ${origin}. Check that the dashboard is running on the same port.`);
  }
  const result: unknown = await response.json().catch(() => {
    throw Error("Trail Runner returned a response outside its JSON API");
  });
  if (!response.ok)
    throw Error(isRecord(result) && typeof result.error === "string" ? result.error : `Trail Runner returned HTTP ${response.status}`);
  return result;
}

const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
type RpcId = string | number;
const isId = (id: unknown): id is RpcId => typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
const reply = (id: RpcId, result: unknown) => ({ jsonrpc: "2.0", id, result });
const errorReply = (id: RpcId | null, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
const content = (text: string) => [{ type: "text", text }];

export function createMcpBridge(port?: string, fetcher = fetch) {
  const origin = runnerOrigin(port);
  const requests = new Map<RpcId, AbortController>();
  let version = "";
  let ready = false;
  async function handle(line: string) {
    let request: unknown;
    try { request = JSON.parse(line); }
    catch { return errorReply(null, -32700, "Parse error"); }
    if (!isRecord(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string")
      return errorReply(isRecord(request) && isId(request.id) ? request.id : null, -32600, "Invalid request");
    const { id: requestId, method, params } = request;
    if (requestId === undefined) {
      if (method === "notifications/initialized" && version) ready = true;
      if (method === "notifications/cancelled" && isRecord(params) && isId(params.requestId))
        requests.get(params.requestId)?.abort();
      return;
    }
    if (!isId(requestId)) return errorReply(null, -32600, "Invalid request ID");
    if (method === "ping") return reply(requestId, {});
    if (method === "initialize") {
      if (version || !isRecord(params) || typeof params.protocolVersion !== "string")
        return errorReply(requestId, -32602, "Expected one initialize request with a protocol version");
      version = versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0];
      return reply(requestId, {
        protocolVersion: version,
        capabilities: { tools: {} },
        serverInfo: { name: "trail-runner", version: "1.0.0" },
      });
    }
    if (!ready) return errorReply(requestId, -32002, "Complete the MCP initialization handshake first");
    if (method === "tools/list")
      return reply(requestId, { tools: tools.map(({ request, result, ...tool }) => tool) });
    if (method !== "tools/call") return errorReply(requestId, -32601, "Method not found");
    if (!isRecord(params) || typeof params.name !== "string" || (params.arguments !== undefined && !isRecord(params.arguments)))
      return errorReply(requestId, -32602, "Expected a tool name and an arguments object");
    const tool = tools.find((item) => item.name === params.name);
    if (!tool) return errorReply(requestId, -32602, "Unknown tool: " + params.name);
    if (requests.has(requestId)) return errorReply(requestId, -32600, "Request ID is already active");
    if (requests.size >= 8)
      return reply(requestId, { isError: true, content: content("Too many active calls. Retry when a call completes.") });
    const controller = new AbortController();
    requests.set(requestId, controller);
    try {
      const args = params.arguments ?? {};
      validate(tool.inputSchema, args, "arguments");
      let result = await runnerRequest(origin, tool.request(args), controller.signal, fetcher);
      if (controller.signal.aborted) return;
      if (tool.result) result = tool.result(result, args);
      const output = isRecord(result) ? result : { items: result };
      return reply(requestId, {
        content: content(JSON.stringify(output)),
        ...(version >= "2025-06-18" ? { structuredContent: output } : {}),
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      return reply(requestId, { isError: true, content: content(error instanceof Error ? error.message : String(error)) });
    } finally {
      requests.delete(requestId);
    }
  }
  function close() {
    for (const controller of requests.values()) controller.abort();
  }
  return { handle, close };
}

function stdio() {
  const bridge = createMcpBridge();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (line.trim()) void bridge.handle(line).then((response) => {
      if (response) process.stdout.write(JSON.stringify(response) + "\n");
    });
  });
  lines.on("close", bridge.close);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { stdio(); }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
