import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import mongoose from "mongoose";

/**
 * MARLOO — isolated real-MongoDB harness for integration tests.
 *
 * SAFETY (owner-authorized scope, never weakened):
 *   - The harness starts its OWN throwaway `mongod`, bound to 127.0.0.1 only,
 *     on port 27018 only. It NEVER touches the pre-existing service on 27017.
 *   - The connection URI is built from a literal loopback prefix. The harness
 *     NEVER reads MONGODB_URI, .env.local or any other env value, so it cannot
 *     be redirected to Production by the environment.
 *   - If port 27018 is busy, setup ABORTS — there is no fallback to 27017.
 *   - If the temp dbpath already exists, setup ABORTS — never reuse data.
 *   - Only the PID recorded in the state file is ever stopped, and only the
 *     temp dbpath this run created is deleted.
 *   - Every test file gets its own `it_<...>` database, dropped after the file.
 *
 * Gating: nothing happens unless INTEGRATION_MONGO=1.
 *
 * External mode (CI): INTEGRATION_MONGO_EXTERNAL=1 means a mongod is ALREADY
 * listening on 127.0.0.1:27018 (e.g. a GitHub Actions `mongo:7` service
 * container mapped to 27018) and must NOT be spawned or stopped by the
 * harness. Startup still FAILS CLOSED if nothing answers on that exact
 * loopback endpoint — there is no spawn fallback and no fallback port/URI.
 */

export const INTEGRATION_ENABLED = process.env.INTEGRATION_MONGO === "1";

/**
 * CI mode — the mongod is owned by the CI service container, not by us.
 * We never spawn, never read a PID, and never stop it.
 */
export const EXTERNAL_MONGOD = process.env.INTEGRATION_MONGO_EXTERNAL === "1";

export const MONGO_HOST = "127.0.0.1";
export const MONGO_PORT = 27018;
const URI_PREFIX = `mongodb://${MONGO_HOST}:${MONGO_PORT}/`;

/** The locally installed MongoDB 5.0.6 binary (verified read-only up front). */
const MONGOD_EXE = "C:\\Program Files\\MongoDB\\Server\\5.0\\bin\\mongod.exe";

/** Safety net for manual cleanup if the run dies hard (temp dir only). */
const STATE_FILE = path.join(os.tmpdir(), "marloo-it-mongo-state.json");

interface MongoState {
  pid: number;
  dbPath: string;
  port: number;
}

// ─── Names & URIs ────────────────────────────────────────────────────────────

const DB_NAME_RE = /^it_[a-z0-9_]{1,64}$/;

/** A unique, obviously-test database name (must start with `it_`). */
export function newTestDatabaseName(label: string): string {
  const safeLabel = label.toLowerCase().replace(/[^a-z0-9]/g, "_").slice(0, 20);
  const unique = `${Date.now().toString(36)}${crypto.randomBytes(4).toString("hex")}`;
  const name = `it_${safeLabel}_${unique}`;
  assertValidDbName(name);
  return name;
}

function assertValidDbName(name: string): void {
  if (!DB_NAME_RE.test(name)) {
    throw new Error(`Refusing unsafe test database name: ${name} (expected ^it_[a-z0-9_]+$)`);
  }
}

/** Literal loopback URI — NEVER derived from env. Refuses non-`it_` names. */
export function loopbackUri(dbName: string): string {
  assertValidDbName(dbName);
  return `${URI_PREFIX}${dbName}`;
}

/**
 * PROOF that the live Mongoose connection is the isolated loopback instance.
 * Called by every integration suite's beforeAll; a mismatch aborts the tests.
 */
export function assertLoopbackOnly(): void {
  const { host, port } = mongoose.connection;
  if (host !== MONGO_HOST || port !== MONGO_PORT) {
    throw new Error(
      `Isolation violation: connected to ${host}:${port}, expected ${MONGO_HOST}:${MONGO_PORT}`
    );
  }
}

// ─── Connection lifecycle (per test file) ────────────────────────────────────

export async function connectTestDb(dbName: string): Promise<void> {
  if (!INTEGRATION_ENABLED) throw new Error("INTEGRATION_MONGO=1 is required");
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  await mongoose.connect(loopbackUri(dbName), {
    serverSelectionTimeoutMS: 15_000,
  });
  assertLoopbackOnly();
}

export async function dropAndDisconnect(): Promise<void> {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}

// ─── Raw BSON inspection (evidence, not Mongoose casting) ────────────────────

function requireDb(): mongoose.mongo.Db {
  const db = mongoose.connection.db;
  if (!db) throw new Error("Not connected to MongoDB");
  return db;
}

/**
 * The REAL BSON type of a stored field, computed by the SERVER
 * (`$type` aggregation operator): "int" | "long" | "double" | "date" | ...
 * This deliberately bypasses Mongoose casting/JavaScript numbers.
 */
export async function bsonTypeOf(
  collection: string,
  filter: Record<string, unknown>,
  field: string
): Promise<string> {
  const rows = (await requireDb()
    .collection(collection)
    .aggregate([{ $match: filter }, { $project: { __t: { $type: `$${field}` } } }])
    .toArray()) as Array<{ __t?: string }>;
  if (rows.length === 0) throw new Error("Document not found for BSON type inspection");
  return String(rows[0].__t);
}

/** Mongoose-hidden raw document (BSON wrapper values preserved). */
export async function rawDoc(
  collection: string,
  filter: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  return (await requireDb()
    .collection(collection)
    .findOne(filter, { promoteValues: false })) as Record<string, unknown> | null;
}

