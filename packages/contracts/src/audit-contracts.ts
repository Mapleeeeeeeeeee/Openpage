import { z } from "zod";

import { errorCodeSchema, type ErrorCode } from "./error-contracts.js";
import { deploymentIdSchema, siteIdSchema } from "./site-contracts.js";

export const AUDIT_METADATA_MAX_BYTES = 4096;

export const auditOutcomeSchema = z.enum(["succeeded", "rejected", "failed"]);
export const auditActionSchema = z.enum([
  "site.created",
  "deployment.published",
  "deployment.rolled_back",
  "retention.changed",
  "site.restored",
  "site.expired",
  "site.purged",
  "site.deleted",
  "system_demo.seeded",
  "system_demo.updated",
]);
export const auditActorSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("anonymous"), id: z.null() }).strict(),
  z.object({ type: z.literal("system"), id: z.null() }).strict(),
]);

export type AuditOutcome = z.infer<typeof auditOutcomeSchema>;
export type AuditAction = z.infer<typeof auditActionSchema>;
export type AuditActor = z.infer<typeof auditActorSchema>;

export type AuditIdentity = {
  occurredAt: number;
  requestId: string | null;
  correlationId: string;
  actor: AuditActor;
};

export type AuditSuccessMetadataByAction = {
  "site.created": {
    siteId: string;
    deploymentId: string;
    version: number;
    isSystem: boolean;
  };
  "deployment.published": {
    siteId: string;
    deploymentId: string;
    version: number;
    expectedActiveDeploymentId: string;
    actualActiveDeploymentId: string;
    isSystem: boolean;
  };
  "deployment.rolled_back": {
    siteId: string;
    deploymentId: string;
    expectedActiveDeploymentId: string;
    actualActiveDeploymentId: string;
    isSystem: boolean;
  };
  "retention.changed": {
    siteId: string;
    retentionDays: number | null;
    isSystem: boolean;
  };
  "site.restored": { siteId: string; retentionDays: number; isSystem: boolean };
  "site.expired": { siteId: string; retentionDays: number; isSystem: boolean };
  "site.purged": { siteId: string; isSystem: boolean };
  "site.deleted": { siteId: string; isSystem: boolean };
  "system_demo.seeded": {
    siteId: string;
    deploymentId: string;
    version: number;
    isSystem: true;
  };
  "system_demo.updated": {
    siteId: string;
    deploymentId: string;
    version: number;
    isSystem: true;
  };
};

export type AuditAttemptMetadataByAction = {
  "site.created": { siteId: string | null; isSystem: false };
  "deployment.published": {
    siteId: string | null;
    expectedActiveDeploymentId: string | null;
    actualActiveDeploymentId: string | null;
    isSystem: boolean;
  };
  "deployment.rolled_back": {
    siteId: string | null;
    deploymentId: string | null;
    expectedActiveDeploymentId: string | null;
    actualActiveDeploymentId: string | null;
    isSystem: boolean;
  };
  "retention.changed": {
    siteId: string | null;
    retentionDays: number | null;
    isSystem: boolean;
  };
  "site.restored": { siteId: string | null; isSystem: boolean };
  "site.expired": {
    siteId: string | null;
    retentionDays: number;
    isSystem: boolean;
  };
  "site.purged": { siteId: string | null; isSystem: boolean };
  "site.deleted": { siteId: string | null; isSystem: boolean };
  "system_demo.seeded": { siteId: string | null; isSystem: true };
  "system_demo.updated": { siteId: string | null; isSystem: true };
};

export type AuditSuccessInput = {
  [A in AuditAction]: AuditIdentity & {
    action: A;
    outcome: "succeeded";
    errorCode: null;
    resourceType: "site";
    resourceId: string;
    metadata: AuditSuccessMetadataByAction[A];
  };
}[AuditAction];

export type AuditAttemptInput = {
  [A in AuditAction]: AuditIdentity &
    (
      | {
          action: A;
          outcome: "rejected";
          errorCode: ErrorCode;
          resourceType: "site";
          resourceId: string | null;
          metadata: AuditAttemptMetadataByAction[A];
        }
      | {
          action: A;
          outcome: "failed";
          errorCode: ErrorCode;
          resourceType: "site";
          resourceId: string | null;
          metadata: AuditAttemptMetadataByAction[A];
        }
    );
}[AuditAction];

