/**
 * Type declarations for the regression-only storage cleanup helper.
 * Implementation: scripts/lib/storage-cleanup.js (CommonJS).
 * Never imported by application code — script/test infrastructure only.
 */
export interface SafeKeyCheck {
  ok: boolean;
  reason?: string;
}

export interface RawUpload201Response {
  status: number;
  data: {
    success?: unknown;
    key?: unknown;
    url?: unknown;
    visibility?: unknown;
    purpose?: unknown;
    [field: string]: unknown;
  };
}

export interface RunRegistryConfig {
  suiteName?: string;
  runId?: string;
  endpoint?: string | null;
  bucket?: string | null;
  expectedNamespace?: string | null;
  appUrl?: string | null;
}

export interface UploadRegistryEntry {
  key: string;
  url: string;
  registeredAt: string;
}

export interface UploadRecoveryFailure {
  suiteName: string;
  runId: string;
  bucket: string | null;
  key: string | null;
  namespace: string | null;
  failureClass: string;
  reason: string;
  storageResult: "deleted" | "failed" | "skipped" | "not-attempted" | "unknown";
  databaseResult: "deleted" | "none" | "failed" | "not-attempted" | "unknown";
  recordedAt: string;
}

export interface RegisterResult {
  ok: boolean;
  reason?: string;
  key?: string;
  duplicate?: boolean;
}

export interface CleanupOutcome {
  key: string;
  bucket: string | null;
  namespace: string | null;
  storageResult: "deleted" | "failed" | "skipped" | "not-attempted" | "unknown";
  databaseResult: "deleted" | "none" | "failed" | "not-attempted" | "unknown";
  classification: string;
  reason: string;
}

export interface CleanupSummary {
  total: number;
  deleted: number;
  skipped: number;
  failed: number;
  ownershipAmbiguous: number;
  dbLookupFailed: number;
  dbDeleted: number;
  dbNoRecord: number;
  dbFailed: number;
  retained: number;
  classification: "no-entries" | "cleaned" | "recovery-required";
  failureReasons: string[];
  outcomes: CleanupOutcome[];
}

export interface RunRegistry {
  readonly suiteName: string;
  readonly runId: string;
  readonly endpoint: string | null;
  readonly bucket: string | null;
  readonly expectedNamespace: string | null;
  readonly appUrl: string | null;
  registerUploadResponse(args: { response: RawUpload201Response }): RegisterResult;
  recordRecoveryFailure(failure?: {
    failureClass?: string;
    reason?: string;
    key?: string | null;
    storageResult?: string;
    databaseResult?: string;
  }): UploadRecoveryFailure;
  entries(): UploadRegistryEntry[];
  unresolvedEntries(): UploadRecoveryFailure[];
  size(): number;
  removeEntry(key: string): boolean;
  clear(): void;
}

export interface S3CleanupClientInfo {
  endpoint: string;
  bucket: string;
  region: string;
  client: { send(command: unknown): Promise<unknown> };
}

export interface RecoveryManifestEntry {
  suiteName: string;
  runId: string;
  bucket: string | null;
  key: string | null;
  namespace: string;
  failureClass: string;
  failureReason: string;
  storageResult: "deleted" | "failed" | "skipped" | "not-attempted" | "unknown";
  databaseResult: "deleted" | "none" | "failed" | "not-attempted" | "unknown";
  state: "cleanup-pending" | "unresolved";
  attemptId: string;
  recordedAt: string;
}

export interface ManifestWriteResult {
  ok: boolean;
  reason?: string;
  written?: number;
  attemptId?: string;
}

export declare const SAFE_TEST_KEY_CHARS: RegExp;
export declare const MAX_KEY_LENGTH: number;
export declare const RECOVERY_MANIFEST_VERSION: number;
export declare const DEFAULT_RECOVERY_MANIFEST_PATH: string;

export declare function isSafeTestObjectKey(
  key: unknown,
  expectedNamespace: unknown
): SafeKeyCheck;

export declare function validateUpload201Response(
  response: unknown,
  config: {
    endpoint?: string | null;
    bucket?: string | null;
    expectedNamespace?: string | null;
    appUrl?: string | null;
  }
): { ok: boolean; reason?: string; key?: string; url?: string };

export declare function createRunRegistry(config?: RunRegistryConfig): RunRegistry;

export declare function buildS3Client(env?: NodeJS.ProcessEnv): S3CleanupClientInfo | null;

export declare function resolveRecoveryManifestPath(env?: NodeJS.ProcessEnv): string;

export declare function readRecoveryManifest(
  manifestPath?: string
): { ok: true; entries: RecoveryManifestEntry[] } | { ok: false; reason: string };

export declare function appendRecoveryManifestEntries(params?: {
  manifestPath?: string;
  entries?: Array<Partial<RecoveryManifestEntry> & Record<string, unknown>>;
}): ManifestWriteResult;

export declare function beginRecoveryManifestAttempt(params?: {
  manifestPath?: string;
  attemptId?: string;
  entries?: Array<Partial<RecoveryManifestEntry> & Record<string, unknown>>;
}): ManifestWriteResult;

export declare function completeRecoveryManifestAttempt(params?: {
  manifestPath?: string;
  attemptId?: string;
  failureEntries?: Array<Partial<RecoveryManifestEntry> & Record<string, unknown>>;
}): ManifestWriteResult;

export declare function discardExactObject(params: {
  key: unknown;
  expectedNamespace?: string | null;
  s3?: unknown;
  bucket?: string | null;
}): Promise<{ status: "deleted" | "skipped" | "failed"; reason?: string }>;

export declare function cleanupRunRegistry(params?: {
  registry?: RunRegistry;
  s3?: unknown;
  bucket?: string | null;
  inspectFileRecord?: (key: string) => Promise<FileRecordOwnershipInspect>;
  deleteFileRecord?: (key: string, id: unknown) => Promise<unknown>;
  log?: Console;
}): Promise<CleanupSummary>;

export interface FileRecordOwnershipInspect {
  status: "unique" | "none" | "ambiguous" | "error";
  id?: unknown;
}

export interface FileRecordOwnership {
  inspectFileRecord(key: string): Promise<FileRecordOwnershipInspect>;
  deleteFileRecord(key: string, id: unknown): Promise<unknown>;
}

export declare function createFileRecordOwnership(
  db: unknown
): FileRecordOwnership;
