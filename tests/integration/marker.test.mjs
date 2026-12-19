// The run marker comes off only for the run that owns it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeMarker, trioDir } from "../../src/paths.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "trio-marker-"));
const activate = (root, runId) => {
  mkdirSync(trioDir(root), { recursive: true });
  writeFileSync(activeMarker(root), JSON.stringify({ run: runId, pass: 1 }));
};

// An orphaned worker finishing late must release its own lock, not the lock
// of whatever run claimed the marker after it.
test("removeMarker leaves a marker that names a different run alone", async () => {
  const { removeMarker } = await import("../../src/marker.mjs");
  const root = tmp();
  activate(root, "newer-run");
  assert.equal(removeMarker(root, "older-run"), false);
  assert.equal(existsSync(activeMarker(root)), true);
  assert.equal(removeMarker(root, "newer-run"), true);
  assert.equal(existsSync(activeMarker(root)), false);
});

// The likeliest thing standing there when an orphan finishes is the {run:null}
// a fresh claim writes before it has named its run.
test("removeMarker leaves an unnamed fresh claim alone", async () => {
  const { removeMarker } = await import("../../src/marker.mjs");
  const root = tmp();
  mkdirSync(trioDir(root), { recursive: true });
  writeFileSync(activeMarker(root), JSON.stringify({ run: null, pass: 0 }));
  assert.equal(removeMarker(root, "older-run"), false);
  assert.equal(existsSync(activeMarker(root)), true);
});

