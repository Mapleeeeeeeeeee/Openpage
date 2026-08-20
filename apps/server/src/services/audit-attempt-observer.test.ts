import type { AuditAttemptInput } from "@static-html-publishing/contracts";
import { describe, expect, it, vi } from "vitest";

import type { OperationalEventInput } from "../observability/structured-logger.js";
import {
  AuditAttemptObserver,
  createAuditAttemptToken,
} from "./audit-attempt-observer.js";

const ATTEMPT: AuditAttemptInput = {
  occurredAt: Date.parse("2026-08-21T00:00:00.000Z"),
  requestId: "req-1",
  correlationId: "33333333-3333-4333-8333-333333333333",
  actor: { type: "anonymous", id: null },
  action: "site.deleted",
  outcome: "rejected",
  errorCode: "SYSTEM_SITE_IMMUTABLE",
  resourceType: "site",
  resourceId: "11111111-1111-4111-8111-111111111111",
  metadata: {
    siteId: "11111111-1111-4111-8111-111111111111",
    isSystem: true,
  },
};

describe("AuditAttemptObserver", () => {
  it("records at most once when controller and service completion share a token", () => {
    const insertAttempt = vi.fn();
    const observer = new AuditAttemptObserver(
      { insertAttempt },
      { write: vi.fn() },
      { appRoot: "/application" },
    );
    const token = createAuditAttemptToken();

    observer.recordOnce(token, ATTEMPT);
    observer.recordOnce(token, ATTEMPT);

    expect(insertAttempt).toHaveBeenCalledOnce();
    expect(insertAttempt).toHaveBeenCalledWith(ATTEMPT);
  });

  it("keeps best-effort Audit failure out of the original error path and reports it once", () => {
    const auditFailure = Object.assign(new Error("database unavailable"), {
      code: "SQLITE_BUSY",
    });
    const events: OperationalEventInput[] = [];
    const auditWriteFailed = vi.fn();
    const observer = new AuditAttemptObserver(
      {
        insertAttempt: () => {
          throw auditFailure;
        },
      },
      { write: (event) => events.push(event) },
      { appRoot: "/application" },
      { auditWriteFailed },
    );

    expect(() =>
      observer.recordOnce(createAuditAttemptToken(), ATTEMPT),
    ).not.toThrow();
    expect(auditWriteFailed).toHaveBeenCalledWith({
      operation: "site.deleted",
      outcome: "rejected",
    });
    expect(events).toEqual([
      expect.objectContaining({
        component: "audit",
        event: "audit.write.failed",
        diagnostic: "AUDIT_WRITE_FAILED",
        correlationId: ATTEMPT.correlationId,
        requestId: ATTEMPT.requestId,
        errorCode: ATTEMPT.errorCode,
      }),
    ]);
  });
});
