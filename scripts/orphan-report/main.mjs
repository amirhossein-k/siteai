// Entry for the orphan reporter (spawned by scripts/report-storage-orphans.js
// with Node's native TS stripping + the "@/..." resolver hook).
import { runStorageOrphanReport } from "@/lib/storage-orphan-report";

const args = process.argv.slice(2);
let outPath;
if (args.length > 0) {
  if (args[0] !== "--out" || !args[1]) {
    console.error("Usage: node scripts/report-storage-orphans.js [--out <report.json>]");
    process.exit(1);
  }
  outPath = args[1];
}

try {
  const { report, writtenTo } = await runStorageOrphanReport({ outPath });
  console.log(JSON.stringify(report, null, 2));
  if (writtenTo) {
    console.error(`[orphan-report] written to ${writtenTo}`);
  }
  const { summary } = report;
  console.error(
    `[orphan-report] records=${summary.totalFileRecords} uniqueKeys=${summary.uniqueKeys} ` +
      `referenced=${summary.registeredReferenced} orphanCandidate=${summary.registeredOrphanCandidate} ` +
      `unknown=${summary.unknown} marked=${summary.marked} duplicateKeys=${summary.duplicateKeys}`
  );
} catch (error) {
  console.error(
    `[orphan-report] FAILED: ${error instanceof Error ? error.message : "unknown error"}`
  );
  process.exitCode = 1;
}
