import { randomUUID } from "crypto";

/**
 * Incident-id helpers: the id generator used by the incident subsystem must
 * never throw and never leak anything (same contract as the POST handler's
 * newCorrelationId — route.ts). Tests can stub the "crypto" module binding
 * exactly like the upload-route tests do.
 */
export function newCorrelationIdFallback(prefix: string): string {
  try {
    return randomUUID();
  } catch {
    return `${prefix}${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
  }
}
