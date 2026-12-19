import { loadConfig } from "../config.mjs";
import { start } from "../serve.mjs";
import { existsSync } from "node:fs";
import { runDir, isRunId } from "../paths.mjs";
import { archivedHint } from "../archive.mjs";
import { readMarker } from "../marker.mjs";
import { syncClaudeTrail } from "../claude-trail.mjs";

// `trio serve [runId] [--auto-exit]`
export default async function serveCommand({ root, rest, out, activeRun }) {
  const config = loadConfig(root);
  const runId = rest.find((a) => !a.startsWith("-")) ?? activeRun();
  if (!runId) {
    out("No active run — pass a run id.");
    process.exitCode = 1;
    return;
  }
  if (!isRunId(runId)) {
    out(`Not a run id: ${runId}`);
    process.exitCode = 2;
    return;
  }
  if (!existsSync(runDir(root, runId))) {
    out(`No such run: ${runId}.${archivedHint(root, runId)}`);
    process.exitCode = 1;
    return;
  }
  const { server, url } = await start({
    runDirPath: runDir(root, runId),
    port: config.view.port,
    autoExit: rest.includes("--auto-exit"),
  });
  // Keeps the Claude lanes live: what this session does is read from its
  // transcript about once a second, for as long as the viewer is open.
  // Only while the run is open: once its marker is gone, or names another
  // run, this session's work is no longer this run's.
  const tick = () => {
    const m = readMarker(root);
    if (m?.run === runId) syncClaudeTrail({ root, runId, pass: m.pass });
  };
  tick();
  const timer = setInterval(tick, 1000);
  timer.unref();
  server.on("close", () => clearInterval(timer));
  out(url);
}
