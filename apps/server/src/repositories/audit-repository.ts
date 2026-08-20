import { randomUUID } from "node:crypto";

import {
  auditAttemptInputSchema,
  auditSuccessInputSchema,
  type AuditAttemptInput,
  type AuditInput,
  type AuditSuccessInput,
} from "@static-html-publishing/contracts";
import type Database from "better-sqlite3";

export type PreparedAuditSuccess = Readonly<{
  input: AuditSuccessInput;
  metadataJson: string;
}>;

export interface AuditWriter {
  insertSuccess(input: AuditSuccessInput): void;
  insertAttempt(input: AuditAttemptInput): void;
}

export class SqliteAuditRepository implements AuditWriter {
  readonly #insertStatement: Database.Statement<
    [
      string,
      number,
      string | null,
      string,
      "anonymous" | "system",
      null,
      AuditInput["action"],
      "site",
      string | null,
      AuditInput["outcome"],
      AuditInput["errorCode"],
      string,
    ]
  >;

  public constructor(database: Database.Database) {
    this.#insertStatement = database.prepare(`
      INSERT INTO audit_events (
        id, occurred_at, request_id, correlation_id, actor_type, actor_id,
        action, resource_type, resource_id, outcome, error_code, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  public prepareSuccess(input: AuditSuccessInput): PreparedAuditSuccess {
    const validated = auditSuccessInputSchema.parse(input);
    return {
      input: validated,
      metadataJson: JSON.stringify(validated.metadata),
    };
  }

  public insertPreparedSuccess(
    prepared: PreparedAuditSuccess,
    metadataJson: string = prepared.metadataJson,
  ): void {
    this.#insert(prepared.input, metadataJson);
  }

  public insertSuccess(input: AuditSuccessInput): void {
    this.insertPreparedSuccess(this.prepareSuccess(input));
  }

  public insertAttempt(input: AuditAttemptInput): void {
    const validated = auditAttemptInputSchema.parse(input);
    this.#insert(validated, JSON.stringify(validated.metadata));
  }

  #insert(input: AuditInput, metadataJson: string): void {
    this.#insertStatement.run(
      randomUUID(),
      input.occurredAt,
      input.requestId,
      input.correlationId,
      input.actor.type,
      input.actor.id,
      input.action,
      input.resourceType,
      input.resourceId,
      input.outcome,
      input.errorCode,
      metadataJson,
    );
  }
}
