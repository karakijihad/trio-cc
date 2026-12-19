import {
  readFileSync,
  writeFileSync,
  readdirSync,
  statSync,
  openSync,
  readSync,
  closeSync,
  existsSync,
  renameSync,
  rmSync,
  realpathSync,
  appendFileSync,
  mkdirSync,
} from "node:fs";
import { join, resolve, sep, dirname, basename } from "node:path";
import { homedir } from "node:os";
import { makeEvent, eventsFile } from "./bus.mjs";
import { unifiedDiff } from "./diff.mjs";
import { runDir, trioDir } from "./paths.mjs";

// What Claude did during a run, read from the session transcript Claude Code
// already writes, instead of from a hook on every tool call. A hook started a
// node process after every tool call, message and subagent, in every session,
// audit or not; this reads only while a run is open, from trio's own process.
//
// Two callers. The viewer (`trio serve`) syncs about once a second so the
// Claude lanes stay live. `continue` syncs once before it adjudicates, so the
// next pass's brief sees every edit Claude made, with or without a viewer.
//
// Invariants, all at once:
// 1. Open runs only. The viewer syncs only while .trio/active names its run;
//    a finished run's log, or another run's, never grows from this session.
// 2. The run's window only. The sync `run` makes as it starts (`seed`)
//    begins every transcript that exists at its end. Every other read, a file
//    or session that appears later, or a run whose trail state is missing
//    (an update mid-run, a deleted file), reads from the start and keeps only
//    lines stamped at or after the run's startedAt.
// 3. Exactly once. A sync appends its events in one write and records its
//    offsets right after; each event also carries the id of the tool call or
//    line it came from, and an id already recorded is never recorded again,
//    so a re-read (a crash between the two writes, a replaced transcript, a
//    resumed session's copied history) cannot double an event.
// 4. One writer. The lock names its owner's pid and is taken over only from
//    a process that no longer exists; nobody removes a lock they do not own.
// 5. Right pass. The viewer stamps the marker's pass; `continue` stamps pass N
//    before the marker moves to N+1, and refuses to go on (exit 3, like any
//    busy run) rather than move on without the edits it was meant to read.
// 6. Results, not attempts. A tool call is recorded when its result arrives:
//    an Edit that failed is an error, never a file_change.
// 7. Scope. file_change only inside the run's target, never under .trio/,
//    compared through real paths.
// 8. Never fatal. The transcript format belongs to Claude Code: a line that
//    does not parse or has an unexpected shape is skipped. If the format
//    changes the Claude lanes go quiet; the audit still runs.
// 9. Cheap when idle. A tick that finds nothing new reads and writes nothing
//    but a few stats; the seen ids are capped at the most recent MAX_SEEN,
//    enough to cover any re-read.

export const TAP_CEILING_BYTES = 8 * 1024 * 1024;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_FILE = /^agent-([A-Za-z0-9_-]+)\.jsonl$/;
const CHUNK = 8 * 1024 * 1024;
const MAX_TEXT = 4000;
const MAX_SEEN = 5000;

export const isSessionId = (v) => typeof v === "string" && SESSION_ID.test(v);
const statePath = (dir) => join(dir, "claude-trail.json");
export const lockPath = (dir) => join(dir, "claude-trail.lock");
export const projectsDir = () =>
  join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");

