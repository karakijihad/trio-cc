import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { runPass, finalizeRun, newRunId } from "./orchestrator.mjs";
import { buildLensPrompt, readPassResponse, claudeChanges } from "./prompt.mjs";
import {
  readReconcile,
  collectPasses,
  applyAdjudication,
  readVerdictsFile,
} from "./adjudicate.mjs";
import { validateFindings, isLive } from "./findings.mjs";
import { buildSettled } from "./settled.mjs";
import { codexUnavailable } from "./failure.mjs";
import { promote, promoteTarget, promotionDir } from "./promote.mjs";
import { readEvents, makeEvent, appendEvent } from "./bus.mjs";
import { syncClaudeTrail, trailLockHolder, lockPath } from "./claude-trail.mjs";
import { runDir, passDir, activeMarker, trioDir, isRunId } from "./paths.mjs";
import { archivedHint } from "./archive.mjs";
import { VERDICTS } from "./reconcile.mjs";
import {
  readMarker,
  writeMarker,
  removeMarker,
  removeMarkerOwnedBy,
  acquireWorkerLock,
  releaseWorkerLock,
} from "./marker.mjs";
import { DEFAULT_CONFIG } from "./config.mjs";

// The plugin's own version, read from its package.json relative to this
// module — not from the project being audited, whose cwd this code runs
// under — so run.json always names the Trio that actually produced it,
// wherever it is invoked from. Read once at load time: the version cannot
// change under a running process, and re-reading it per run would just be a
// file read nobody asked for.
const TRIO_VERSION = (() => {
  try {
    return (
      JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
        .version ?? null
    );
  } catch {
    return null;
  }
})();

// The durable half of cancellation: `trio cancel` signals the worker process,
// but a signal can be missed (the pid is gone, the kill is refused). The token
// is what a surviving worker checks before it writes anything else, so a
// cancelled run stays cancelled either way.
export const cancelToken = (root, runId) =>
  join(runDir(root, runId), "cancelled");

export const isCancelled = (root, runId) =>
  existsSync(cancelToken(root, runId));

// Claiming the marker IS the lock. Exclusive creation ("wx") is one atomic
// filesystem operation, so of two starts racing each other exactly one wins —
// a read-then-write guard cannot promise that, because both can read "absent"
// before either writes. The claim goes down before a run id exists; startRun
// rewrites it with the real id once the run directory is its own.
//
// An existing marker means one of four things: another start is mid-flight
// (run: null), a run is genuinely in progress, a run is parked between passes
// waiting to be adjudicated, or a claim was abandoned — by a crash, a kill, or
// a reboot. Two of those are stale and are cleared and retried: a marker whose
// run already reached a verdict, and one isAbandonedClaim identifies below. A
// marker naming a run id Trio did not mint is never touched at all.

// Did the process holding this claim die without releasing it? Both halves of
// the test are load-bearing.
//
// The pid being gone is not enough on its own: a run parked between passes has
// no process either — that is the ordinary awaiting_response state, where the
// worker has exited and the operator's session owes it a reply — and its lock
// has to keep holding or a second session would start on top of it.
//
// What separates the two is the pass on disk. A parked run always completed
// the pass its marker names, so pass-N/reconcile.json is there. A run killed
// mid-pass — a harness timeout, a crash, a SIGKILL, a reboot — never wrote it.
//
// Every uncertain answer is "not abandoned": a lock wrongly held costs one
// `/trio:cancel`, a lock wrongly broken costs two concurrent audits writing
// into one run directory.
function isAbandonedClaim(root, held) {
  const pid = Number.isSafeInteger(held.pid) && held.pid > 0 ? held.pid : null;
  if (!pid || pid === process.pid) return false;
  try {
    // Signal 0 tests for existence without delivering anything. ESRCH is the
    // only answer that means gone; EPERM means alive and not ours to inspect.
    process.kill(pid, 0);
    return false;
  } catch (err) {
    if (err.code !== "ESRCH") return false;
  }
  const pass = Number.isSafeInteger(held.pass) && held.pass > 0 ? held.pass : null;
  if (!pass) return false;
  return !existsSync(join(passDir(root, held.run, pass), "reconcile.json"));
}

// The count of passes that reached adjudication, from pass 1 up to the first
// one that has not. Needed only to fill in `passCount` on a run that is being
// closed out from the outside — its own bookkeeping never got to count them.
function completedPassCount(root, runId) {
  let passCount = 0;
  while (
    existsSync(join(passDir(root, runId, passCount + 1), "reconcile.json"))
  )
    passCount++;
  return passCount;
}

// Closes out a run that never reached its own verdict, recording it
// "cancelled" (or whatever `verdict` names) with however many passes it
// completed. Three callers were computing this by hand: a signal releasing
// its own claim, a reclaimed abandoned claim, and `trio cancel` itself — all
// of them "something outside the run is ending it, and it never got its own
// verdict."
export function finalizeIfUnfinished({ root, runId, verdict = "cancelled" }) {
  if (existsSync(join(runDir(root, runId), "verdict.json"))) return false;
  finalizeRun({
    root,
    runId,
    verdict,
    passCount: completedPassCount(root, runId),
  });
  return true;
}

// Release a claim this process owns, on the way out of a signal. process.exit
// skips the `finally` in startRun that would have done it, and on win32 no
// handler runs at all — so this is the graceful half, and isAbandonedClaim
// above is what covers a kill that gives no warning.
//
// Ownership is by pid, so a signal here can never free a concurrent run's
// lock. The verdict matters as much as the marker: the detached viewer polls
// for verdict.json before it closes, and a run that ends without one leaves a
// server listening for the rest of the session.
//
// Exported and pid-injectable because the alternative is testing it by
// signalling a real CLI process — which on win32 is TerminateProcess, so the
// handler that calls this would never run and the test would prove nothing.
export function releaseOwnClaim({ root, pid = process.pid } = {}) {
  // Two separate claims can both be this process's: the marker (which names
  // the run) and the worker lock (held for as long as it is actually running
  // a pass or finalizing). releaseWorkerLock is ownership-scoped by pid on
  // its own, so trying it unconditionally here is safe even when only the
  // marker turns out to be this process's, or neither does — a signal must
  // release whatever this process actually holds, not just one of the two.
  const lockReleased = releaseWorkerLock(root, pid);
  const held = readMarker(root);
  if (!held || held.pid !== pid) return lockReleased;
  const runId = isRunId(held.run) ? held.run : null;
  if (runId) finalizeIfUnfinished({ root, runId });
  // Compare-and-delete either way. A named claim is matched on its run id; an
  // unnamed one has no id to match, so it is matched on the pid that wrote it
  // — passing undefined here would delete whatever marker happened to be
  // standing, including a replacement another process had already claimed.
  if (runId) removeMarker(root, runId);
  else removeMarkerOwnedBy(root, pid);
  return true;
}