export type AuditAttemptIntent = {
  [A in AuditAction]: AuditIdentity & {
    action: A;
    resourceType: "site";
    resourceId: string | null;
    metadata: AuditAttemptMetadataByAction[A];
  };
}[AuditAction];

export type AuditAttemptResult = {
  outcome: "rejected" | "failed";
  errorCode: ErrorCode;
};

export function createAuditAttemptInput(
  intent: AuditAttemptIntent,
  result: AuditAttemptResult,
): AuditAttemptInput {
  return auditAttemptInputSchema.parse({ ...intent, ...result });
}

export type AuditInput = AuditSuccessInput | AuditAttemptInput;

export const auditEventSchema = z
  .object({
    id: z.uuid(),
    occurredAt: z.number().int().nonnegative().safe(),
    requestId: z.string().min(1).max(128).nullable(),
    correlationId: z.uuid(),
    actor: auditActorSchema,
    action: auditActionSchema,
    resourceType: z.literal("site"),
    resourceId: siteIdSchema.nullable(),
    outcome: auditOutcomeSchema,
    errorCode: errorCodeSchema.nullable(),
    metadata: z.record(
      z.string(),
      z.union([z.string(), z.number(), z.boolean(), z.null()]),
    ),
  })
  .strict()
  .superRefine((event, context) => {
    if ((event.outcome === "succeeded") !== (event.errorCode === null)) {
      context.addIssue({
        code: "custom",
        message: "Audit outcome and error code are inconsistent",
        path: ["errorCode"],
      });
    }
  });

const optionalIntegerQuery = z.coerce
  .number()
  .int()
  .nonnegative()
  .safe()
  .optional();
const optionalLimitQuery = z.coerce.number().int().min(1).max(500).optional();

export const auditListQuerySchema = z
  .object({
    since: optionalIntegerQuery,
    action: auditActionSchema.optional(),
    resource: siteIdSchema.optional(),
    outcome: auditOutcomeSchema.optional(),
    limit: optionalLimitQuery,
    cursor: z.string().min(1).max(8192).optional(),
  })
  .strict()
  .superRefine((query, context) => {
    if (
      query.cursor !== undefined &&
      (query.since !== undefined ||
        query.action !== undefined ||
        query.resource !== undefined ||
        query.outcome !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        message: "Cursor cannot be combined with audit filters",
        path: ["cursor"],
      });
    }
  });

export const auditPageSchema = z
  .object({
    events: z.array(auditEventSchema),
    nextCursor: z.string().nullable(),
  })
  .strict();

export type AuditEvent = z.infer<typeof auditEventSchema>;
export type AuditListQuery = z.infer<typeof auditListQuerySchema>;
export type AuditPage = z.infer<typeof auditPageSchema>;

export type AuditListFilter = {
  since: number | null;
  action: AuditAction | null;
  resourceId: string | null;
  outcome: AuditOutcome | null;
  limit: number;
  cursor: string | null;
};

const identityShape = {
  occurredAt: z.number().int().nonnegative().safe(),
  requestId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[\x21-\x7e]+$/u)
    .nullable(),
  correlationId: z.uuid(),
  actor: auditActorSchema,
  resourceType: z.literal("site"),
};
const retentionDays = z.number().int().positive();
const siteMetadata = z
  .object({ siteId: siteIdSchema, isSystem: z.boolean() })
  .strict();
const attemptSiteMetadata = z
  .object({ siteId: siteIdSchema.nullable(), isSystem: z.boolean() })
  .strict();
