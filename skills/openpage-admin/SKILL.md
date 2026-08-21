---
name: openpage-admin
description: Administer existing Openpage sites through the installed `page` CLI. Triggers include rollback, retention changes, restoring expired sites, permanent deletion, audit queries, or Chinese requests such as 「回滾版本」、「修改保留期限」、「恢復過期頁面」、「刪除頁面」、「查稽核紀錄」. Keep publishing, Server deployment, direct HTTP or SQLite access, and credential management outside this skill.
---

# Openpage Admin

Use the installed `page` client for administrative operations against an already deployed Openpage Server. Read-only audit queries may run immediately; state-changing operations require an explicit, target-specific confirmation.

## Establish the CLI boundary

The CLI is the machine contract, so keep all Openpage state changes and reads behind it.

1. Run `page --version` before the first Openpage operation. If it is missing or exits nonzero, stop and tell the user to install or repair the Openpage client.
2. Run every subsequent Openpage command with `--json`. Use the existing configured API URL unless the user supplies a command-level `--api-url`.
3. Capture the exit status and complete stdout separately. Parse stdout as exactly one JSON document; treat trailing non-whitespace output, invalid JSON, or multiple documents as an integration failure.
4. Treat a nonzero exit status as failure even if stdout looks successful. Treat a JSON document with `ok: false` as failure even if the exit status is zero. On failure, report the exit status and preserve `error.code`, `error.message`, `error.details`, and `error.details.requestId` when present.
5. On exit zero with valid JSON that is not explicitly `ok: false`, use the returned document as the result. Audit queries intentionally return an audit-page document rather than an `ok` envelope.

Use only `page` for Openpage operations. Work from existing CLI config or a user-provided `--api-url`; leave credentials and other secrets unchanged. Server startup or deployment, direct Management HTTP calls, SQLite access, and token storage belong outside this workflow.

## Resolve the exact target

Administrative changes must bind confirmation to one site because a guessed or stale target can alter the wrong deployment.

- Accept an exact Artifact URL or site UUID as the target.
- If the user gives a label, partial name, or ambiguous description, run `page list --json`, present matching IDs and Artifact URLs, and ask the user to choose. Do not proceed while multiple matches remain.
- Before rollback, retention, restore, or delete, run `page show <url-or-uuid> --json` and summarize the resolved site ID, Artifact URL, active version, and current retention when available.
- Keep command-level `--api-url <url>` on each command in a task when the user supplied it. Do not persist it unless the user separately asks to configure the CLI.

## Confirm state-changing actions

Confirmation prevents an administrative request from silently changing the active deployment or removing content.

Before executing rollback, retention, restore, or delete:

1. State the exact site ID and Artifact URL.
2. State the requested change and its effect. For rollback, include the destination version; for retention, include the new policy; for restore, state that the expired site will become active; for delete, state that deletion is permanent.
3. Ask for an explicit confirmation for that action and target. Inspection, planning, or a general request to “clean things up” does not count as confirmation.
4. Execute only after the user confirms. If the target or requested value changes, obtain a new confirmation.

The CLI's safety flags are evidence of user intent, not defaults. Never add `--force` based on inference. Add it only after presenting the stale-deployment conflict and receiving explicit approval to overwrite the newer active deployment. Add delete's required `--yes` only after the confirmation above; the flag does not replace confirmation.

## Roll back a deployment

Run `page history <url-or-uuid> --json` to verify that the requested positive integer version belongs to the resolved site. Present the current and destination versions, obtain confirmation, then run `page rollback <url-or-uuid> <version> --json`.

After success, report the active version and canonical Artifact URL returned by the JSON.

## Change retention

Present the current policy and requested policy, obtain confirmation, then use exactly one policy form:

- `page retention <url-or-uuid> --days <1-365> --json`
- `page retention <url-or-uuid> --forever --json`

Report the retention value returned by the successful command. Leave the policy unchanged when the user has not supplied a concrete value.

## Restore an expired site

After resolving the site and obtaining confirmation, run `page restore <url-or-uuid> --json`. Report the restored site ID and canonical Artifact URL returned by the JSON.

## Permanently delete a site

After resolving the site and obtaining a target-specific permanent-deletion confirmation, run `page delete <url-or-uuid> --yes --json`. Report success only when the exit status is zero and the single JSON document does not signal failure. Include the deleted site ID returned by the CLI.

## Query audit history

Audit queries are read-only and do not need confirmation. Use `page audit list --json` with only the filters the user requested: since, action, resource site ID, outcome, limit, or an opaque cursor.

Treat a cursor as opaque. When following `nextCursor`, pass only `--cursor <cursor>` and the intended page limit; do not replay first-page filters. Return the events and next cursor from the audit-page JSON. Preserve request IDs from failures so operators can correlate CLI errors with Server logs.

## Hand off publishing and Server work

Use `openpage-publish` for creating or updating content, listing sites, showing sites, deployment history requested for inspection, and retrieving Artifact URLs. Server deployment, container operations, direct database work, and credential management require the project's Server operations workflow.

## Verify before reporting completion

Confirm that `page --version` succeeded, every Openpage command used `--json`, stdout contained one valid JSON document, and the exit status and JSON did not signal failure. For every state change, also confirm that the user approved the exact target and effect before the command ran.