function claimActiveRun(root) {
  mkdirSync(trioDir(root), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSync(
        activeMarker(root),
        JSON.stringify({ run: null, pass: 0, pid: process.pid }),
        { flag: "wx" },
      );
      return { ok: true };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const held = readMarker(root);
      if (!held?.run) return { ok: false, runId: null, pass: null };
      // .trio/active is an ordinary file in the project, so its run id is
      // attacker-influencable — and every line below joins it into a path, one
      // of which creates a directory and writes a verdict into it. `../../..`
      // is how a crafted id escapes .trio/runs. An id Trio did not mint is
      // never reclaimed: refusing to start costs a `/trio:cancel`, writing
      // outside the run directory costs whatever was already there.
      if (!isRunId(held.run)) return { ok: false, runId: null, pass: null };
      if (!existsSync(join(runDir(root, held.run), "verdict.json"))) {
        if (!isAbandonedClaim(root, held))
          return { ok: false, runId: held.run, pass: held.pass ?? null };
        // Close the abandoned run out rather than orphaning it: its verdict is
        // what the detached viewer waits for before it stops listening, and a
        // run directory with no verdict reads as still in flight for ever.
        try {
          finalizeIfUnfinished({ root, runId: held.run });
        } catch {
          /* reclaiming the lock matters more than the epitaph */
        }
      }
      // Ownership-scoped, and that is the whole lock. Two starters can both
      // read the same stale marker; if the first clears it and wins the `wx`
      // race, an unscoped delete here would remove the *winner's* fresh claim
      // and let both proceed. removeMarker compares before it deletes, so the
      // loser's delete is a no-op and its next `wx` attempt fails honestly.
      removeMarker(root, held.run);
    }
  }
  return { ok: false, runId: null, pass: null };
}

// Timestamps alone are not collision-resistant — two runs inside the same
// second would share a directory and overwrite each other's artifacts. Suffix
// until the directory is genuinely new.
function uniqueRunId(root, base) {
  if (!existsSync(runDir(root, base))) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!existsSync(runDir(root, candidate))) return candidate;
  }
}

// Claude's blind audit, handed over as a file. Read before the pass runs,
// because the file having been written first is the only thing that makes the
// audit independent — Claude that has already read Codex's findings is not a
// second opinion, it is an echo. A bad file is refused loudly rather than
// dropped: a run that silently audits one lane while reporting two is worse
// than a run that will not start.
export function readClaudeFindings(path) {
  if (!path) return { ok: true, findings: null };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return { ok: false, error: `could not read ${path}: ${err.message}` };
  }
  const checked = validateFindings(parsed);
  if (!checked.ok)
    return { ok: false, error: `${path} has ${checked.reason}` };
  return { ok: true, findings: checked.findings };
}

function readRunJson(root, runId) {
  const parsed = JSON.parse(
    readFileSync(join(runDir(root, runId), "run.json"), "utf8"),
  );
  // scope is optional and only ever operator-supplied — an older run.json
  // simply has none, and every pass of it reviews the whole target as before.
  return {
    target: parsed.target,
    config: parsed.config,
    scope: typeof parsed.scope === "string" ? parsed.scope : null,
  };
}

// The one field `extend`'s own Codex-availability preflight needs (D-codex-
// preflight) — read defensively, because a run.json extend cannot even open
// is extend's own error to report (reopenRun's "No finished run to extend"),
// not this helper's to throw on first.
export function readRunTarget(root, runId) {
  try {
    return readRunJson(root, runId).target ?? null;
  } catch {
    return null;
  }
}

// The CLI-level adjudication gate for `continue` (D-adjudication-gate): a
// pass with live findings and no verdicts.json has never been looked at, and
// `continue` used to advance past it in silence — 26% of audited runs did,
// and 10 reached `ceiling_reached` having never been adjudicated at all.
// Read-only and cheap, so `commands/continue.mjs` runs it before claiming
// either lock; a refusal here costs nothing to undo.
//
// `unadjudicated` is the operator's explicit override (`--unadjudicated`):
// this returns null and lets the caller proceed, and applyAdjudication's own
// warning event and record mark (src/adjudicate.mjs) are what record that the
// override was used, once the pass this let through actually advances.
//
// Deliberately permissive on anything it cannot read: a marker naming
// something that is not a run id, or a pass whose record cannot be read, is
// a different failure with its own, better error — continueRun's own checks
// — and this must not shadow those with a worse one.
export function adjudicationGate({ root, runId, pass, unadjudicated = false }) {
  if (unadjudicated) return null;
  if (!isRunId(runId) || !Number.isSafeInteger(pass) || pass < 1) return null;
  let record;
  try {
    record = readReconcile(root, runId, pass);
  } catch {
    return null;
  }
  // Coverage, not existence: `{"verdicts": []}` is a file, and every finding
  // it leaves out stays unreviewed exactly as if there were none.
  const live = (record.findings ?? []).filter(isLive);
  // Only a recognised verdict counts: a hand-placed `{id}`, or one with an
  // invented verdict, is an entry and not a judgement.
  const judged = new Set(
    (readVerdictsFile(root, runId, pass)?.verdicts ?? [])
      .filter((v) => VERDICTS.includes(v?.verdict))
      .map((v) => v.id),
  );
  const unjudged = live.filter((f) => !judged.has(f.id));
  if (!unjudged.length) return null;
  const what = judged.size
    ? `pass-${pass}/verdicts.json leaves ${unjudged.length} of ${live.length} live finding(s) without a verdict`
    : `${live.length} live finding(s) and no usable pass-${pass}/verdicts.json`;
  return {
    pass,
    live: unjudged.length,
    error:
      `Pass ${pass} of ${runId} has ${what} — nobody has adjudicated them. Dispatch the ` +
      `trio-reconciler agent with its findings and write the reply with ` +
      `\`trio verdicts ${runId} ${pass}\`, or pass --unadjudicated to advance anyway.`,
  };
}

