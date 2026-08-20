import {
  auditActionSchema,
  auditOutcomeSchema,
  siteIdSchema,
  type AuditAction,
  type AuditOutcome,
} from "@static-html-publishing/contracts";

import { CliError } from "../cli-error.js";

export type AuditListCommandOptions = {
  since?: string;
  action?: string;
  resource?: string;
  outcome?: string;
  limit?: string;
  cursor?: string;
};

export type ParsedAuditListOptions = {
  since: number | null;
  action: AuditAction | null;
  resourceId: string | null;
  outcome: AuditOutcome | null;
  limit: number;
  cursor: string | null;
};

const durationPattern = /^(?<amount>[1-9]\d*)(?<unit>[smhdw])$/u;
const durationMultipliers = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
} as const;

export function parseAuditListOptions(
  options: AuditListCommandOptions,
  now: number = Date.now(),
): ParsedAuditListOptions {
  if (
    options.cursor !== undefined &&
    (options.since !== undefined ||
      options.action !== undefined ||
      options.resource !== undefined ||
      options.outcome !== undefined)
  ) {
    throw usage("--cursor cannot be combined with audit filters.");
  }
  if (
    options.cursor !== undefined &&
    (options.cursor.length === 0 || options.cursor.length > 8_192)
  ) {
    throw usage("--cursor is invalid.");
  }
  const limit = options.limit === undefined ? 100 : Number(options.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw usage("--limit must be an integer from 1 through 500.");
  }
  return {
    since: options.since === undefined ? null : parseSince(options.since, now),
    action: parseOptional(auditActionSchema, options.action, "--action"),
    resourceId: parseOptional(siteIdSchema, options.resource, "--resource"),
    outcome: parseOptional(auditOutcomeSchema, options.outcome, "--outcome"),
    limit,
    cursor: options.cursor ?? null,
  };
}

function parseSince(value: string, now: number): number {
  const match = durationPattern.exec(value);
  const amountText = match?.groups?.amount;
  const unit = match?.groups?.unit as
    keyof typeof durationMultipliers | undefined;
  if (amountText === undefined || unit === undefined) {
    throw usage("--since must be a positive duration such as 30m, 24h, or 7d.");
  }
  const duration = Number(amountText) * durationMultipliers[unit];
  if (!Number.isSafeInteger(duration) || duration > now) {
    throw usage("--since duration is outside the supported range.");
  }
  return now - duration;
}

function parseOptional<T>(
  schema: {
    safeParse(value: unknown): { success: true; data: T } | { success: false };
  },
  value: string | undefined,
  option: string,
): T | null {
  if (value === undefined) return null;
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw usage(`${option} is invalid.`);
  return parsed.data;
}

function usage(message: string): CliError {
  return new CliError("USAGE_ERROR", message);
}
