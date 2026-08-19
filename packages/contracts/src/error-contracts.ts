import { z } from "zod";

export const errorCodeSchema = z.enum([
  "INVALID_INPUT",
  "SLUG_CONFLICT",
  "SITE_NOT_FOUND",
  "SITE_EXPIRED",
  "SITE_NOT_EXPIRED",
  "SYSTEM_SITE_IMMUTABLE",
  "DEPLOYMENT_NOT_FOUND",
  "STALE_DEPLOYMENT",
  "LIMIT_EXCEEDED",
  "INVALID_ARTIFACT",
  "INTERNAL_ERROR",
]);

export type ErrorCode = z.infer<typeof errorCodeSchema>;

export const errorDetailsSchema = z.record(
  z.string(),
  z.union([z.string(), z.number()]),
);

export const errorResponseSchema = z
  .object({
    error: z
      .object({
        code: errorCodeSchema,
        message: z.string(),
        details: errorDetailsSchema,
      })
      .strict(),
  })
  .strict();

export type ErrorResponse = z.infer<typeof errorResponseSchema>;
