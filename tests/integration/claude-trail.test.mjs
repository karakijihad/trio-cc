// What Claude did during a run reaches the event log from its session
// transcript, with no hook on Claude's tool calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncClaudeTrail, TAP_CEILING_BYTES } from "../../src/claude-trail.mjs";
import { readEvents, eventsFile } from "../../src/bus.mjs";
import { claudeChanges } from "../../src/prompt.mjs";
import { runDir, trioDir } from "../../src/paths.mjs";

const SID = "11111111-2222-3333-4444-555555555555";
const STARTED = "2026-12-19T10:00:00.000Z";
const AFTER = "2026-12-19T10:05:00.000Z";
const BEFORE = "2026-12-19T09:00:00.000Z";

const tmp = (p) => mkdtempSync(join(tmpdir(), p));

function setup({ target } = {}) {
  const root = tmp("trio-trail-");
  const config = tmp("trio-claude-");
  process.env.CLAUDE_CONFIG_DIR = config;
  const project = join(config, "projects", "some-project");
  mkdirSync(project, { recursive: true });
  const dir = runDir(root, "r1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.json"), JSON.stringify({ target: target ?? root, startedAt: STARTED }));
  const main = join(project, `${SID}.jsonl`);
  writeFileSync(main, "");
  // What startRun does: name the session and start its transcripts here.
  syncClaudeTrail({ root, runId: "r1", pass: 1, sessionId: SID, seed: true });
  return { root, dir, project, main };
}

const line = (file, o) => appendFileSync(file, JSON.stringify(o) + "\n");
const call = (file, id, name, input, ts = AFTER) =>
  line(file, { type: "assistant", timestamp: ts, message: { content: [{ type: "tool_use", id, name, input }] } });
const result = (file, id, { error = false, text = "done", ts = AFTER } = {}) =>
  line(file, {
    type: "user",
    timestamp: ts,
    message: { content: [{ type: "tool_result", tool_use_id: id, is_error: error, content: text }] },
  });
const sync = (root, pass = 1) => syncClaudeTrail({ root, runId: "r1", pass, sessionId: SID });

test("a command, an edit inside the target and a failed call reach the log once", () => {
  const { root, dir, main } = setup();
  call(main, "t1", "Bash", { command: "npm test", description: "run tests" });
  result(main, "t1");
  call(main, "t2", "Edit", { file_path: join(root, "src", "a.mjs"), old_string: "a\n", new_string: "b\n" });
  result(main, "t2");
  call(main, "t3", "Edit", { file_path: join(root, "src", "b.mjs"), old_string: "x", new_string: "y" });
  result(main, "t3", { error: true, text: "old_string not found" });
  line(main, { type: "assistant", timestamp: AFTER, message: { content: [{ type: "text", text: "Fixed it." }] } });

  assert.equal(sync(root), 4);
  assert.equal(sync(root), 0, "a second sync with nothing new appends nothing");
  const kinds = readEvents(dir).map((e) => `${e.lane} ${e.kind}`);
  assert.deepEqual(kinds, [
    "claude:main command_execution",
    "claude:main file_change",
    "claude:main error",
    "claude:main agent_message",
  ]);
  const changes = claudeChanges(readEvents(dir), 1);
  assert.equal(changes.length, 1, "the failed edit is not reported as a change");
  assert.match(changes[0].diff, /^\+b$/m);
});

test("history from before the run started never reaches the log", () => {
  const { root, dir, main } = setup();
  call(main, "old", "Bash", { command: "rm -rf build" }, BEFORE);
  result(main, "old", { ts: BEFORE });
  assert.equal(sync(root), 0);
  assert.deepEqual(readEvents(dir), []);
});

test("a call whose result lands in a later sync is recorded then, stamped with that sync's pass", () => {
  const { root, dir, main } = setup();
  call(main, "t1", "Edit", { file_path: join(root, "f.txt"), old_string: "", new_string: "x" });
  sync(root, 1);
  result(main, "t1");
  sync(root, 2);
  const [ev] = readEvents(dir);
  assert.equal(ev.kind, "file_change");
  assert.equal(ev.pass, 2);
});

test("a line still being written is picked up whole on the next sync", () => {
  const { root, dir, main } = setup();
  const full = JSON.stringify({
    type: "assistant",
    timestamp: AFTER,
    message: { content: [{ type: "text", text: "half then whole" }] },
  });
  appendFileSync(main, full.slice(0, 20));
  assert.equal(sync(root), 0);
  appendFileSync(main, full.slice(20) + "\n");
  assert.equal(sync(root), 1);
  assert.equal(readEvents(dir)[0].payload.text, "half then whole");
});

test("edits outside the target or under .trio/ are dropped", () => {
  const target = tmp("trio-target-");
  const { root, dir, main } = setup({ target });
  call(main, "t1", "Write", { file_path: join(tmp("elsewhere-"), "x.txt"), content: "x" });
  result(main, "t1");
  call(main, "t2", "Write", { file_path: join(trioDir(root), "runs", "r1", "x.json"), content: "{}" });
  result(main, "t2");
  call(main, "t3", "Write", { file_path: join(target, "kept.txt"), content: "k" });
  result(main, "t3");
  sync(root);
  assert.deepEqual(readEvents(dir).map((e) => e.payload.file), [join(target, "kept.txt")]);
});

test("an edit through a link into .trio/ is dropped", (t) => {
  const { root, dir, main } = setup();
  mkdirSync(trioDir(root), { recursive: true });
  try {
    symlinkSync(trioDir(root), join(root, "door"), "junction");
  } catch {
    t.skip("links unavailable here");
    return;
  }
  call(main, "t1", "Write", { file_path: join(root, "door", "x.json"), content: "{}" });
  result(main, "t1");
  sync(root);
  assert.deepEqual(readEvents(dir), []);
});