const attemptMetadataByAction = {
  "site.created": z
    .object({ siteId: siteIdSchema.nullable(), isSystem: z.literal(false) })
    .strict(),
  "deployment.published": z
    .object({
      siteId: siteIdSchema.nullable(),
      expectedActiveDeploymentId: deploymentIdSchema.nullable(),
      actualActiveDeploymentId: deploymentIdSchema.nullable(),
      isSystem: z.boolean(),
    })
    .strict(),
  "deployment.rolled_back": z
    .object({
      siteId: siteIdSchema.nullable(),
      deploymentId: deploymentIdSchema.nullable(),
      expectedActiveDeploymentId: deploymentIdSchema.nullable(),
      actualActiveDeploymentId: deploymentIdSchema.nullable(),
      isSystem: z.boolean(),
    })
    .strict(),
  "retention.changed": z
    .object({
      siteId: siteIdSchema.nullable(),
      retentionDays: retentionDays.nullable(),
      isSystem: z.boolean(),
    })
    .strict(),
  "site.restored": attemptSiteMetadata,
  "site.expired": z
    .object({
      siteId: siteIdSchema.nullable(),
      retentionDays,
      isSystem: z.boolean(),
    })
    .strict(),
  "site.purged": attemptSiteMetadata,
  "site.deleted": attemptSiteMetadata,
  "system_demo.seeded": z
    .object({ siteId: siteIdSchema.nullable(), isSystem: z.literal(true) })
    .strict(),
  "system_demo.updated": z
    .object({ siteId: siteIdSchema.nullable(), isSystem: z.literal(true) })
    .strict(),
} as const;
const successMetadataByAction = {
  "site.created": z
    .object({
      siteId: siteIdSchema,
      deploymentId: deploymentIdSchema,
      version: z.number().int().positive(),
      isSystem: z.boolean(),
    })
    .strict(),
  "deployment.published": z
    .object({
      siteId: siteIdSchema,
      deploymentId: deploymentIdSchema,
      version: z.number().int().positive(),
      expectedActiveDeploymentId: deploymentIdSchema,
      actualActiveDeploymentId: deploymentIdSchema,
      isSystem: z.boolean(),
    })
    .strict(),
  "deployment.rolled_back": z
    .object({
      siteId: siteIdSchema,
      deploymentId: deploymentIdSchema,
      expectedActiveDeploymentId: deploymentIdSchema,
      actualActiveDeploymentId: deploymentIdSchema,
      isSystem: z.boolean(),
    })
    .strict(),
  "retention.changed": z
    .object({
      siteId: siteIdSchema,
      retentionDays: retentionDays.nullable(),
      isSystem: z.boolean(),
    })
    .strict(),
  "site.restored": z
    .object({ siteId: siteIdSchema, retentionDays, isSystem: z.boolean() })
    .strict(),
  "site.expired": z
    .object({ siteId: siteIdSchema, retentionDays, isSystem: z.boolean() })
    .strict(),
  "site.purged": siteMetadata,
  "site.deleted": siteMetadata,
  "system_demo.seeded": z
    .object({
      siteId: siteIdSchema,
      deploymentId: deploymentIdSchema,
      version: z.number().int().positive(),
      isSystem: z.literal(true),
    })
    .strict(),
  "system_demo.updated": z
    .object({
      siteId: siteIdSchema,
      deploymentId: deploymentIdSchema,
      version: z.number().int().positive(),
      isSystem: z.literal(true),
    })
    .strict(),
} as const;

function inputSchemas(
  outcome: "succeeded" | "rejected" | "failed",
): z.ZodType[] {
  return auditActionSchema.options.map((action) => {
    const metadata =
      outcome === "succeeded"
        ? successMetadataByAction[action]
        : attemptMetadataByAction[action];
    return z
      .object({
        ...identityShape,
        action: z.literal(action),
        outcome: z.literal(outcome),
        errorCode: outcome === "succeeded" ? z.null() : errorCodeSchema,
        resourceId:
          outcome === "succeeded" ? siteIdSchema : siteIdSchema.nullable(),
        metadata,
      })
      .strict();
  });
}

const auditSuccessBaseSchema = z.union(
  inputSchemas("succeeded") as [z.ZodType, z.ZodType, ...z.ZodType[]],
);
const auditAttemptBaseSchema = z.union([
  ...inputSchemas("rejected"),
  ...inputSchemas("failed"),
] as [z.ZodType, z.ZodType, ...z.ZodType[]]);

function enforceMetadataSize<T extends AuditInput>(
  schema: z.ZodType,
): z.ZodType<T> {
  return schema.refine(
    (input) =>
      new TextEncoder().encode(JSON.stringify((input as AuditInput).metadata))
        .byteLength <= AUDIT_METADATA_MAX_BYTES,
    {
      message: `Audit metadata must not exceed ${AUDIT_METADATA_MAX_BYTES} UTF-8 bytes`,
      path: ["metadata"],
    },
  ) as z.ZodType<T>;
}

export const auditSuccessInputSchema = enforceMetadataSize<AuditSuccessInput>(
  auditSuccessBaseSchema,
);
export const auditAttemptInputSchema = enforceMetadataSize<AuditAttemptInput>(
  auditAttemptBaseSchema,
);
export const auditInputSchema = z.union([
  auditSuccessInputSchema,
  auditAttemptInputSchema,
]);