/** Count rows matching `{ <field>: { $type: <bsonType> } }` on the real server. */
export async function countByBsonType(
  collection: string,
  filter: Record<string, unknown>,
  field: string,
  bsonType: string
): Promise<number> {
  return requireDb()
    .collection(collection)
    .countDocuments({ ...filter, [field]: { $type: bsonType } });
}

/** Name of the constructor of a raw (non-promoted) BSON value, e.g. "Int32". */
export function rawBsonCtorName(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  return (value as { constructor?: { name?: string } }).constructor?.name ?? typeof value;
}

// ─── Process / port helpers ──────────────────────────────────────────────────

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen(port, MONGO_HOST);
  });
}

function probePort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: MONGO_HOST, port });
    socket.setTimeout(1_000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readState(): MongoState | null {
  try {
    if (!fs.existsSync(STATE_FILE)) return null;
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) as Partial<MongoState>;
    if (typeof parsed.pid !== "number" || typeof parsed.dbPath !== "string") return null;
    return { pid: parsed.pid, dbPath: parsed.dbPath, port: MONGO_PORT };
  } catch {
    return null;
  }
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || !child.pid) return;
  child.kill();
  await new Promise<void>((resolve) => {
    const force = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }, 15_000);
    child.once("exit", () => {
      clearTimeout(force);
      resolve();
    });
  });
}

function removeDirWithRetry(target: string): void {
  // Windows can hold file handles briefly after process exit.
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
      if (!fs.existsSync(target)) return;
    } catch {
      // retry
    }
  }
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

// ─── Global setup / teardown ─────────────────────────────────────────────────

export default async function setup(): Promise<() => Promise<void>> {
  if (!INTEGRATION_ENABLED) {
    // No mongod, no connection, no data — the suites are skipped.
    return async () => {};
  }

  if (EXTERNAL_MONGOD) {
    // CI: the mongod belongs to the job's service container (already mapped to
    // 127.0.0.1:27018). We only VERIFY it is reachable — never spawn a local
    // binary, never fall back to another port/URI, never record or kill a PID.
    // A missing service aborts the run (fail-closed), it does not skip tests.
    if (!(await probePort(MONGO_PORT))) {
      throw new Error(
        `INTEGRATION_MONGO_EXTERNAL=1 but nothing is listening on ${MONGO_HOST}:${MONGO_PORT} — aborting (no spawn fallback, no fallback port).`
      );
    }
    console.log(
      `[integration] using EXTERNAL mongod on ${MONGO_HOST}:${MONGO_PORT} (service container, not spawned)`
    );
    // The container is destroyed with the job: nothing for us to tear down.
    return async () => {};
  }

  const previous = readState();
  if (previous) {
    if (isPidAlive(previous.pid)) {
      throw new Error(
        `A previous integration mongod is still running (pid ${previous.pid}). Stop only that process before running.`
      );
    }
    // Leftover from a crashed run: clean ONLY the artifacts it recorded.
    removeDirWithRetry(previous.dbPath);
    fs.rmSync(STATE_FILE, { force: true });
  }

  if (!fs.existsSync(MONGOD_EXE)) {
    throw new Error(`mongod binary not found at ${MONGOD_EXE}`);
  }

  if (!(await isPortFree(MONGO_PORT))) {
    // Explicitly no fallback to another port (especially not 27017).
    throw new Error(
      `Port ${MONGO_HOST}:${MONGO_PORT} is already in use — aborting (no fallback port).`
    );
  }

  const dbPath = path.join(os.tmpdir(), `marloo-it-${crypto.randomBytes(6).toString("hex")}`);
  if (fs.existsSync(dbPath)) {
    throw new Error(`Refusing to reuse an existing dbpath: ${dbPath}`);
  }
  fs.mkdirSync(dbPath, { recursive: true });

  const child = spawn(
    MONGOD_EXE,
    [
      "--dbpath",
      dbPath,
      "--port",
      String(MONGO_PORT),
      "--bind_ip",
      MONGO_HOST,
      "--quiet",
      "--wiredTigerCacheSizeGB",
      "0.25",
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );

  const logTail: string[] = [];
  const collect = (chunk: Buffer) => {
    logTail.push(chunk.toString("utf8"));
    if (logTail.length > 60) logTail.shift();
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);

  let exited = false;
  child.once("exit", () => {
    exited = true;
  });

  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (exited) break;
    if (await probePort(MONGO_PORT)) {
      ready = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  if (!ready || !child.pid) {
    await stopChild(child);
    removeDirWithRetry(dbPath);
    throw new Error(
      `mongod failed to start on ${MONGO_HOST}:${MONGO_PORT}. Log tail:\n${logTail.join("")}`
    );
  }

  const state: MongoState = { pid: child.pid, dbPath, port: MONGO_PORT };
  fs.writeFileSync(STATE_FILE, JSON.stringify(state), "utf8");
  console.log(
    `[integration] mongod pid=${state.pid} bound to ${MONGO_HOST}:${MONGO_PORT}, dbpath=${dbPath}`
  );

  return async () => {
    await stopChild(child);
    removeDirWithRetry(dbPath);
    if (readState()?.pid === state.pid) fs.rmSync(STATE_FILE, { force: true });
    console.log(`[integration] mongod pid=${state.pid} stopped; temp dbpath deleted`);
  };
}