// `extend`'s own use of the same gate: it has to be checked on the pass
// `reopenRun` is about to reopen, which is derived from verdict.json exactly
// the way reopenRun itself derives it — a mismatch here would gate the wrong
// pass. Returns null (proceed) whenever the run cannot even be identified;
// reopenRun's own errors ("No finished run to extend", "Not a run id") are
// the right refusal for those, not this one.
export function extendAdjudicationGate({ root, runId, unadjudicated = false }) {
  if (unadjudicated) return null;
  if (!isRunId(runId)) return null;
  let verdict;
  try {
    verdict = JSON.parse(
      readFileSync(join(runDir(root, runId), "verdict.json"), "utf8"),
    );
  } catch {
    return null;
  }
  const claimed = verdict.passes;
  const pass =
    Number.isSafeInteger(claimed) && claimed > 0
      ? claimed
      : collectPasses(root, runId).length;
  if (!pass) return null;
  return adjudicationGate({ root, runId, pass, unadjudicated });
}

// Promotes a run that has already finished — what "yes, create it" runs, so
// the audit the operator just watched is written out too, not only the next
// one. `create` is the operator's answer: without it this is a dry no-op,
// because Trio does not make directories in a project on its own.
export function promoteRun({ root, config, runId, create = false }) {
  const verdictPath = join(runDir(root, runId), "verdict.json");
  let verdict;
  try {
    verdict = JSON.parse(readFileSync(verdictPath, "utf8")).verdict;
  } catch {
    return {
      ok: false,
      error: `no finished run at ${runId}.${archivedHint(root, runId)}`,
    };
  }

  // Before the directory is created, not only before writing into it: a
  // promoteTo leaving the project must not get as far as a mkdir.
  const allowed = promotionDir(root, config.artifacts.promoteTo);
  if (allowed.error) return { ok: false, error: allowed.error };

  const target = promoteTarget(root, config);
  if (!target.exists) {
    if (!create) return { ok: false, error: `${target.path} does not exist` };
    mkdirSync(target.absolute, { recursive: true });
  }

  const passes = collectPasses(root, runId);
  if (!passes.length) return { ok: false, error: `run ${runId} has no passes` };

  // promote() re-checks the codex/claude leaf directories and throws when one
  // is a link outside the project; the pre-check above only sees the base.
  // A refusal is an answer, not a crash — same as finalize treats it.
  let promoted;
  try {
    promoted = promote({ root, config, runId, passes, verdict });
  } catch (err) {
    return { ok: false, error: err.message };
  }
  return promoted
    ? { ok: true, created: !target.exists, promoted }
    : { ok: false, error: "promotion produced nothing" };
}

// The highest pass-<n>/reconcile.json under the run dir, or null if none.
function latestCompletedPass(root, runId) {
  let entries;
  try {
    entries = readdirSync(runDir(root, runId));
  } catch {
    return null;
  }
  const ns = entries
    .map((e) => e.match(/^pass-(\d+)$/))
    .filter(Boolean)
    .map((m) => Number(m[1]))
    .filter((n) => existsSync(join(passDir(root, runId, n), "reconcile.json")));
  return ns.length ? Math.max(...ns) : null;
}

// Finalization tail shared by every terminal outcome: writes verdict.json
// (via finalizeRun) — the correct verdict, once written, is never revisited
// — then promotes finished artifacts, and always clears the active marker
// in a finally. promote() is wrapped in its own try/catch: a promote
// failure (e.g. the promote root existing as a non-directory) must not be
// allowed to look like the whole run failed and overwrite a correct
// verdict.json with "failed" — it is logged as an error event instead and
// the run still reports its real, already-written verdict.
// `ceiling_reached` is two different situations wearing one word. A pass that
// closed twelve findings and opened eight is still converging and ran out of
// budget; a pass that closed nothing and opened the same eight is thrashing,
// and another pass buys nothing but spend. Only the operator can tell those
// apart, so the numbers go on the result and the skill asks once — the same
// shape as the promotion offer above, and for the same reason.
//
// Offered only at the ceiling with blocking findings still live: a run that
// converged has nothing to extend, and one that failed or was cancelled did
// not stop because of the ceiling.
// 64 runs took the offer; one converged clean. `closed`/`new` alone did not
// say why: they describe one pass in isolation, with nothing about whether
// this run has already spent an extension on the same question, or whether
// blocking is actually trending down across passes rather than just this
// one's own diff. `extensions`, `previousBlocking` and `recommend` below are
// the rest of that basis, computed once here so the skill (and any other
// caller) does not have to re-derive it from the raw pass records.
function extensionOffer({ root, runId, config, verdict, passes }) {
  if (verdict !== "ceiling_reached") return {};
  if (config.converge?.offerExtension === false) return {};
  const last = passes[passes.length - 1];
  if (!last) return {};
  const blockOn = config.converge?.blockOn ?? [];
  // isLive, not a bare verdict check: a duplicate or an id-matched carried
  // refute is not open work either, and an out-of-scope finding never counts
  // toward blocking convergence — so none of the three should read as a
  // reason to spend another pass.
  const blockingOf = (pass) =>
    (pass?.findings ?? []).filter(
      (f) => isLive(f) && !f.outOfScope && blockOn.includes(f.severity),
    );
  const blocking = blockingOf(last);
  if (!blocking.length) return {};

  // reopenRun (above) leaves pass-N/verdict-at-ceiling.json every time this
  // run was previously extended — the durable count a raw pass count cannot
  // give, since an extended run's own pass numbering does not reset.
  const extensions = passes.filter((p) =>
    existsSync(join(passDir(root, runId, p.pass), "verdict-at-ceiling.json")),
  ).length;

  // null, not 0, when there is no earlier pass: "no prior data" and "prior
  // data said zero blocking" are different claims, and `recommend` below
  // treats the former as no evidence against recommending.
  const previous = passes.length > 1 ? passes[passes.length - 2] : null;
  const previousBlocking = previous ? blockingOf(previous).length : null;

  const closed = last.diff?.closed?.length ?? 0;
  const newCount = last.diff?.new?.length ?? 0;

  return {
    extension: {
      offer: true,
      // Progress and churn, side by side: this is the whole basis for the
      // answer, so it travels with the question rather than being described.
      closed,
      new: newCount,
      blocking: blocking.length,
      passes: passes.length,
      nextMax: (config.maxIterations ?? passes.length) + 1,
      extensions,
      previousBlocking,
      // True only when the numbers actually say "worth it": this pass closed
      // more than it opened, blocking is down from the pass before it (or
      // there is no earlier pass to compare against), and this run has never
      // been extended before — an extension that already happened once with
      // nothing to show for it is thrashing, not progress, no matter what
      // this pass's own diff says.
      recommend:
        closed > newCount &&
        (previousBlocking === null || blocking.length < previousBlocking) &&
        extensions === 0,
    },
  };
}

