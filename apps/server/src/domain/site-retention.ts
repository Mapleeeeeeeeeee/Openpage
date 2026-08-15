import {
  RETENTION_GRACE_DAYS,
  retentionPolicySchema,
  utcDateTimeSchema,
  type RetentionPolicy,
} from "@static-html-publishing/contracts";

export {
  DEFAULT_SITE_RETENTION_DAYS,
  RETENTION_GRACE_DAYS,
  type RetentionPolicy,
} from "@static-html-publishing/contracts";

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
