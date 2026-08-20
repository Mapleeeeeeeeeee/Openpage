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
  "AUDIT_QUERY_TEMPORARILY_UNAVAILABLE",
]);

export type ErrorCode = z.infer<typeof errorCodeSchema>;

export const errorDetailsSchema = z.record(
  z.string(),
  z.union([z.string(), z.number()]),
);

function errorResponseSchemaWithCodeSchema(codeSchema: z.ZodType<ErrorCode>) {
  return z
    .object({
      error: z
        .object({
          code: codeSchema,
          message: z.string(),
          details: errorDetailsSchema,
        })
        .strict(),
    })
    .strict();
}

export const errorResponseSchema =
  errorResponseSchemaWithCodeSchema(errorCodeSchema);

export function errorResponseSchemaForCodes(
  codes: readonly [ErrorCode, ...ErrorCode[]],
) {
  return errorResponseSchemaWithCodeSchema(z.enum(codes));
}

export type ErrorResponse = z.infer<typeof errorResponseSchema>;