// Reopens a run that stopped at the ceiling, for one more pass. Deliberately
// narrow: only `ceiling_reached` qualifies — a clean, failed, or cancelled
// run reached its verdict on the merits and is not the ceiling's business.
//
// The verdict is evidence and is never simply deleted: it moves into the pass
// that produced it, so the record still shows the run stopped at the ceiling
// and was extended, rather than pretending it never did.
export function reopenRun({
  root,
  runId,
  by = 1,
  hasClaudeFindings = false,
  run,
  pid = process.pid,
}) {
  if (!isRunId(runId)) return { ok: false, error: `Not a run id: ${runId}` };
  const verdictPath = join(runDir(root, runId), "verdict.json");
  let verdict;
  try {
    verdict = JSON.parse(readFileSync(verdictPath, "utf8"));
  } catch {
    return {
      ok: false,
      error: `No finished run to extend: ${runId}.${archivedHint(root, runId)}`,
    };
  }
  if (verdict.verdict !== "ceiling_reached")
    return {
      ok: false,
      error: `Only a run that stopped at the ceiling can be extended — ${runId} is "${verdict.verdict}".`,
    };

  // Asked here, before anything is claimed or torn open. continueRun refuses
  // a missing Claude lane too, but by then reopenRun has deleted the verdict,
  // raised the ceiling and taken the lock — so the same refusal arriving one
  // step later leaves the run in pieces. The cheap check goes first.
  const passCount = verdict.passes ?? collectPasses(root, runId).length;
  let lastPass = null;
  try {
    if (Number.isSafeInteger(passCount) && passCount > 0)
      lastPass = readReconcile(root, runId, passCount);
  } catch {
    // readReconcile throws on a missing or unreadable pass record, and this
    // runs outside the try below — an escaping throw would break reopenRun's
    // contract of always returning. An unreadable record is also not evidence
    // that there was no Claude lane, so it is left null and the run is
    // extended only on what can actually be established.
    lastPass = null;
  }
  if (lastPass?.claude && !hasClaudeFindings)
    return {
      ok: false,
      error:
        `Run ${runId} carries a Claude audit. Audit the scope again and pass ` +
        `--claude-findings, or its findings would be diffed as closed without ` +
        `anyone re-checking them.`,
    };

  // Nothing is touched unless this process owns the lock, exactly as a start
  // does: extending is starting more work on this project.
  const claim = claimActiveRun(root);
  if (!claim.ok)
    return {
      ok: false,
      inProgress: true,
      error: `A run is already in progress: ${claim.runId ?? "(unnamed)"}.`,
    };

  // And, exactly as a start does, nothing below is touched unless this
  // process also owns the worker lock — extending mutates the run's
  // artifacts (archives the ceiling verdict, raises maxIterations, removes
  // the old verdict) exactly as running a pass does.
  const lock = acquireWorkerLock({ root, runId, pass: passCount, run, pid });
  if (!lock.ok) {
    // The marker claim above is now orphaned — nothing will finish extending
    // to release it — so it comes off here, the same way a failed mutation
    // below releases it, or every later start, continue or extend would
    // refuse against a claim nothing owns.
    removeMarkerOwnedBy(root, process.pid);
    return {
      ok: false,
      status: "worker_busy",
      holder: lock.holder,
      error: `Cannot extend ${runId}: worker lock held by pid ${lock.holder?.pid} (run ${lock.holder?.run ?? "unnamed"}${Number.isSafeInteger(lock.holder?.pass) ? `, pass ${lock.holder.pass}` : ""}).`,
    };
  }

  try {
    const parsed = JSON.parse(
      readFileSync(join(runDir(root, runId), "run.json"), "utf8"),
    );
    // verdict.json is an ordinary file in the project, so its pass count is
    // not a number until it has been checked — and it is about to be joined
    // into a path that gets written to. finalizeRun always writes a plain
    // integer here; anything else was not written by Trio.
    const claimed = verdict.passes;
    const passes = Number.isSafeInteger(claimed) && claimed > 0
      ? claimed
      : collectPasses(root, runId).length;
    // Throw rather than return: this sits inside the try, and a bare return
    // here would skip the catch's release and leave the claim standing —
    // the same unreclaimable-lock defect this function was just fixed for,
    // reintroduced by the guard that was meant to harden it.
    if (!passes)
      throw new Error(`${runId} has no completed pass to extend`);

    parsed.config.maxIterations = (parsed.config.maxIterations ?? passes) + by;

    // Ordered so that every failure leaves a state something can recover, and
    // the cheapest-to-undo mutation goes first. The archive is additive. The
    // marker is named next, so from here the catch can always release it by
    // pid. run.json's raised ceiling comes after both, because a bump that
    // survived a failed extend would compound on the next attempt. Removing
    // the verdict is last: until it goes, continueRun reads the run as
    // already_finished and releases the claim by itself.
    writeFileSync(
      join(passDir(root, runId, passes), "verdict-at-ceiling.json"),
      JSON.stringify(verdict, null, 2) + "\n",
    );
    writeMarker(root, runId, passes);
    writeFileSync(
      join(runDir(root, runId), "run.json"),
      JSON.stringify(parsed, null, 2) + "\n",
    );
    rmSync(verdictPath, { force: true });
    return { ok: true, runId, maxIterations: parsed.config.maxIterations };
  } catch (err) {
    // By pid, not by run id. claimActiveRun above wrote an *unnamed* claim,
    // and writeMarker is the only line that ever names it — so on any throw
    // before that, removeMarker(root, runId) compares runId against a marker
    // whose run is still null, refuses, and silently leaves a claim that
    // isAbandonedClaim will not reclaim either (it requires pass > 0). One
    // failed extend would have locked the project out of every future run.
    removeMarkerOwnedBy(root, process.pid);
    return { ok: false, error: `Could not extend ${runId}: ${err.message}` };
  } finally {
    // Released either way, success or failure: continueRun (called right
    // after by the `extend` command) takes this lock fresh for the pass it
    // actually runs, and would otherwise refuse itself as busy.
    releaseWorkerLock(root, pid);
  }
}

