import type { AuditAttemptInput } from "@static-html-publishing/contracts";
import { describe, expect, it, vi } from "vitest";

import type { OperationalEventInput } from "../observability/structured-logger.js";
import {
  AuditAttemptObserver,
  createAuditAttemptToken,
  StructuredAuditWriteObserver,
} from "./audit-attempt-observer.js";
import { ExpireDueSitesError } from "../repositories/site-repository.js";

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
    const observer = new AuditAttemptObserver({ insertAttempt });
    const token = createAuditAttemptToken();

    observer.recordOnce(token, ATTEMPT);
    observer.recordOnce(token, ATTEMPT);

    expect(insertAttempt).toHaveBeenCalledOnce();
    expect(insertAttempt).toHaveBeenCalledWith(ATTEMPT);
  });

  it("keeps a retryable best-effort Audit failure out of the original error path", () => {
    const auditFailure = Object.assign(new Error("database unavailable"), {
      code: "SQLITE_BUSY",
    });
    const events: OperationalEventInput[] = [];
    const writeObserver = new StructuredAuditWriteObserver(
      { write: (event) => events.push(event) },
      { appRoot: "/application" },
    );
    const observer = new AuditAttemptObserver({
      insertAttempt(input) {
        writeObserver.auditWriteFailed({ audit: input, error: auditFailure });
        throw auditFailure;
      },
    });

    expect(() =>
      observer.recordOnce(createAuditAttemptToken(), ATTEMPT),
    ).not.toThrow();
    expect(events).toEqual([
      expect.objectContaining({
        component: "audit",
        event: "audit.write.failed",
        level: "warn",
        diagnostic: "SQLITE_BUSY",
        retryable: true,
        correlationId: ATTEMPT.correlationId,
        requestId: ATTEMPT.requestId,
        errorCode: ATTEMPT.errorCode,
      }),
    ]);
  });

  it("classifies a wrapped SQLite Audit failure without exposing its message", () => {
    const sqliteBusy = Object.assign(new Error("private database message"), {
      code: "SQLITE_LOCKED",
    });
    const events: OperationalEventInput[] = [];
    const observer = new StructuredAuditWriteObserver(
      { write: (event) => events.push(event) },
      { appRoot: "/application" },
    );

    observer.auditWriteFailed({
      audit: ATTEMPT,
      error: new ExpireDueSitesError([], sqliteBusy),
    });

    expect(events).toEqual([
      expect.objectContaining({
        level: "warn",
        component: "audit",
        event: "audit.write.failed",
        diagnostic: "SQLITE_BUSY",
        retryable: true,
        error: expect.objectContaining({
          className: "Error",
          systemCode: null,
          cause: expect.objectContaining({ systemCode: "SQLITE_LOCKED" }),
        }),
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain("private database message");
  });
});
