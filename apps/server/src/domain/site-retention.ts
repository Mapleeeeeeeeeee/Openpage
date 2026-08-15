import {
  retentionPolicySchema,
  utcDateTimeSchema,
  type RetentionPolicy,
} from "@static-html-publishing/contracts";

export type { RetentionPolicy } from "@static-html-publishing/contracts";

export const RETENTION_GRACE_DAYS = 3;
export const DEFAULT_SITE_RETENTION_DAYS = 14;

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1_000;

function addUtcDays(timestamp: string, days: number): string {
  const utcTimestamp = utcDateTimeSchema.parse(timestamp);
  return new Date(
    Date.parse(utcTimestamp) + days * MILLISECONDS_PER_DAY,
  ).toISOString();
}

export function calculateExpiresAt(
  activityAt: string,
  policy: RetentionPolicy,
): string | null {
  const utcActivityAt = utcDateTimeSchema.parse(activityAt);
  const validPolicy = retentionPolicySchema.parse(policy);

  if (validPolicy.mode === "forever") {
    return null;
  }

  return addUtcDays(utcActivityAt, validPolicy.days);
}

export function calculatePurgeAfter(expiredAt: string): string {
  return addUtcDays(expiredAt, RETENTION_GRACE_DAYS);
}
