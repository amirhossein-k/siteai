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
    [field: string]: unknown;
  };
}

export interface RunRegistryConfig {
  suiteName?: string;
  endpoint?: string | null;
  bucket?: string | null;
  expectedNamespace?: string | null;
}

export interface UploadRegistryEntry {
  key: string;
  url: string;
  registeredAt: string;
}

export interface RegisterResult {
  ok: boolean;
  reason?: string;
  key?: string;
  duplicate?: boolean;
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
  failureReasons: string[];
}

export interface RunRegistry {
  readonly suiteName: string;
  readonly endpoint: string | null;
  readonly bucket: string | null;
  readonly expectedNamespace: string | null;
  registerUploadResponse(args: { response: RawUpload201Response }): RegisterResult;
  entries(): UploadRegistryEntry[];
  size(): number;
  clear(): void;
}

export interface S3CleanupClientInfo {
  endpoint: string;
  bucket: string;
  region: string;
  client: { send(command: unknown): Promise<unknown> };
}

export declare function isSafeTestObjectKey(
  key: unknown,
  expectedNamespace: unknown
): SafeKeyCheck;

export declare function validateUpload201Response(
  response: unknown,
  config: { endpoint?: string | null; bucket?: string | null; expectedNamespace?: string | null }
): { ok: boolean; reason?: string; key?: string; url?: string };

export declare function createRunRegistry(config?: RunRegistryConfig): RunRegistry;

export declare function buildS3Client(env?: NodeJS.ProcessEnv): S3CleanupClientInfo | null;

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
