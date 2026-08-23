import { z } from "zod";

export const MIN_SITE_RETENTION_DAYS = 1;
export const MAX_SITE_RETENTION_DAYS = 365;
export const SUGGESTED_SITE_RETENTION_DAYS = 14;
export const RETENTION_GRACE_DAYS = 3;

export const sourceKindSchema = z.enum(["html", "zip"]);

export type SourceKind = z.infer<typeof sourceKindSchema>;

const controlCharacterPattern = /\p{Cc}/u;

function terminalSafeDisplayTextSchema(maxLength: number) {
  return z
    .string()
    .trim()
    .min(1)
    .max(maxLength)
    .refine(
      (value) => !controlCharacterPattern.test(value),
      "Control characters are not allowed",
    );
}

export const siteNameInputSchema = terminalSafeDisplayTextSchema(120);
export const siteNameSchema = siteNameInputSchema;

function legacySafeDisplayTextResponseSchema(maxLength: number) {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .overwrite((value) => value.replace(/\p{Cc}/gu, "�").trim())
    .min(1)
    .max(maxLength);
}

export const siteNameResponseSchema =
  legacySafeDisplayTextResponseSchema(120);

export const slugSchema = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);

export const siteIdSchema = z.uuid();
export const deploymentIdSchema = z.uuid();
export const utcDateTimeSchema = z.iso.datetime();
export const deploymentLabelInputSchema = terminalSafeDisplayTextSchema(120);
export const deploymentLabelSchema = deploymentLabelInputSchema;
export const deploymentLabelResponseSchema =
  legacySafeDisplayTextResponseSchema(120);

export const canonicalArtifactUrlSchema = z
  .url()
  .superRefine((value, context) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      context.addIssue({
        code: "custom",
        message: "Artifact URL must be a canonical HTTP(S) Site URL",
      });
      return;
    }
    const pathMatch = /^\/s\/([^/]+)\/$/u.exec(url.pathname);
    let decodedSlug: string | undefined;
    try {
      decodedSlug =
        pathMatch?.[1] === undefined
          ? undefined
          : decodeURIComponent(pathMatch[1]);
    } catch {
      decodedSlug = undefined;
    }
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== "" ||
      decodedSlug === undefined ||
      !slugSchema.safeParse(decodedSlug).success ||
      url.pathname !== `/s/${encodeURIComponent(decodedSlug)}/`
    ) {
      context.addIssue({
        code: "custom",
        message: "Artifact URL must be a canonical HTTP(S) Site URL",
      });
    }
  });

export const retentionPolicySchema = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("finite"),
      days: z
        .number()
        .int()
        .min(MIN_SITE_RETENTION_DAYS)
        .max(MAX_SITE_RETENTION_DAYS),
    })
    .strict(),
  z.object({ mode: z.literal("forever") }).strict(),
]);

export type RetentionPolicy = z.infer<typeof retentionPolicySchema>;

export const activeLifecycleSchema = z
  .object({
    status: z.literal("active"),
    lastActivityAt: utcDateTimeSchema,
    expiresAt: utcDateTimeSchema.nullable(),
  })
  .strict();

export type ActiveLifecycle = z.infer<typeof activeLifecycleSchema>;

export const expiredLifecycleSchema = z
  .object({
    status: z.literal("expired"),
    lastActivityAt: utcDateTimeSchema,
    expiredAt: utcDateTimeSchema,
    purgeAfter: utcDateTimeSchema,
  })
  .strict();

export type ExpiredLifecycle = z.infer<typeof expiredLifecycleSchema>;

export const siteLifecycleSchema = z.discriminatedUnion("status", [
  activeLifecycleSchema,
  expiredLifecycleSchema,
]);

export type SiteLifecycle = z.infer<typeof siteLifecycleSchema>;

export const updateRetentionRequestSchema = retentionPolicySchema;

export type UpdateRetentionRequest = z.infer<
  typeof updateRetentionRequestSchema
>;

const retentionDaysWireSchema = z
  .string()
  .regex(/^\d+$/u)
  .refine((value) => {
    const days = Number(value);
    return days >= MIN_SITE_RETENTION_DAYS && days <= MAX_SITE_RETENTION_DAYS;
  }, `Must be between ${MIN_SITE_RETENTION_DAYS} and ${MAX_SITE_RETENTION_DAYS}`);

export const createSiteFieldsSchema = z
  .object({
    name: siteNameInputSchema.optional(),
    slug: slugSchema.optional(),
    label: deploymentLabelInputSchema.optional(),
    retentionDays: retentionDaysWireSchema
      .optional()
      .describe("Finite retention in days; mutually exclusive with forever"),
    forever: z
      .literal("true")
      .optional()
      .describe("Keep the site forever; mutually exclusive with retentionDays"),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.retentionDays !== undefined && value.forever !== undefined) {
      context.addIssue({
        code: "custom",
        message: "retentionDays and forever are mutually exclusive",
        path: ["forever"],
      });
    }
  });

