import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { DomainError } from "../domain/errors.js";
import {
  AuditQueryTemporarilyUnavailableError,
  type AuditCursorV1,
} from "../repositories/audit-repository.js";
import { AuditQueryService } from "./audit-query-service.js";

const NOW = Date.parse("2026-08-21T00:00:00.000Z");
const LEASE_ID = "11111111-1111-4111-8111-111111111111";
const EVENT_ID = "22222222-2222-4222-8222-222222222222";

describe("AuditQueryService", () => {
  it("uses the public default page size for a first query", () => {
    let receivedLimit = 0;
    const service = new AuditQueryService(
      {
        startSnapshot(input) {
          receivedLimit = input.limit;
          return { events: [], nextCursor: null };
        },
        continueSnapshot: vi.fn(),
        finishSnapshot: vi.fn(),
      },
      { requestRunNow: vi.fn() },
      () => NOW,
    );

    expect(service.list({})).toEqual({ events: [], nextCursor: null });
    expect(receivedLimit).toBe(100);
  });

  it("maps cleanup-pending to the documented retryable server contract", () => {
    const service = new AuditQueryService(
      {
        startSnapshot() {
          throw new AuditQueryTemporarilyUnavailableError(12_345);
        },
        continueSnapshot: vi.fn(),
        finishSnapshot: vi.fn(),
      },
      { requestRunNow: vi.fn() },
      () => NOW,
    );

    expect(() => service.list({})).toThrowError(
      expect.objectContaining<Partial<DomainError>>({
        code: "AUDIT_QUERY_TEMPORARILY_UNAVAILABLE",
        details: { retryAfterMs: 12_345 },
      }),
    );
  });

  it("finishes a terminal continuation and wakes pending cleanup outside the query", () => {
    let wakeups = 0;
    const service = new AuditQueryService(
      {
        startSnapshot: vi.fn(),
        continueSnapshot() {
          return { kind: "page", page: { events: [], nextCursor: null } };
        },
        finishSnapshot() {
          return { cleanupReady: true };
        },
      },
      {
        requestRunNow: () => {
          wakeups += 1;
        },
      },
      () => NOW,
    );

    expect(service.list({ cursor: encodeCursor(cursor()), limit: 1 })).toEqual({
      events: [],
      nextCursor: null,
    });
    expect(wakeups).toBe(1);
  });

  it("rejects malformed and unsupported cursors as INVALID_INPUT", () => {
    const service = new AuditQueryService(
      {
        startSnapshot: vi.fn(),
        continueSnapshot: vi.fn(),
        finishSnapshot: vi.fn(),
      },
      { requestRunNow: vi.fn() },
      () => NOW,
    );

    expect(() => service.list({ cursor: "not-json" })).toThrowError(
      expect.objectContaining<Partial<DomainError>>({ code: "INVALID_INPUT" }),
    );
  });

  it.each([false, true])(
    "rejects an expired continuation and wakes cleanup only when ready=%s",
    (cleanupReady) => {
      let wakeups = 0;
      const service = new AuditQueryService(
        {
          startSnapshot: vi.fn(),
          continueSnapshot: () => ({
            kind: "expired",
            cleanupReady,
            nextExpiryAt: null,
          }),
          finishSnapshot: vi.fn(),
        },
        {
          requestRunNow: () => {
            wakeups += 1;
          },
        },
        () => NOW,
      );

      expect(() =>
        service.list({ cursor: encodeCursor(cursor()), limit: 1 }),
      ).toThrowError(
        expect.objectContaining<Partial<DomainError>>({
          code: "INVALID_INPUT",
        }),
      );
      expect(wakeups).toBe(cleanupReady ? 1 : 0);
    },
  );

  it("returns a nonterminal continuation without finishing its lease", () => {
    let finishes = 0;
    const service = new AuditQueryService(
      {
        startSnapshot: vi.fn(),
        continueSnapshot: () => ({
          kind: "page",
          page: { events: [], nextCursor: "next" },
        }),
        finishSnapshot: () => {
          finishes += 1;
          return { cleanupReady: false };
        },
      },
      { requestRunNow: vi.fn() },
      () => NOW,
    );

    expect(service.list({ cursor: encodeCursor(cursor()), limit: 1 })).toEqual({
      events: [],
      nextCursor: "next",
    });
    expect(finishes).toBe(0);
  });

  it.each([new SyntaxError("bad continuation"), new z.ZodError([])])(
    "maps cursor validation failures to INVALID_INPUT",
    (failure) => {
      const service = new AuditQueryService(
        {
          startSnapshot: vi.fn(),
          continueSnapshot: () => {
            throw failure;
          },
          finishSnapshot: vi.fn(),
        },
        { requestRunNow: vi.fn() },
        () => NOW,
      );
      expect(() =>
        service.list({ cursor: encodeCursor(cursor()), limit: 1 }),
      ).toThrowError(
        expect.objectContaining<Partial<DomainError>>({
          code: "INVALID_INPUT",
        }),
      );
    },
  );

  it("preserves domain and unexpected repository errors", () => {
    const domain = new DomainError("SITE_NOT_FOUND", "preserve me");
    const unexpected = new Error("database failed");
    const makeService = (failure: unknown) =>
      new AuditQueryService(
        {
          startSnapshot: () => {
            throw failure;
          },
          continueSnapshot: vi.fn(),
          finishSnapshot: vi.fn(),
        },
        { requestRunNow: vi.fn() },
        () => NOW,
      );
    expect(() => makeService(domain).list({})).toThrow(domain);
    expect(() => makeService(unexpected).list({})).toThrow(unexpected);
  });
});

function cursor(): AuditCursorV1 {
  return {
    v: 1,
    leaseId: LEASE_ID,
    upper: { occurredAt: NOW, id: EVENT_ID },
    after: { occurredAt: NOW, id: EVENT_ID },
  };
}

function encodeCursor(value: AuditCursorV1): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}
