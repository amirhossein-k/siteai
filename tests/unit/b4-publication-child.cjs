"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

const fs = require("node:fs");
const path = require("node:path");

const [helperPath, manifestPath, mode, releasePath] = process.argv.slice(2);
const write = fs.writeSync;
function trace(event, data = {}) {
  write(1, `${JSON.stringify({ event, pid: process.pid, ...data })}\n`);
}
function waitForRelease() {
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(releasePath)) {
    if (Date.now() >= deadline) {
      trace("BARRIER_TIMEOUT");
      process.exitCode = 70;
      return false;
    }
  }
  return true;
}

trace("START", { args: process.argv.slice(2) });
const originalRename = fs.renameSync;
fs.renameSync = (source, destination) => {
  const sourcePath = path.resolve(source);
  const destinationPath = path.resolve(destination);
  trace("RENAME_ENTER", { source: sourcePath, destination: destinationPath });
  if (mode === "BEFORE") {
    trace("BARRIER_BEFORE", { destination: destinationPath });
    if (!waitForRelease()) return;
  }
  const result = originalRename(source, destination);
  trace("RENAME_RETURN", { destination: destinationPath });
  if (mode === "AFTER") {
    trace("BARRIER_AFTER", { destination: destinationPath });
    waitForRelease();
  }
  return result;
};

let result;
try {
  const helper = require(helperPath);
  trace("MODULE_LOADED");
  result = helper.beginRecoveryManifestAttempt({
    manifestPath,
    attemptId: "child-attempt",
    entries: [{
      suiteName: "b4-child",
      runId: "child-run",
      bucket: "synthetic-bucket",
      key: "public/images/2025/01/02/child-fmt-blue.png",
      namespace: "public/images",
      failureClass: "cleanup-pending",
      failureReason: "child-test",
      storageResult: "unknown",
      databaseResult: "unknown",
      attemptId: "child-attempt",
      state: "cleanup-pending",
    }],
  });
  trace("API_RESULT", result);
  if (!result.ok) process.exitCode = 1;
} catch (error) {
  trace("ERROR", { name: error?.name, message: error?.message });
  process.exitCode = 1;
}
