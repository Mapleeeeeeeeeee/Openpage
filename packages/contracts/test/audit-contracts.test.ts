import { describe, expect, it } from "vitest";

import {
  auditAttemptInputSchema,
  createAuditAttemptInput,
  auditListQuerySchema,
  auditPageSchema,
  auditSuccessInputSchema,
} from "../src/audit-contracts.js";

const SITE_ID = "11111111-1111-4111-8111-111111111111";
const DEPLOYMENT_ID = "22222222-2222-4222-8222-222222222222";
const CORRELATION_ID = "33333333-3333-4333-8333-333333333333";

describe("Audit contracts", () => {
  it("accepts an action-specific successful publish event", () => {
    expect(
      auditSuccessInputSchema.parse({
        occurredAt: 1_786_766_400_000,
        requestId: "req-1",
        correlationId: CORRELATION_ID,
        actor: { type: "anonymous", id: null },
        action: "deployment.published",
        outcome: "succeeded",
        errorCode: null,
        resourceType: "site",
        resourceId: SITE_ID,
        metadata: {
          siteId: SITE_ID,
          deploymentId: DEPLOYMENT_ID,
          version: 2,
          expectedActiveDeploymentId: DEPLOYMENT_ID,
          actualActiveDeploymentId: DEPLOYMENT_ID,
          isSystem: false,
        },
      }),
    ).toMatchObject({ action: "deployment.published", outcome: "succeeded" });
  });

  it("rejects unknown metadata instead of persisting arbitrary diagnostic data", () => {
    expect(() =>
      auditAttemptInputSchema.parse({
        occurredAt: 1_786_766_400_000,
        requestId: null,
        correlationId: CORRELATION_ID,
        actor: { type: "anonymous", id: null },
        action: "site.deleted",
        outcome: "rejected",
        errorCode: "SYSTEM_SITE_IMMUTABLE",
        resourceType: "site",
        resourceId: SITE_ID,
        metadata: {
          siteId: SITE_ID,
          isSystem: true,
          token: "must-not-be-stored",
        },
      }),
    ).toThrow(/unrecognized key/i);
  });

  it("requires a contract error code for rejected and failed events", () => {
    expect(() =>
      auditAttemptInputSchema.parse({
        occurredAt: 1_786_766_400_000,
        requestId: null,
        correlationId: CORRELATION_ID,
        actor: { type: "system", id: null },
        action: "site.expired",
        outcome: "failed",
        errorCode: null,
        resourceType: "site",
        resourceId: SITE_ID,
        metadata: { siteId: SITE_ID, retentionDays: 14, isSystem: false },
      }),
    ).toThrow();
  });

  it("completes an action-specific attempt intent without a type assertion", () => {
    expect(
      createAuditAttemptInput(
        {
          occurredAt: 1_786_766_400_000,
          requestId: "req-1",
          correlationId: CORRELATION_ID,
          actor: { type: "anonymous", id: null },
          action: "deployment.rolled_back",
          resourceType: "site",
          resourceId: SITE_ID,
          metadata: {
            siteId: SITE_ID,
            deploymentId: DEPLOYMENT_ID,
            expectedActiveDeploymentId: DEPLOYMENT_ID,
            actualActiveDeploymentId: DEPLOYMENT_ID,
            isSystem: false,
          },
        },
        { outcome: "rejected", errorCode: "STALE_DEPLOYMENT" },
      ),
    ).toMatchObject({
      action: "deployment.rolled_back",
      outcome: "rejected",
      errorCode: "STALE_DEPLOYMENT",
    });
  });

  it("accepts audit filter boundaries and rejects cursor-filter mixing", () => {
    expect(auditListQuerySchema.parse({ since: "0", limit: "500" })).toEqual({
      since: 0,
      limit: 500,
    });
    expect(() =>
      auditListQuerySchema.parse({ cursor: "opaque", resource: SITE_ID }),
    ).toThrow(/cannot be combined/i);
    expect(() => auditListQuerySchema.parse({ limit: "501" })).toThrow();
  });

  it("requires Audit page outcomes and error codes to agree", () => {
    expect(() =>
      auditPageSchema.parse({
        events: [
          {
            id: SITE_ID,
            occurredAt: 1,
            requestId: null,
            correlationId: CORRELATION_ID,
            actor: { type: "anonymous", id: null },
            action: "site.deleted",
            resourceType: "site",
            resourceId: SITE_ID,
            outcome: "failed",
            errorCode: null,
            metadata: { siteId: SITE_ID, isSystem: false },
          },
        ],
        nextCursor: null,
      }),
    ).toThrow(/inconsistent/i);
  });
});