export type CreateSiteFields = z.infer<typeof createSiteFieldsSchema>;

export const createDeploymentFieldsSchema = z
  .object({
    label: deploymentLabelInputSchema.optional(),
    expectedActiveDeploymentId: deploymentIdSchema,
    force: z.literal("true").optional(),
  })
  .strict();

export type CreateDeploymentFields = z.infer<
  typeof createDeploymentFieldsSchema
>;

export const siteIdParamsSchema = z
  .object({
    siteId: siteIdSchema,
  })
  .strict();

export type SiteIdParams = z.infer<typeof siteIdParamsSchema>;

export const slugParamsSchema = z.object({ slug: slugSchema }).strict();

export type SlugParams = z.infer<typeof slugParamsSchema>;

export const rollbackRequestSchema = z.object({
  deploymentId: deploymentIdSchema,
});

export type RollbackRequest = z.infer<typeof rollbackRequestSchema>;

export const deploymentResponseSchema = z.object({
  id: deploymentIdSchema,
  versionNumber: z.int().positive(),
  label: deploymentLabelResponseSchema,
  sourceKind: sourceKindSchema,
  sourceFilename: z.string().min(1).max(255),
  fileCount: z.int().positive(),
  totalBytes: z.int().nonnegative(),
  createdAt: utcDateTimeSchema,
  isActive: z.boolean(),
});

export type DeploymentResponse = z.infer<typeof deploymentResponseSchema>;

const siteSummaryResponseObjectSchema = z.object({
  id: siteIdSchema,
  name: siteNameResponseSchema,
  slug: slugSchema,
  isSystem: z.boolean(),
  artifactUrl: canonicalArtifactUrlSchema,
  activeDeploymentId: deploymentIdSchema,
  createdAt: utcDateTimeSchema,
  updatedAt: utcDateTimeSchema,
  retention: retentionPolicySchema,
  lifecycle: siteLifecycleSchema,
});

type SiteRetentionFields = {
  retention: RetentionPolicy;
  lifecycle: SiteLifecycle;
};

function validateRetentionLifecycle(
  value: SiteRetentionFields,
  context: z.RefinementCtx,
): void {
  if (value.retention.mode === "forever") {
    if (value.lifecycle.status === "expired") {
      context.addIssue({
        code: "custom",
        message: "A forever site cannot be expired",
        path: ["lifecycle", "status"],
      });
      return;
    }

    if (value.lifecycle.expiresAt !== null) {
      context.addIssue({
        code: "custom",
        message: "A forever site must not have an expiry timestamp",
        path: ["lifecycle", "expiresAt"],
      });
    }
    return;
  }

  if (
    value.lifecycle.status === "active" &&
    value.lifecycle.expiresAt === null
  ) {
    context.addIssue({
      code: "custom",
      message: "An active finite site must have an expiry timestamp",
      path: ["lifecycle", "expiresAt"],
    });
  }
}

function validateCanonicalArtifactUrl(
  value: { slug: string; artifactUrl: string },
  context: z.RefinementCtx,
): void {
  const parsedUrl = canonicalArtifactUrlSchema.safeParse(value.artifactUrl);
  if (
    !parsedUrl.success ||
    new URL(parsedUrl.data).pathname !==
      `/s/${encodeURIComponent(value.slug)}/`
  ) {
    context.addIssue({
      code: "custom",
      message: "Artifact URL must identify the response slug",
      path: ["artifactUrl"],
    });
  }
}

function validateSiteSummary(
  value: SiteRetentionFields & { slug: string; artifactUrl: string },
  context: z.RefinementCtx,
): void {
  validateRetentionLifecycle(value, context);
  validateCanonicalArtifactUrl(value, context);
}

export const siteSummaryResponseSchema =
  siteSummaryResponseObjectSchema.superRefine(validateSiteSummary);

export type SiteSummaryResponse = z.infer<typeof siteSummaryResponseSchema>;

export const siteDetailResponseSchema = siteSummaryResponseObjectSchema
  .extend({
    deployments: z.array(deploymentResponseSchema),
  })
  .superRefine(validateSiteSummary);

export type SiteDetailResponse = z.infer<typeof siteDetailResponseSchema>;

export const siteListResponseSchema = z.object({
  sites: z.array(siteSummaryResponseSchema),
});

export type SiteListResponse = z.infer<typeof siteListResponseSchema>;

export const healthResponseSchema = z.object({
  status: z.literal("ok"),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;
