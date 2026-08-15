import { z } from "zod";

export const sourceKindSchema = z.enum(["html", "zip"]);

export type SourceKind = z.infer<typeof sourceKindSchema>;

export const siteNameSchema = z.string().trim().min(1).max(120);

export const slugSchema = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);

export const siteIdSchema = z.uuid();
export const deploymentIdSchema = z.uuid();
export const utcDateTimeSchema = z.iso.datetime();

export const createSiteFieldsSchema = z.object({
  name: siteNameSchema,
  slug: slugSchema,
});

export type CreateSiteFields = z.infer<typeof createSiteFieldsSchema>;

export const siteIdParamsSchema = z.object({
  siteId: siteIdSchema,
});

export type SiteIdParams = z.infer<typeof siteIdParamsSchema>;

export const rollbackRequestSchema = z.object({
  deploymentId: deploymentIdSchema,
});

export type RollbackRequest = z.infer<typeof rollbackRequestSchema>;

export const deploymentResponseSchema = z.object({
  id: deploymentIdSchema,
  versionNumber: z.int().positive(),
  sourceKind: sourceKindSchema,
  sourceFilename: z.string().min(1).max(255),
  fileCount: z.int().positive(),
  totalBytes: z.int().nonnegative(),
  createdAt: utcDateTimeSchema,
  isActive: z.boolean(),
});

export type DeploymentResponse = z.infer<typeof deploymentResponseSchema>;

export const siteSummaryResponseSchema = z.object({
  id: siteIdSchema,
  name: siteNameSchema,
  slug: slugSchema,
  isSystem: z.boolean(),
  artifactUrl: z.url(),
  activeDeploymentId: deploymentIdSchema,
  createdAt: utcDateTimeSchema,
  updatedAt: utcDateTimeSchema,
});

export type SiteSummaryResponse = z.infer<typeof siteSummaryResponseSchema>;

export const siteDetailResponseSchema = siteSummaryResponseSchema.extend({
  deployments: z.array(deploymentResponseSchema),
});

export type SiteDetailResponse = z.infer<typeof siteDetailResponseSchema>;

export const siteListResponseSchema = z.object({
  sites: z.array(siteSummaryResponseSchema),
});

export type SiteListResponse = z.infer<typeof siteListResponseSchema>;

export const healthResponseSchema = z.object({
  status: z.literal("ok"),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;