function finalize({ root, runId, config, verdict, fixedUnverified = null }) {
  const passes = collectPasses(root, runId);
  try {
    finalizeRun({ root, runId, verdict, passCount: passes.length });

    // Did any lens actually audit anything? promote does not ask — it checks
    // that the promote directory exists and writes the report — so a run
    // where every lens died still produced `Docs/Audit/codex/<date>/audit-N.md`
    // headed "Codex Audit", listing a findings count, for an audit that never
    // happened. Read six weeks later there is nothing in it that says so.
    //
    // That is the conflation this codebase refuses everywhere else: a lane
    // that reported nothing is absent, not empty. An outage promoted as a
    // report is the same claim in document form, and it is worse, because the
    // document outlives the terminal that explained it.
    const audited = passes.some((p) =>
      (p.lenses ?? []).some((l) => l.status === "ok"),
    );

    let promoted = null;
    let promoteError = null;
    try {
      if (audited)
        promoted = promote({
          root,
          config,
          runId,
          passes,
          verdict,
          fixedUnverified,
        });
    } catch (err) {
      promoteError = err.message;
      appendEvent(
        runDir(root, runId),
        makeEvent({
          run: runId,
          pass: passes.length,
          lane: "trio",
          actor: "trio",
          kind: "error",
          payload: { error: `promote failed: ${err.message}` },
        }),
      );
    }
    return {
      status: "finished",
      verdict,
      runId,
      passes: passes.length,
      promoted,
      // Set only when the final pass's response.json marked something
      // `fixed`: that fix was never re-audited (finalizing means there is no
      // next pass to do it), and the verdict above is computed from the
      // pre-fix findings regardless — a blocking one marked fixed here still
      // holds the run open. This is the flag that tells the operator a
      // change landed after the last look, so a verification pass can be
      // offered rather than the fix silently going unchecked.
      ...(fixedUnverified?.count ? { fixedUnverified } : {}),
      // Two different silences, and they must not read alike. `offer` is what
      // tells Claude to ask once whether to create the directory; the operator
      // declining sets artifacts.offerToCreate false and this goes quiet for
      // good. But a run with no audit in it has nothing to promote *into* any
      // directory, so offering to create one would be asking the operator to
      // make a home for a document that should not be written.
      ...(promoted
        ? {}
        : {
            // A promotion that threw was refused — most often a path resolving
            // outside the project — and offering to create the directory for
            // it would ask the operator for an action that cannot succeed.
            promotion: promoteError
              ? {
                  skipped: true,
                  refused: true,
                  path: config.artifacts.promoteTo,
                  error: promoteError,
                  offer: false,
                }
              : audited
              ? {
                  skipped: true,
                  path: config.artifacts.promoteTo,
                  offer: config.artifacts.offerToCreate !== false,
                }
              : {
                  skipped: true,
                  reason: "no lens produced an audit — nothing to promote",
                  offer: false,
                },
          }),
      ...extensionOffer({ root, runId, config, verdict, passes }),
    };
  } finally {
    // Scoped to this run: an orphaned worker finishing late must release its
    // own lock, never the lock of whatever run claimed the marker after it.
    removeMarker(root, runId);
  }
}

// The "failed" tail (D13's carry-over): records an error event naming the
// cause, then finalizes as failed, and surfaces the cause on the result.
// startRun/continueRun must never reject, so nothing this calls is allowed
// to escape as a throw — if finalize() itself fails, the marker is still
// cleared (best-effort) and a safe "failed" result is returned regardless.
function finalizeFailed({ root, runId, config, err }) {
  try {
    const passes = collectPasses(root, runId);
    appendEvent(
      runDir(root, runId),
      makeEvent({
        run: runId,
        pass: passes.length,
        lane: "trio",
        actor: "trio",
        kind: "error",
        payload: { error: `run failed: ${err.message}` },
      }),
    );
    const result = finalize({ root, runId, config, verdict: "failed" });
    return { ...result, error: err.message };
  } catch (finalizeErr) {
    removeMarker(root, runId);
    return {
      status: "finished",
      verdict: "failed",
      runId,
      error: err.message,
      finalizeError: finalizeErr.message,
    };
  }
}

// Shared decision (D18): converged -> clean, ceiling hit -> ceiling_reached,
// otherwise null (caller proceeds — either to the next pass, or by
// returning awaiting_response if there is no next pass this invocation).
//
// Called from ONE position: after a pass's verdicts have been applied. That
// is what makes `ceiling_reached` here mean "Claude looked at these findings
// and they stand", and it is the difference this function used to elide —
// see justRanPass below.
function finalizeIfDone({
  root,
  runId,
  config,
  pass,
  converged,
  fixedUnverified = null,
}) {
  if (converged)
    return finalize({ root, runId, config, verdict: "clean", fixedUnverified });
  if (pass >= config.maxIterations)
    return finalize({
      root,
      runId,
      config,
      verdict: "ceiling_reached",
      fixedUnverified,
    });
  return null;
}

