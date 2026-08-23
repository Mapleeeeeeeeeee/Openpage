---
name: openpage-publish
description: Publish and inspect static pages through the installed Openpage `page` CLI. Triggers include requests to deploy or update HTML, a directory, or a ZIP; list or inspect sites; view deployment history; get an Artifact URL; or Chinese requests such as 「發布頁面」、「更新網站」、「列出頁面」、「查部署紀錄」、「取得頁面網址」. Keep Server deployment, rollback, retention, restore, delete, and audit work outside this skill.
---

# Openpage Publish

Use the installed `page` client to publish and inspect Openpage sites. This workflow is for client operations against an already deployed Openpage Server.

## Establish the CLI boundary

The CLI is the machine contract, so keep all Openpage state changes and reads behind it.

1. Run `page --version` before the first Openpage operation. If it is missing or exits nonzero, stop and tell the user to install or repair the Openpage client.
2. Run every subsequent Openpage command with `--json`. Use the existing configured API URL unless the user supplies a command-level `--api-url`.
3. Capture the exit status and complete stdout separately. Parse stdout as exactly one JSON document; treat trailing non-whitespace output, invalid JSON, or multiple documents as an integration failure.
4. Treat a nonzero exit status as failure even if stdout looks successful. Treat a JSON document with `ok: false` as failure even if the exit status is zero. On failure, report the exit status and preserve `error.code`, `error.message`, `error.details`, and `error.details.requestId` when present.
5. On exit zero with valid JSON that is not explicitly `ok: false`, use the returned document as the result. Some read commands intentionally return a command-specific JSON document rather than an `ok` envelope.

Use only `page` for Openpage operations. Work from existing CLI config or a user-provided `--api-url`; leave credentials and other secrets unchanged. Server startup or deployment, direct Management HTTP calls, SQLite access, and token storage belong outside this workflow.

## Resolve the intended site

An update or lookup must not act on a guessed target because similar names and URLs can identify different content.

- Accept an exact Artifact URL or site UUID as the target.
- If the user gives a label, partial name, or ambiguous description, run `page list --json`, present the matching sites with their IDs and Artifact URLs, and ask the user to choose. Do not proceed while multiple matches remain.
- Before changing an existing site, run `page show <url-or-uuid> --json` and summarize the resolved site. If it differs from the user's request, stop and ask for correction.
- Keep command-level `--api-url <url>` on each command in a task when the user supplied it. Do not persist it unless the user separately asks to configure the CLI.

## Publish new content

Use `page deploy <path> --json` when the user wants a new site. Pass only options the user requested, such as name, label, or retention at creation time. Let the CLI validate paths and artifacts.

After success, report the site ID, deployment version, and canonical Artifact URL returned by the JSON. Do not infer a URL from a name or Server address.

## Update an existing site

Use `page deploy <path> --to <url-or-uuid> --json` only after resolving the exact target. Report the new deployment version and canonical Artifact URL from the returned JSON.

A stale deployment conflict protects concurrent work. First report the conflict, its details, and request ID. Ask the user whether to overwrite the newer active deployment. Add `--force` only after the user explicitly confirms that overwrite for the identified site and artifact; otherwise leave the site unchanged.

## Inspect publishing state

Choose the smallest read-only command that answers the request:

- `page list --json` lists sites.
- `page show <url-or-uuid> --json` shows one resolved site and its current Artifact URL.
- `page history <url-or-uuid> --json` shows deployment history.

For “give me the page link” requests, return the canonical `artifactUrl` from the JSON result. Keep the command read-only; opening a browser is outside this machine-oriented workflow.

## Hand off administrative work

Use `openpage-admin` for rollback, retention changes, restoring expired sites, permanent deletion, and audit queries. Server deployment and diagnosis require the project's Server operations workflow rather than either client skill.

## Verify before reporting completion

Confirm that `page --version` succeeded, every Openpage command used `--json`, stdout contained one valid JSON document, and the exit status and JSON did not signal failure. For mutations, report only identifiers, versions, and Artifact URLs returned by the successful command.