test("a subagent gets its own lane, with a start, its tool calls and a stop carrying its last words", () => {
  const { root, dir, project } = setup();
  const subs = join(project, SID, "subagents");
  mkdirSync(subs, { recursive: true });
  const file = join(subs, "agent-abcd1234.jsonl");
  const meta = join(subs, "agent-abcd1234.meta.json");
  writeFileSync(meta, JSON.stringify({ agentType: "trio-lens", finished: false }));
  call(file, "s1", "Grep", { pattern: "TODO" });
  result(file, "s1");
  line(file, { type: "assistant", timestamp: AFTER, message: { content: [{ type: "text", text: "Two findings." }] } });
  sync(root);
  writeFileSync(meta, JSON.stringify({ agentType: "trio-lens", finished: true }));
  sync(root);
  sync(root);
  const evs = readEvents(dir);
  assert.deepEqual(
    evs.map((e) => `${e.lane} ${e.kind}`),
    ["claude:trio-lens#abcd subagent_start", "claude:trio-lens#abcd tool_use", "claude:trio-lens#abcd subagent_stop"],
  );
  assert.equal(evs[2].payload.result, "Two findings.");
});

test("the trail stops appending once the log is oversized", () => {
  const { root, dir, main } = setup();
  writeFileSync(eventsFile(dir), "x".repeat(TAP_CEILING_BYTES + 1));
  call(main, "t1", "Bash", { command: "ls" });
  result(main, "t1");
  assert.equal(sync(root), 0);
});

test("a session id that is not one is ignored, and a missing transcript is not an error", () => {
  const { root, dir } = setup();
  assert.equal(syncClaudeTrail({ root, runId: "r1", pass: 1, sessionId: "../../etc" }), 0);
  assert.equal(syncClaudeTrail({ root, runId: "r1", pass: 1, sessionId: "99999999-2222-3333-4444-555555555555" }), 0);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "claude-trail.json"), "utf8")).sessions, [
    SID,
    "99999999-2222-3333-4444-555555555555",
  ]);
});

test("a sync held by a live process is skipped, not doubled", () => {
  const { root, dir, main } = setup();
  writeFileSync(join(dir, "claude-trail.lock"), String(process.ppid));
  call(main, "t1", "Bash", { command: "ls" });
  result(main, "t1");
  assert.equal(sync(root), null);
  assert.deepEqual(readEvents(dir), []);
  assert.equal(readFileSync(join(dir, "claude-trail.lock"), "utf8"), String(process.ppid), "nobody removes a lock they do not own");
});

test("a lock left by a process that no longer exists is taken over", () => {
  const { root, dir, main } = setup();
  writeFileSync(join(dir, "claude-trail.lock"), "2147483646");
  call(main, "t1", "Bash", { command: "ls" });
  result(main, "t1");
  assert.equal(sync(root), 1);
});

test("a re-read never doubles an event: lost offsets, a replaced transcript", () => {
  const { root, dir, main } = setup();
  call(main, "t1", "Edit", { file_path: join(root, "a.txt"), old_string: "", new_string: "x" });
  result(main, "t1");
  assert.equal(sync(root), 1);
  const state = join(dir, "claude-trail.json");
  const s = JSON.parse(readFileSync(state, "utf8"));
  s.offsets = {};
  writeFileSync(state, JSON.stringify(s));
  assert.equal(sync(root), 0, "offsets lost after the append");
  writeFileSync(main, "");
  call(main, "t1", "Edit", { file_path: join(root, "a.txt"), old_string: "", new_string: "x" });
  result(main, "t1");
  call(main, "t2", "Bash", { command: "ls" });
  result(main, "t2");
  assert.equal(sync(root), 1, "only the new call");
  assert.equal(claudeChanges(readEvents(dir), 1).length, 1);
});

test("a run starts its transcripts where they end, whatever their timestamps", () => {
  const root = tmp("trio-trail-");
  const config = tmp("trio-claude-");
  process.env.CLAUDE_CONFIG_DIR = config;
  const project = join(config, "projects", "p");
  mkdirSync(project, { recursive: true });
  const dir = runDir(root, "r1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.json"), JSON.stringify({ target: root, startedAt: STARTED }));
  const main = join(project, `${SID}.jsonl`);
  call(main, "early", "Bash", { command: "echo before the first sync" });
  result(main, "early");
  assert.equal(syncClaudeTrail({ root, runId: "r1", pass: 1, sessionId: SID, seed: true }), 0);
  assert.deepEqual(readEvents(dir), []);
});

test("a run with no trail yet, as after an update mid-run, keeps every step since it started", () => {
  const { root, dir, main } = setup();
  rmSync(join(dir, "claude-trail.json"));
  call(main, "fix", "Edit", { file_path: join(root, "a.txt"), old_string: "", new_string: "fixed" });
  result(main, "fix");
  call(main, "old", "Bash", { command: "echo before" }, BEFORE);
  result(main, "old", { ts: BEFORE });
  assert.equal(sync(root, 2), 1);
  assert.equal(claudeChanges(readEvents(dir), 2).length, 1);
});

test("hooks.json registers nothing that runs while Claude works", () => {
  const hooks = JSON.parse(readFileSync(new URL("../../hooks/hooks.json", import.meta.url), "utf8")).hooks;
  assert.deepEqual(Object.keys(hooks), ["SessionStart"]);
});