// Fixes response.json marked `fixed` for the pass Trio is about to finalize
// on. Read only from the caller that knows this might be the last pass —
// justRanPass never calls this, because a pass it just ran always came from
// a fresh audit, so anything fixed before it was already re-checked. Only
// continueRun's finalizeIfDone call sits at the point where a fix can land
// with no further pass to verify it.
function fixedUnverifiedIn(root, runId, pass) {
  const response = readPassResponse(root, runId, pass);
  const ids = (response?.findings ?? [])
    .filter((r) => r && typeof r === "object")
    .filter((r) => String(r.action ?? "").trim().toLowerCase() === "fixed")
    .map((r) => r.id)
    .filter((id) => typeof id === "string" && id);
  return ids.length ? { ids, count: ids.length } : null;
}

// Every lens failed, and for a reason that waiting will not fix — the account
// is out of usage, or its credentials were refused. The run is over; the only
// question left is what the operator wants to do instead.
//
// Finalized rather than parked. A run that audited nothing has nothing to
// adjudicate, and leaving it open would hold the project's lock while the
// operator decides — so `trio-solo`, the thing they are most likely to reach
// for next, would be blocked by the very run that failed.
//
// `codexUnavailable` on the result is what the skill reads to make the offer.
function codexIsOut({ root, runId, config, record }) {
  const out = codexUnavailable(record.lenses);
  if (!out) return null;
  appendEvent(
    runDir(root, runId),
    makeEvent({
      run: runId,
      pass: record.pass,
      lane: "trio",
      actor: "trio",
      kind: "error",
      payload: { error: `every lens failed: ${out.message}`, kind: out.kind },
    }),
  );
  return {
    ...finalize({ root, runId, config, verdict: "failed" }),
    codexUnavailable: out,
  };
}

// The other position: a pass has just finished and nobody has adjudicated it.
// `converged` here is computed from raw lens output, where every finding is
// `unreviewed` and therefore live — so one unreviewed `major` is enough to
// say "not converged", and at the ceiling that used to write
// `ceiling_reached` on the spot.
//
// That was the last pass being held to a different standard than every pass
// before it. Pass 1 is judged after Claude adjudicates it; the final pass was
// judged before, purely because the loop had run out of passes to spend. A
// run could close over findings that the reconciler would have refuted, and
// the extension offer's `closed`/`new` counts — the whole basis for deciding
// whether another pass is worth it — were counts of unreviewed claims.
//
// So a converged pass still finishes immediately (nothing is open, there is
// nothing to adjudicate), and everything else parks. `final` tells the caller
// this is the last pass the budget allows: adjudicate it, write the verdicts,
// and call `continue` once more to settle the run.
function justRanPass({ root, runId, config, pass, converged, record }) {
  if (converged) return finalize({ root, runId, config, verdict: "clean" });
  return {
    status: "awaiting_response",
    runId,
    pass,
    findings: record.findings,
    degraded: record.degraded,
    ...(pass >= config.maxIterations ? { final: true } : {}),
  };
}

// A lens name reaches two path joins here, and .trio/config.json is an
// ordinary file in the project — the same trust class as .trio/active, which
// this file already refuses to take a run id from unchecked. A name like
// `../../../../etc/passwd` would be read straight into the brief and sent to
// Codex, which is disclosure, not just a bad read. Names Trio ships and names
// an operator can sensibly write are both this shape; anything else is not a
// lens name and gets no file.
const LENS_NAME = /^[a-z][a-z0-9-]*$/;

function baseBrief(root, lens) {
  if (!LENS_NAME.test(String(lens?.name ?? "")))
    throw new Error(`not a lens name: ${lens?.name}`);
  const overridePath = join(trioDir(root), "lenses", `${lens.name}.md`);
  if (existsSync(overridePath)) return readFileSync(overridePath, "utf8");
  return readFileSync(
    new URL(`../lenses/${lens.name}.md`, import.meta.url),
    "utf8",
  );
}

// The pass-aware brief builder (D14): pass 1 (or no prior pass) is the
// lens's base brief unchanged; pass 2+ folds in that lens's own prior
// findings, Claude's file changes since, and Claude's response.json.
function briefFor(root, runId, scope, promoteTo, settled = []) {
  return (lens, pass, prevRecord) => {
    const brief = baseBrief(root, lens);
    if (pass <= 1 || !prevRecord)
      return buildLensPrompt({ brief, scope, promoteTo });
    return buildLensPrompt({
      brief,
      lens,
      pass,
      scope,
      settled,
      promoteTo,
      prior: {
        findings:
          prevRecord.lenses.find((l) => l.lens === lens.name)?.findings ?? [],
        changes: claudeChanges(readEvents(runDir(root, runId)), prevRecord.pass),
        response: readPassResponse(root, runId, prevRecord.pass),
      },
    });
  };
}


// Applies a per-run lens selection (optional `lenses`, D-lens-select) to a
// config before it is ever written to disk. `names` is an array of lens
// names or the string "all"; omitted/empty leaves config untouched (today's
// behavior). Returns { config } on success, or { error } naming the first
// unknown lens — callers must check for `error` before writing anything.
function applyLensSelection(config, names) {
  if (!names || (Array.isArray(names) && names.length === 0)) {
    return { config };
  }
  const known = config.codex.lenses.map((l) => l.name);
  if (names !== "all") {
    const unknown = names.find((n) => !known.includes(n));
    if (unknown) {
      return {
        error: `unknown lens: ${unknown}. known: ${known.join(", ")}`,
      };
    }
  }
  return {
    config: {
      ...config,
      codex: {
        ...config.codex,
        lenses: config.codex.lenses.map((l) => ({
          ...l,
          on: names === "all" ? true : names.includes(l.name),
        })),
      },
    },
  };
}

