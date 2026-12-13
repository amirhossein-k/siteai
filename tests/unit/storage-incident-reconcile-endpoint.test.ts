/**
 * Tier 1 — /api/storage-incidents/reconcile endpoint (manual admin trigger).
 *
 * NO real MongoDB, NO real Storage. Auth, models and the reconciliation
 * library are mocked. Contract proven here:
 *   - admin ONLY on BOTH methods (no CRON_SECRET bypass — reconciliation can
 *     perform domain changes and must never run unauthenticated)
 *   - GET is a READ-ONLY preview: no claim, no reconcile, no sweep
 *   - POST is the ONLY execution path (fenced claims happen in the library)
 *   - `?limit=` is validated and bounded (invalid → 400, never unbounded)
 *   - sanitized results: correlationId + key for the admin recovery surface;
 *     recordId NEVER rendered; no secrets/provider errors
 *   - explicit Tier-1 limitations in every response
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  dbConnect: vi.fn(),
  requireRoleOrError: vi.fn(),
  findReconciliableIncidents: vi.fn(),
  reconcileIncident: vi.fn(),
  resolveFileOutboxDelivery: vi.fn(),
  resumeOpenMarkOutboxes: vi.fn(),
}));

vi.mock("@/lib/dbConnect", () => ({ dbConnect: mocks.dbConnect }));
vi.mock("@/lib/auth-utils", () => ({ requireRoleOrError: mocks.requireRoleOrError }));
vi.mock("@/lib/storage-incident-reconcile", () => ({
  findReconciliableIncidents: mocks.findReconciliableIncidents,
  reconcileIncident: mocks.reconcileIncident,
  resolveFileOutboxDelivery: mocks.resolveFileOutboxDelivery,
  resumeOpenMarkOutboxes: mocks.resumeOpenMarkOutboxes,
  RECONCILE_CLAIM_TIMEOUT_MS: 300000,
}));

import * as route from "@/app/api/storage-incidents/reconcile/route";

const { GET, POST } = route;

function req(query = "", method = "GET"): NextRequest {
  const request = new Request(
    `http://localhost/api/storage-incidents/reconcile${query}`,
    { method }
  ) as unknown as NextRequest;
  // NextRequest exposes nextUrl.searchParams; mirror it for parseLimit().
  (request as unknown as { nextUrl: URL }).nextUrl = new URL(
    `http://localhost/api/storage-incidents/reconcile${query}`
  );
  return request;
}

const ADMIN = {
  token: { id: "admin-1", role: "admin", name: "تست", phone: "09120000000" },
  error: null,
};

beforeEach(() => {
  mocks.dbConnect.mockReset().mockResolvedValue(undefined);
  mocks.requireRoleOrError.mockReset().mockResolvedValue(ADMIN);
  mocks.findReconciliableIncidents.mockReset().mockResolvedValue([]);
  mocks.resumeOpenMarkOutboxes.mockReset().mockResolvedValue({
    examined: 0,
    resumed: 0,
    activeClaimSkipped: 0,
    noOutboxSkipped: 0,
    failed: 0,
  });
  mocks.reconcileIncident.mockReset().mockResolvedValue({
    outcome: "unknown_state_preserved",
    operationId: "op-1",
    originIncidentResolved: "unknown",
    cleanupResolved: "unknown",
    recordAccessBlocked: "unknown",
    objectUnavailable: "unknown",
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("method governance", () => {
  it("exports ONLY GET and POST — no PUT/PATCH/DELETE handler can touch data", () => {
    expect(typeof GET).toBe("function");
    expect(typeof POST).toBe("function");
    const exported = Object.keys(route);
    expect(exported).not.toContain("PUT");
    expect(exported).not.toContain("PATCH");
    expect(exported).not.toContain("DELETE");
  });
});

describe("GET /api/storage-incidents/reconcile (read-only preview)", () => {
  it("non-admin callers are denied (supplier/customer) — no reconciliation runs", async () => {
    mocks.requireRoleOrError.mockResolvedValue({
      token: null,
      error: { status: 403, json: async () => ({ error: "denied" }) },
    } as unknown as Awaited<ReturnType<typeof mocks.requireRoleOrError>>);
    const res = await GET(req());
    expect(res.status).toBe(403);
    expect(mocks.findReconciliableIncidents).not.toHaveBeenCalled();
    expect(mocks.reconcileIncident).not.toHaveBeenCalled();
  });

  it("lists claimable rows WITHOUT claiming, reconciling or sweeping", async () => {
    mocks.findReconciliableIncidents.mockResolvedValue([
      {
        _id: "i1",
        correlationId: "corr-1",
        key: "public/images/2025/01/a.jpg",
        recordId: "record-1",
        status: "pending",
        claimGeneration: 2,
      },
    ]);
    const res = await GET(req());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      preview?: boolean;
      examined: number;
      incidents: Array<Record<string, unknown>>;
      limitations: string[];
    };
    expect(body.preview).toBe(true);
    expect(body.examined).toBe(1);
    expect(body.incidents[0]).toMatchObject({
      correlationId: "corr-1",
      key: "public/images/2025/01/a.jpg", // admin-only recovery surface
      status: "pending",
      claimGeneration: 2,
    });
    // read-only: NOTHING mutating was called
    expect(mocks.reconcileIncident).not.toHaveBeenCalled();
    expect(mocks.resumeOpenMarkOutboxes).not.toHaveBeenCalled();
    // recordId is NEVER rendered
    expect(JSON.stringify(body)).not.toContain("record-1");
    expect(body.limitations.join("\n")).toContain("No scheduler/cron");
  });

  it("internal error → 500 with a generic, leak-free message", async () => {
    mocks.findReconciliableIncidents.mockRejectedValue(
      new Error("http://secret-endpoint/x")
    );
    const res = await GET(req());
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("خطا در خواندن رخدادهای قابل بازیابی");
    expect(JSON.stringify(body)).not.toContain("secret-endpoint");
  });
});

describe("POST /api/storage-incidents/reconcile (execution)", () => {
  it("non-admin callers are denied — no reconciliation runs", async () => {
    mocks.requireRoleOrError.mockResolvedValue({
      token: null,
      error: { status: 403, json: async () => ({ error: "denied" }) },
    } as unknown as Awaited<ReturnType<typeof mocks.requireRoleOrError>>);
    const res = await POST(req("", "POST"));
    expect(res.status).toBe(403);
    expect(mocks.reconcileIncident).not.toHaveBeenCalled();
  });

  it("processes claimable incidents and reports sanitized summaries", async () => {
    mocks.findReconciliableIncidents.mockResolvedValue([
      {
        _id: "i1",
        correlationId: "corr-1",
        key: "public/images/2025/01/a.jpg",
        recordId: "record-1",
      },
    ]);
    mocks.reconcileIncident.mockResolvedValue({
      outcome: "marked_origin_resolved",
      operationId: "op-1",
      originIncidentResolved: "true",
      cleanupResolved: "true",
      recordAccessBlocked: "true",
      objectUnavailable: "true",
    });
    const res = await POST(req("", "POST"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      examined: number;
      counts: Record<string, number>;
      results: Array<Record<string, unknown>>;
      limitations: string[];
    };
    expect(body.examined).toBe(1);
    expect(body.counts).toMatchObject({ claimed: 1, resolved: 1 });
    expect(body.results[0]).toMatchObject({
      correlationId: "corr-1",
      key: "public/images/2025/01/a.jpg", // admin-only recovery surface
      outcome: "marked_origin_resolved",
    });
    // recordId is NEVER rendered
    expect(JSON.stringify(body)).not.toContain("record-1");
    // explicit Tier-1 limitations are always present
    expect(body.limitations.join("\n")).toContain("No scheduler/cron");
    expect(body.limitations.join("\n")).toContain("No external alert sink");
    expect(body.limitations.join("\n")).toContain("never performs physical deletion");
  });

  it("reconciliation library receives the admin actor only (no token leak)", async () => {
    mocks.findReconciliableIncidents.mockResolvedValue([
      { _id: "i1", correlationId: "corr-1", key: "k", recordId: null },
    ]);
    await POST(req("", "POST"));
    expect(mocks.reconcileIncident).toHaveBeenCalledWith("i1", {
      id: "admin-1",
      role: "admin",
    });
  });

  it("internal error → 500 with a generic, leak-free message", async () => {
    mocks.findReconciliableIncidents.mockRejectedValue(
      new Error("http://secret-endpoint/x")
    );
    const res = await POST(req("", "POST"));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("خطا در پردازش بازیابی رخدادها");
    expect(JSON.stringify(body)).not.toContain("secret-endpoint");
  });
});

describe("bounded work per request", () => {
  it("default limit is 20", async () => {
    await POST(req("", "POST"));
    expect(mocks.findReconciliableIncidents).toHaveBeenCalledWith(20);
  });

  it("an explicit in-range limit is honored (both methods)", async () => {
    await POST(req("?limit=7", "POST"));
    expect(mocks.findReconciliableIncidents).toHaveBeenCalledWith(7);
    mocks.findReconciliableIncidents.mockClear();
    await GET(req("?limit=3"));
    expect(mocks.findReconciliableIncidents).toHaveBeenCalledWith(3);
  });

  it("out-of-range or malformed limits are rejected with 400 and nothing runs", async () => {
    for (const bad of ["0", "51", "1000", "abc", "5.0", "-3", "1e2"]) {
      const res = await POST(req(`?limit=${encodeURIComponent(bad)}`, "POST"));
      expect(res.status, `limit=${bad}`).toBe(400);
      expect(mocks.reconcileIncident).not.toHaveBeenCalled();
    }
    expect(mocks.findReconciliableIncidents).not.toHaveBeenCalled();
  });
});

describe("POST /api/storage-incidents/reconcile — R-2 open-outbox sweep", () => {
  it("runs the bounded Incident-independent sweep and reports it", async () => {
    mocks.findReconciliableIncidents.mockResolvedValue([]);
    mocks.resumeOpenMarkOutboxes.mockResolvedValue({
      examined: 2,
      resumed: 1,
      activeClaimSkipped: 1,
      noOutboxSkipped: 0,
      failed: 0,
    });
    const res = await POST(req("", "POST"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      fileCycleResume?: Record<string, number>;
      fileCycleResumeUnavailable?: boolean;
      limitations?: string[];
    };
    expect(mocks.resumeOpenMarkOutboxes).toHaveBeenCalledWith(
      20,
      mocks.resolveFileOutboxDelivery
    );
    expect(body.fileCycleResume).toMatchObject({ examined: 2, resumed: 1 });
    expect(body.fileCycleResumeUnavailable).toBe(false);
    // The honest limitation about File-side-only resume is always present.
    expect(body.limitations?.some((l) => l.includes("outbox"))).toBe(true);
  });

  it("sweep failure NEVER breaks incident reconciliation (honest unavailable flag)", async () => {
    mocks.findReconciliableIncidents.mockResolvedValue([]);
    mocks.resumeOpenMarkOutboxes.mockRejectedValue(new Error("sweep down"));
    const res = await POST(req("", "POST"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success?: boolean;
      fileCycleResumeUnavailable?: boolean;
      fileCycleResume?: unknown;
    };
    expect(body.success).toBe(true);
    expect(body.fileCycleResumeUnavailable).toBe(true);
    expect(body.fileCycleResume).toBeNull();
  });

  it("the sweep is capped independently of the incident limit", async () => {
    await POST(req("?limit=50", "POST"));
    expect(mocks.resumeOpenMarkOutboxes).toHaveBeenCalledWith(
      20,
      mocks.resolveFileOutboxDelivery
    );
  });
});