function canonical(p) {
  const abs = resolve(String(p ?? ""));
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

function isWithin(parentDir, candidatePath) {
  if (!parentDir || !candidatePath) return false;
  const parent = canonical(parentDir);
  const child = canonical(candidatePath);
  return child === parent || child.startsWith(parent + sep);
}

// The real location of a path that may not exist yet: resolve the deepest
// existing ancestor and re-attach the rest.
function real(p) {
  let head = resolve(String(p ?? ""));
  const tail = [];
  for (;;) {
    try {
      return join(realpathSync.native(head), ...tail);
    } catch {
      const up = dirname(head);
      if (up === head) return null;
      tail.unshift(basename(head));
      head = up;
    }
  }
}

export function inScope(root, target, filePath) {
  const file = real(filePath);
  const realTarget = target && real(target);
  if (!file || !realTarget) return false;
  if (isWithin(real(trioDir(root)) ?? trioDir(root), file)) return false;
  return isWithin(realTarget, file);
}

const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

const alive = (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
};

// The pid a lock names; null when it names none (unreadable, or a write cut
// short), which counts as no live owner.
const lockOwner = (path) => {
  try {
    const pid = Number.parseInt(readFileSync(path, "utf8"), 10);
    return Number.isSafeInteger(pid) ? pid : null;
  } catch {
    return null;
  }
};
export const trailLockHolder = (root, runId) => lockOwner(lockPath(runDir(root, runId)));

function takeLock(dir) {
  const path = lockPath(dir);
  try {
    writeFileSync(path, String(process.pid), { flag: "wx" });
    return true;
  } catch {
    /* held, or left behind */
  }
  if (!existsSync(path)) return false;
  const owner = lockOwner(path);
  if (owner !== null && alive(owner)) return false;
  // Moved aside, not deleted, and only if what was moved is still the dead
  // owner's: a taker that lost the race puts a live lock straight back.
  const aside = `${path}.${process.pid}.dead`;
  try {
    renameSync(path, aside);
  } catch {
    return false;
  }
  if (lockOwner(aside) !== owner) {
    try {
      renameSync(aside, path);
    } catch {
      /* the owner's lock is gone; it will see that */
    }
    return false;
  }
  rmSync(aside, { force: true });
  try {
    writeFileSync(path, String(process.pid), { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

function releaseLock(dir) {
  if (lockOwner(lockPath(dir)) === process.pid) rmSync(lockPath(dir), { force: true });
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function sessionDir(state, sid) {
  const cached = state.sessionDirs[sid];
  if (cached && existsSync(join(cached, `${sid}.jsonl`))) return cached;
  let names;
  try {
    names = readdirSync(projectsDir());
  } catch {
    return null;
  }
  for (const name of names) {
    const d = join(projectsDir(), name);
    if (existsSync(join(d, `${sid}.jsonl`))) {
      state.sessionDirs[sid] = d;
      return d;
    }
  }
  return null;
}

// Every transcript of a session: the main one, then one per subagent.
function transcripts(state, sid) {
  const d = sessionDir(state, sid);
  if (!d) return [];
  const out = [{ path: join(d, `${sid}.jsonl`), lane: "claude:main", main: true }];
  const subs = join(d, sid, "subagents");
  let names = [];
  try {
    names = readdirSync(subs);
  } catch {
    /* no subagents yet */
  }
  for (const name of names.sort()) {
    const m = AGENT_FILE.exec(name);
    if (!m) continue;
    const meta = readJson(join(subs, name.replace(/\.jsonl$/, ".meta.json"))) ?? {};
    const type = typeof meta.agentType === "string" ? meta.agentType : "agent";
    out.push({
      path: join(subs, name),
      lane: `claude:${type}#${m[1].slice(0, 4)}`,
      main: false,
      agentType: type,
      agentId: m[1],
      finished: meta.finished === true,
    });
  }
  return out;
}

const sizeOf = (path) => {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
};

// Complete lines between `offset` and `size`, read in bounded chunks.
function* newLines(path, offset, size) {
  const fd = openSync(path, "r");
  try {
    let carry = Buffer.alloc(0);
    let pos = offset;
    while (pos < size) {
      const buf = Buffer.alloc(Math.min(CHUNK, size - pos));
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      pos += n;
      const all = Buffer.concat([carry, buf.subarray(0, n)]);
      const nl = all.lastIndexOf(0x0a);
      if (nl === -1) {
        carry = all;
        continue;
      }
      const end = pos - (all.length - nl - 1);
      yield { text: all.subarray(0, nl).toString("utf8"), end };
      carry = all.subarray(nl + 1);
    }
  } finally {
    closeSync(fd);
  }
}

const textOf = (content) =>
  (typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((c) => (c?.type === "text" ? c.text : "")).join("\n")
      : ""
  ).slice(0, MAX_TEXT);

// Only what toolEvent reads, so the pending map stays small.
function callOf(c) {
  const i = c.input ?? {};
  const pick = { file_path: i.file_path, pattern: i.pattern, url: i.url };
  if (c.name === "Edit") Object.assign(pick, { old_string: i.old_string, new_string: i.new_string });
  if (c.name === "Write") pick.content = i.content;
  if (c.name === "Bash") Object.assign(pick, { command: i.command, description: i.description });
  return { name: c.name, input: pick };
}

function toolEvent(root, target, { name, input = {} }) {
  if (name === "Edit" || name === "Write") {
    const file = input.file_path ?? "";
    if (!inScope(root, target, file)) return null;
    const diff =
      name === "Edit"
        ? unifiedDiff(file, input.old_string ?? "", input.new_string ?? "")
        : unifiedDiff(file, "", input.content ?? "");
    return { kind: "file_change", payload: { file, diff } };
  }
  if (name === "Bash")
    return {
      kind: "command_execution",
      payload: { command: input.command ?? "", description: input.description ?? "" },
    };
  return {
    kind: "tool_use",
    payload: { tool: name, target: input.file_path ?? input.pattern ?? input.url ?? "" },
  };
}

// The events one transcript line carries, each with the id that makes it
// unique. Mutates `pending` (tool calls whose result has not arrived) and
// `lane.lastText` (a subagent's latest words).
function lineEvents(root, target, t, lane, o, pending) {
  const out = [];
  const content = o?.message?.content;
  if (!Array.isArray(content)) return out;
  if (o.type === "assistant") {
    content.forEach((c, i) => {
      if (c?.type === "text" && typeof c.text === "string" && c.text.trim()) {
        if (t.main)
          out.push({
            id: `${o.uuid ?? `${o.timestamp}:${c.text.slice(0, 64)}`}:${i}`,
            kind: "agent_message",
            payload: { text: c.text.slice(0, MAX_TEXT) },
          });
        else if (!t.main) lane.lastText = c.text.slice(0, MAX_TEXT);
      } else if (c?.type === "tool_use" && typeof c.id === "string" && typeof c.name === "string") {
        pending[c.id] = callOf(c);
      }
    });
  } else if (o.type === "user") {
    for (const c of content) {
      if (c?.type !== "tool_result" || !pending[c.tool_use_id]) continue;
      const call = pending[c.tool_use_id];
      delete pending[c.tool_use_id];
      if (c.is_error) {
        out.push({ id: c.tool_use_id, kind: "error", payload: { tool: call.name, error: textOf(c.content) } });
      } else {
        const ev = toolEvent(root, target, call);
        if (ev) out.push({ id: c.tool_use_id, ...ev });
      }
    }
  }
  return out;
}

// Reads what Claude did since the last sync and appends it to the run's event
// log. `pass` stamps the new events (omitted: the pass of the last sync).
// `sessionId` adds that session to the run: a run continued from a resumed
// or forked session follows both. `wait` (the driver) waits up to `waitMs`
// for a sync another process is running. Returns how many events were
// appended, or null when the lock could not be had. Never throws.
export function syncClaudeTrail({
  root,
  runId,
  pass,
  sessionId = process.env.CLAUDE_CODE_SESSION_ID,
  wait = false,
  waitMs = 60_000,
  seed = false,
}) {
  const dir = runDir(root, runId);
  try {
    if (!existsSync(dir)) return 0;
    let locked = takeLock(dir);
    for (let waited = 0; !locked && wait && waited < waitMs; waited += 100) {
      sleep(100);
      locked = takeLock(dir);
    }
    if (!locked) return null;
    try {
      return syncLocked(root, runId, dir, pass, sessionId, seed);
    } finally {
      releaseLock(dir);
    }
  } catch {
    return 0;
  }
}

function syncLocked(root, runId, dir, pass, sessionId, seed) {
  const run = readJson(join(dir, "run.json")) ?? {};
  const saved = readJson(statePath(dir));
  let changed = !saved;
  const state = {
    sessions: [],
    sessionDirs: {},
    offsets: {},
    pending: {},
    lanes: {},
    seen: [],
    lastPass: 0,
    ...(saved ?? {}),
  };
  state.since ??= typeof run.startedAt === "string" ? run.startedAt : new Date().toISOString();
  if (isSessionId(sessionId) && !state.sessions.includes(sessionId)) {
    state.sessions.push(sessionId);
    changed = true;
  }
  if (Number.isSafeInteger(pass) && state.lastPass !== pass) {
    state.lastPass = pass;
    changed = true;
  }
  const seen = new Set(state.seen);

  const batch = [];
  const add = (lane, ts, { id, ...fields }) => {
    if (seen.has(id)) return;
    seen.add(id);
    const ev = makeEvent({ run: runId, pass: state.lastPass, lane, actor: "claude", ...fields });
    if (typeof ts === "string") ev.ts = ts;
    batch.push(JSON.stringify(ev) + "\n");
  };

  for (const sid of state.sessions) {
    for (const t of transcripts(state, sid)) {
      const size = sizeOf(t.path);
      if (size === null) continue;
      const lane = (state.lanes[t.path] ??= { started: false, stopped: false, lastText: "" });
      let offset = state.offsets[t.path] ?? (seed ? size : 0);
      if (size < offset) offset = 0; // replaced: re-read, the seen ids drop what was had
      for (const { text, end } of newLines(t.path, offset, size)) {
        for (const line of text.split("\n")) {
          let o;
          try {
            o = JSON.parse(line);
          } catch {
            continue;
          }
          if (typeof o?.timestamp !== "string" || o.timestamp < state.since) continue;
          if (!t.main && !lane.started) {
            lane.started = true;
            add(t.lane, o.timestamp, {
              id: `start:${t.agentId}`,
              kind: "subagent_start",
              payload: { agent_type: t.agentType, agent_id: t.agentId },
            });
          }
          for (const ev of lineEvents(root, run.target, t, lane, o, state.pending)) add(t.lane, o.timestamp, ev);
        }
        offset = end;
      }
      if (state.offsets[t.path] !== offset) {
        state.offsets[t.path] = offset;
        changed = true;
      }
      if (!t.main && t.finished && lane.started && !lane.stopped) {
        lane.stopped = true;
        add(t.lane, null, {
          id: `stop:${t.agentId}`,
          kind: "subagent_stop",
          payload: { agent_type: t.agentType, agent_id: t.agentId, result: lane.lastText },
        });
      }
    }
  }

  let appended = 0;
  if (batch.length) {
    changed = true;
    const full = (sizeOf(eventsFile(dir)) ?? 0) > TAP_CEILING_BYTES;
    if (!full) {
      mkdirSync(dir, { recursive: true });
      appendFileSync(eventsFile(dir), batch.join(""));
      appended = batch.length;
    }
  }
  if (changed) {
    state.seen = [...seen].slice(-MAX_SEEN);
    const tmp = statePath(dir) + ".tmp";
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, statePath(dir));
  }
  return appended;
}