// Starts a run and executes pass 1 only (D18) — the audit loop yields back
// to the caller (Claude, via the CLI) so it can adjudicate, fix, and reply
// before pass 2. Everything the run needs lives on disk under
// .trio/runs/<runId>/ from here on; this call and any later continueRun
// call are independent CLI invocations.
export async function startRun({
  root,
  config,
  target,
  runLensFn,
  beforeFirstPass,
  now,
  lenses,
  scope = null,
  claudeFindingsPath = null,
  run,
  pid = process.pid,
}) {
  const selection = applyLensSelection(config, lenses);
  if (selection.error) return { status: "invalid_lenses", error: selection.error };
  config = selection.config;

  // Before the marker is claimed: a handover file that will not parse must
  // not cost a lock, let alone a wave of Codex processes.
  const claude = readClaudeFindings(claudeFindingsPath);
  if (!claude.ok) return { status: "invalid_findings", error: claude.error };

  // A pass with no lenses reviews nothing, finds nothing, and converges — so
  // an all-off config would report `clean` on the strength of no audit at all.
  // Refuse before the marker is claimed or anything is written.
  if (!config.codex.lenses.some((l) => l.on))
    return {
      status: "no_lenses",
      error:
        "No lenses are on, so a run would report clean without reviewing anything. Turn one on with `trio lens <name> on`, or pass --lenses.",
    };

  // Nothing below this line runs unless this process owns the marker.
  const claim = claimActiveRun(root);
  if (!claim.ok)
    return {
      status: "run_in_progress",
      runId: claim.runId,
      pass: claim.pass,
    };

  // And nothing below *this* line runs unless it also owns the worker lock.
  // The marker's own `wx` create only ever serializes starting a run — a
  // `continue` racing the tail of pass 1 would otherwise see no completed
  // pass on disk yet and finalize this run as failed out from under it.
  const lock = acquireWorkerLock({ root, runId: null, pass: 1, run, pid });
  if (!lock.ok) {
    // The marker claim above is now orphaned — nothing will ever run pass 1
    // to release it — so it comes off here, or every later start and
    // continue would refuse against a claim naming a run that never began.
    removeMarker(root);
    return { status: "worker_busy", ...lock };
  }

  let runId, dir;
  try {
    const startedAt = now ?? new Date();
    runId = uniqueRunId(root, newRunId(startedAt));
    dir = runDir(root, runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "run.json"),
      JSON.stringify(
        // scope is written even when null: `continue` is a separate CLI
        // invocation and run.json is the only place it can learn what this
        // run was pointed at. trioVersion is the plugin's own version at the
        // moment the run started — real data across 145 runs had no way to
        // tell which Trio produced a given run once the plugin had moved on.
        {
          runId,
          target,
          scope,
          startedAt: startedAt.toISOString(),
          config,
          trioVersion: TRIO_VERSION,
        },
        null,
        2,
      ) + "\n",
    );
    writeMarker(root, runId, 1);
    // Names this session as the run's and starts its transcripts where they
    // end now, so later syncs read only what happens from here on.
    syncClaudeTrail({ root, runId, pass: 1, seed: true });
  } catch (err) {
    // The claim is held but the run never existed — release it, or every
    // later start would refuse against a marker naming nothing.
    removeMarker(root);
    releaseWorkerLock(root, pid);
    return { status: "finished", verdict: "failed", runId: null, error: err.message };
  }

  try {
    if (beforeFirstPass) {
      try {
        await beforeFirstPass({ runId, dir });
      } catch {
        /* a viewer must never block a run */
      }
    }

    const { record, converged } = await runPass({
      config,
      target,
      root,
      runId,
      pass: 1,
      prevRecord: null,
      runLensFn,
      briefFor: briefFor(root, runId, scope, config.artifacts.promoteTo),
      claudeFindings: claude.findings,
    });

    // Cancelled mid-pass: the verdict is already on disk and is the
    // authority. Report it rather than asking Claude to adjudicate a run the
    // operator has ended.
    if (isCancelled(root, runId))
      return finalize({ root, runId, config, verdict: "cancelled" });

    const out = codexIsOut({ root, runId, config, record });
    if (out) return out;

    return justRanPass({ root, runId, config, pass: 1, converged, record });
  } catch (err) {
    return finalizeFailed({ root, runId, config, err });
  } finally {
    // Every exit past this point — clean, parked, failed, cancelled, or a
    // thrown error finalizeFailed itself could not recover from — releases
    // the worker lock. Held any longer and a legitimate `continue` on this
    // very run would refuse itself as busy forever.
    releaseWorkerLock(root, pid);
  }
}

