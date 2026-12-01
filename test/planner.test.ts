import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const tools = `
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const journal = process.env.PLANNER_TEST_CALLS;
const state = process.env.PLANNER_TEST_TRAILS;
const print = (value) => console.log(JSON.stringify(value));
const note = (value) => fs.appendFileSync(journal, value + "\\n");
const remote = "entire://test.entire.com/et/project/repo";
switch (path.basename(process.argv[1])) {
  case "git":
    assert(args.includes("clone") && args.includes("--no-recurse-submodules"));
    assert(args.includes(remote));
    fs.mkdirSync(args.at(-1));
    note("clone");
    break;
  case "docker": {
    assert(args.includes("--read-only"));
    assert(args.some((arg) => arg.endsWith(":/work:ro")));
    assert(args.some((arg) => arg.endsWith(":/plan-schema.json:ro")));
    assert(args.includes("entire-runner:local"));
    assert(args.includes("--output-schema"));
    assert(args.includes("CODEX_API_KEY"));
    assert.equal(process.env.CODEX_API_KEY, "fixture-token");
    const brief = fs.readFileSync(0, "utf8");
    assert(brief.includes("This is the user brief"));
    const body = "## Acceptance\\n- The sample works.";
    const title = brief.includes("invalid response") ? "" : "Add the sample";
    print({type: "item.completed", item: {type: "command_execution", text: "noise"}});
    print({type: "item.completed", item: {type: "agent_message", text: JSON.stringify({items: [{title, body}]})}});
    break;
  }
  case "entire": {
    if (args[0] === "repo" && args[1] === "view") {
      print({placements: [{role: "primary", cloneUrl: remote}]});
      break;
    }
    const trails = JSON.parse(fs.readFileSync(state, "utf8"));
    if (args[1] === "list") {
      assert(args.includes("--repo") && args.includes("--project"));
      print(args.includes("--page-token") ? {items: trails} : {items: [], nextPageToken: "another-page"});
      break;
    }
    assert(args[1] === "create" && args.includes("--no-branch"));
    const title = args.find((arg) => arg.startsWith("--title=")).slice(8);
    const body = args.find((arg) => arg.startsWith("--body=")).slice(7);
    note(title);
    if (title === "Rejected") {
      console.error("create repository-scoped trail: validation failed; no trail was created");
      process.exit(1);
    }
    if (title === "Unconfirmed") {
      console.error("connection interrupted");
      process.exit(1);
    }
    const number = trails.length + 1;
    const trail = {id: String(number).padStart(26, "0"), number, body};
    fs.writeFileSync(state, JSON.stringify([...trails, trail]));
    if (title === "Lost reply") {
      console.error("connection interrupted after Entire accepted the request");
      process.exit(1);
    }
    print(trail);
    break;
  }
  default: throw Error("Unexpected fake tool");
}
`;

test("drafts inside Docker and files selected Trail drafts without duplicate retries", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "trail-planner-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  await mkdir(bin);
  for (const name of ["entire", "git", "docker"])
    await writeFile(join(bin, name), `#!${process.execPath}\n${tools}`, { mode: 0o700 });
  const calls = join(dir, "calls");
  const trails = join(dir, "trails");
  await writeFile(trails, "[]");
  Object.assign(process.env, {
    RUNNER_DATA: dir,
    OPENAI_API_KEY: "fixture-token",
    PLANNER_TEST_CALLS: calls,
    PLANNER_TEST_TRAILS: trails,
    PATH: `${bin}:${process.env.PATH}`,
  });
  const { draftPlan, publishPlan } = await import("../planner.ts");
  const repo = "et/project/repo";
  const model = "fixture-model";
  const draft = await draftPlan({ repo, model, prompt: "This is the user brief" });
  assert.deepEqual(draft, { items: [{ title: "Add the sample", body: "## Acceptance\n- The sample works." }] });
  await assert.rejects(draftPlan({ repo, model, prompt: "This is the user brief with an invalid response" }), /outside the title/);
  assert.equal((await readdir(dir)).some((entry) => entry.startsWith("planner-")), false);

  const items = [
    ...draft.items,
    { title: "Lost reply", body: "The server accepted this one" },
    { title: "Rejected", body: "The server refused this one" },
    { title: "Unconfirmed", body: "The outcome is unknown" },
  ];
  const requestId = "fixture-plan-1";
  const filing = await publishPlan({ repo, requestId, items });
  assert.equal(filing.requestId, requestId);
  assert.deepEqual(filing.items.map((item) => item.trail?.number), [1, 2, undefined, undefined]);
  assert.match(filing.items[2].error || "", /no trail was created/);
  assert.equal(filing.items[3].uncertain, true);

  const retry = await publishPlan({ repo, requestId, items: [items[3], items[1], items[0], items[2]] });
  assert.deepEqual(retry.items.map((item) => item.trail?.number), [undefined, 2, 1, undefined]);
  assert.equal(retry.items[0].uncertain, true);
  assert.deepEqual((await readFile(calls, "utf8")).trim().split("\n"), [
    "clone", "clone", "Add the sample", "Lost reply", "Rejected", "Unconfirmed", "Rejected",
  ]);
  await assert.rejects(publishPlan({ repo, items: [items[0], items[0]] }), /duplicate Trail/);
  await assert.rejects(publishPlan({ repo, items: [{ title: "", body: "invalid" }] }), /single-line title/);
});
