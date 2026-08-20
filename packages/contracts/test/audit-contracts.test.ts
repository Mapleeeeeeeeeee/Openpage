import { describe, expect, it } from "vitest";

import {
  auditAttemptInputSchema,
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
});