// Reads the active run's latest completed pass, applies any adjudication
// Claude produced, re-evaluates convergence, and either finalizes or runs
// the next pass (D18). Never throws — every failure mode finalizes "failed".
export async function continueRun({
  root,
  runLensFn,
  claudeFindingsPath = null,
  run,
  pid = process.pid,
  // The same one-word Codex ping `run` makes before it spawns anything
  // (src/commands/context.mjs's codexRefusal) — defaulted to a no-op here so
  // every existing caller (including every test that calls continueRun
  // directly) is unaffected unless it opts in. commands/continue.mjs and
  // extend.mjs are the callers that pass the real one.
  codexRefusal = () => null,
}) {
  // The marker first: "there is nothing to continue" is the more useful
  // answer, and reporting a bad handover file instead sends the operator to
  // fix the wrong thing.
  const marker = readMarker(root);
  if (!marker) return { status: "no_active_run" };
  const claude = readClaudeFindings(claudeFindingsPath);
  if (!claude.ok) return { status: "invalid_findings", error: claude.error };
  const runId = marker.run;

  // The same contract the reclaim path above holds to, and for the same
  // reason: .trio/active is an ordinary file in the project, so its run id is
  // attacker-influencable, and every line below joins it into a path — one
  // that runPass creates directories under and writes a verdict into.
  // `../../..` is how a crafted id escapes .trio/runs. Refuse before the
  // first join, not after.
  if (!isRunId(runId))
    return {
      status: "invalid_marker",
      error:
        ".trio/active names a run id Trio did not mint — refusing to continue it. /trio:cancel clears the claim.",
    };

  // Selecting a pass, adjudicating it, and running or finalizing the next one
  // all mutate the run — and the marker's own `wx` create only ever
  // serialized *starting* one. Two `continue` calls on the same parked run,
  // or one racing the tail of a pass another process is still running, would
  // otherwise both read the same completed pass and both act on it. Nothing
  // past this line runs unless this process also owns the worker lock.
  const lock = acquireWorkerLock({ root, runId, pass: marker.pass ?? null, run, pid });
  if (!lock.ok) return { status: "worker_busy", ...lock };

  try {
    // Compare-and-set: `marker` above was read before this process owned the
    // worker lock, so it can already be stale by the time the lock is
    // actually granted — another process could have advanced this run, or
    // finalized it, in that gap. Nothing below may act on it until it is
    // re-read with the lock held, when nothing else can be changing it.
    const fresh = readMarker(root);
    if (!fresh || fresh.run !== runId)
      return {
        status: "run_advanced",
        error: `${runId} is no longer the active run — another process already advanced or finalized it.`,
      };

    // The overwrite guard needs neither config nor target, so it is checked
    // before run.json is even read — a corrupt run.json must never bypass it
    // and reach a code path that could rewrite an existing verdict.json.
    const verdictPath = join(runDir(root, runId), "verdict.json");
    if (existsSync(verdictPath)) {
      let parsed;
      try {
        parsed = JSON.parse(readFileSync(verdictPath, "utf8"));
      } catch {
        // The file is evidence — a corrupt verdict.json is never rewritten,
        // only reported as unknown.
        removeMarker(root, runId);
        return { status: "already_finished", verdict: "unknown" };
      }
      removeMarker(root, runId);
      return { status: "already_finished", verdict: parsed.verdict };
    }

    let target, config, scope;
    try {
      ({ target, config, scope } = readRunJson(root, runId));
    } catch (err) {
      return finalizeFailed({
        root,
        runId,
        config: DEFAULT_CONFIG,
        err: new Error(`could not read run.json: ${err.message}`),
      });
    }

    const N = latestCompletedPass(root, runId);
    if (N == null) {
      return finalizeFailed({
        root,
        runId,
        config,
        err: new Error("no completed pass found on disk (corrupt run state)"),
      });
    }

    // The other half of the compare-and-set: the pass this call is about to
    // build on must still be the one the marker (re-read under the lock)
    // names. It always will, absent a bug — the worker lock already rules
    // out a concurrent mutation — but a mismatch here is a clearer answer
    // than silently adjudicating a pass nobody asked this call to.
    if (fresh.pass !== N)
      return {
        status: "run_advanced",
        error: `Pass ${N} is no longer current (the marker names pass ${fresh.pass}) — another process already advanced or finalized this run.`,
      };

    if (isCancelled(root, runId))
      return finalize({ root, runId, config, verdict: "cancelled" });

    try {
      // Everything Claude did since pass N, Claude's fixes included, into the
      // event log before anything reads it: the next brief's "what changed"
      // section comes from there.
      if (syncClaudeTrail({ root, runId, pass: N, wait: true }) === null)
        return {
          status: "worker_busy",
          holder: { pid: trailLockHolder(root, runId), run: runId, pass: N },
          lock: lockPath(runDir(root, runId)),
        };
      const stored = readReconcile(root, runId, N);

      const { record, converged } = applyAdjudication({
        root,
        config,
        runId,
        pass: N,
        record: stored,
      });

      // Read regardless of whether this pass turns out to finalize: it is
      // cheap, and finalizeIfDone only carries it into a result when it
      // actually finalizes — a pass that goes on to N+1 gets a fresh audit
      // instead, which re-checks the fix properly.
      const fixedUnverified = fixedUnverifiedIn(root, runId, N);
      const done1 = finalizeIfDone({
        root,
        runId,
        config,
        pass: N,
        converged,
        fixedUnverified,
      });
      if (done1) return done1;

      // Only past this line is there going to be a pass N+1, and only a pass
      // N+1 needs a Claude lane. The guard used to run before adjudication, so
      // the settling call that closes a ceiling-reached run — which runs no
      // pass and needs no fresh audit — was refused for not carrying one.
      //
      // A lane that audited the previous pass and not this one is worse than a
      // lane that never ran. diffPasses compares this pass against the last, so
      // every Claude-only finding from pass N would appear in pass N+1's
      // `closed` column — reported fixed because nobody looked, which is the
      // precise failure the diff was rewritten to stop (see findings.mjs, run
      // 2026-08-01T12-27-09: 21 of 21 "closed", 14 still in the code).
      if (stored?.claude && !claude.findings)
        return {
          status: "claude_lane_missing",
          error:
            `Pass ${N} carried a Claude audit and this one does not. Its findings ` +
            `would be diffed as closed without anyone re-checking them. Audit the ` +
            `scope again and pass --claude-findings.`,
        };

      // Codex-availability preflight (D-codex-preflight): the same ping
      // `run` makes before its own first wave, run here right before pass
      // N+1's — an account spent between passes looks identical to a healthy
      // one until a lens actually tries it, and 17 of 180 runs hit "no usage
      // left" this way. Nothing about pass N+1 (the marker advance below, the
      // settled ledger, the lens wave) has happened yet, so a refusal here
      // costs nothing to undo — the marker still names pass N.
      const refused = codexRefusal(target);
      if (refused)
        return {
          status: "refused",
          reason: "codex_unavailable",
          codexUnavailable: refused,
        };

      writeMarker(root, runId, N + 1);

      // Built once, after applyAdjudication has folded pass N's verdicts into
      // its record, and handed to both consumers: the prompt (so a lens is told
      // what this run already settled) and the merge (so a re-raise carries that
      // history). Building it inside briefFor would re-read every prior pass
      // once per lens.
      const settled = buildSettled(root, runId, N);

      const { record: record2, converged: converged2 } = await runPass({
        config,
        target,
        root,
        runId,
        pass: N + 1,
        prevRecord: record,
        runLensFn,
        briefFor: briefFor(root, runId, scope, config.artifacts.promoteTo, settled),
        claudeFindings: claude.findings,
        settled,
      });

      if (isCancelled(root, runId))
        return finalize({ root, runId, config, verdict: "cancelled" });

      const out = codexIsOut({ root, runId, config, record: record2 });
      if (out) return out;

      return justRanPass({
        root,
        runId,
        config,
        pass: N + 1,
        converged: converged2,
        record: record2,
      });
    } catch (err) {
      return finalizeFailed({ root, runId, config, err });
    }
  } finally {
    releaseWorkerLock(root, pid);
  }
}
