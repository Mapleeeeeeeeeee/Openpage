import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SKILL_NAMES } from "./distribution-contract.mjs";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const skillsRoot = path.join(repositoryRoot, "skills");
const expectedSkills = SKILL_NAMES;

async function readSkill(name) {
  return readFile(path.join(skillsRoot, name, "SKILL.md"), "utf8");
}

function parseFrontmatter(source) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(source);
  assert.ok(match, "SKILL.md must begin with YAML frontmatter");
  const entries = new Map();
  for (const line of match[1].split("\n")) {
    const separator = line.indexOf(":");
    assert.notEqual(separator, -1, `invalid frontmatter line: ${line}`);
    entries.set(line.slice(0, separator), line.slice(separator + 1).trim());
  }
  return entries;
}

function commandSamples(source) {
  return [...source.matchAll(/`(page [^`\n]+)`/g)].map((match) => match[1]);
}

function markdownSection(source, heading) {
  const headingLine = `${heading}\n`;
  const start = source.indexOf(headingLine);
  assert.notEqual(start, -1, `missing section: ${heading}`);
  const contentStart = start + headingLine.length;
  const nextHeading = source.indexOf("\n## ", contentStart);
  return source.slice(
    contentStart,
    nextHeading === -1 ? source.length : nextHeading,
  );
}

test("given the release skills root, it exposes exactly the two documented skills", async () => {
  const entries = await readdir(skillsRoot, { withFileTypes: true });
  const directories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(directories, expectedSkills);

  for (const name of expectedSkills) {
    const files = await readdir(path.join(skillsRoot, name));
    assert.deepEqual(files, ["SKILL.md"]);
  }
});

test("given both skill manifests, their portable trigger boundaries remain distinct", async () => {
  const publish = await readSkill("openpage-publish");
  const admin = await readSkill("openpage-admin");
  const publishMetadata = parseFrontmatter(publish);
  const adminMetadata = parseFrontmatter(admin);

  assert.deepEqual([...publishMetadata.keys()], ["name", "description"]);
  assert.deepEqual([...adminMetadata.keys()], ["name", "description"]);
  assert.equal(publishMetadata.get("name"), "openpage-publish");
  assert.equal(adminMetadata.get("name"), "openpage-admin");

  const publishDescription = publishMetadata.get("description");
  const adminDescription = adminMetadata.get("description");
  for (const trigger of [
    "deploy",
    "update",
    "list",
    "history",
    "Artifact URL",
    "發布頁面",
    "更新網站",
    "列出頁面",
    "查部署紀錄",
    "取得頁面網址",
  ]) {
    assert.match(publishDescription, new RegExp(trigger, "i"));
  }
  for (const negative of [
    "rollback",
    "retention",
    "restore",
    "delete",
    "audit",
  ]) {
    assert.match(publishDescription, new RegExp(negative, "i"));
  }
  for (const trigger of [
    "rollback",
    "retention",
    "restoring",
    "deletion",
    "audit",
    "回滾版本",
    "修改保留期限",
    "恢復過期頁面",
    "刪除頁面",
    "查稽核紀錄",
  ]) {
    assert.match(adminDescription, new RegExp(trigger, "i"));
  }
  for (const negative of [
    "publishing",
    "Server deployment",
    "HTTP",
    "SQLite",
    "credential",
  ]) {
    assert.match(adminDescription, new RegExp(negative, "i"));
  }
});

test("given either workflow, Openpage operations stay on the page JSON contract", async () => {
  for (const name of expectedSkills) {
    const source = await readSkill(name);
    const cliBoundary = markdownSection(
      source,
      "## Establish the CLI boundary",
    );
    assert.match(source, /page --version/);
    assert.match(source, /exactly one JSON document/);
    assert.match(
      cliBoundary,
      /^4\. Treat a nonzero exit status as failure even if stdout looks successful\./m,
    );
    assert.doesNotMatch(
      source,
      /Treat a nonzero exit status as success|ignore (?:a )?nonzero exit status/i,
    );
    assert.match(source, /ok: false/);
    assert.match(source, /error\.details\.requestId/);
    assert.match(source, /direct Management HTTP calls/);
    assert.match(source, /SQLite access/);
    assert.match(source, /token storage/);

    const commands = commandSamples(source);
    assert.ok(
      commands.length > 0,
      `${name} must include page command guidance`,
    );
    for (const command of commands) {
      if (command === "page --version") continue;
      assert.match(command, /(?:^| )--json(?: |$)/, `${command} must use JSON`);
      assert.doesNotMatch(
        command,
        /(?:curl|wget|sqlite3|docker|npm|pnpm|node)\b/,
      );
    }

    assert.doesNotMatch(
      source,
      /https?:\/\//,
      `${name} must not embed an HTTP endpoint`,
    );
    assert.doesNotMatch(source, /\b(?:curl|wget|sqlite3)\s+[^\n]+/);
    assert.doesNotMatch(source, /(?:TOKEN|API_KEY|AUTHORIZATION)=/);
    assert.doesNotMatch(
      source,
      /\b(?:start|launch|run|deploy)\s+(?:(?:an?|the)\s+)?(?:Openpage\s+)?Server\b/i,
    );
    assert.doesNotMatch(
      source,
      /`(?:npm|pnpm|node|docker(?: compose)?)\s+(?:start|run|serve|up)\b[^`]*`/i,
    );
  }
});

test("given an ambiguous or stale publish target, the workflow resolves and confirms it", async () => {
  const source = await readSkill("openpage-publish");
  const targetResolution = markdownSection(
    source,
    "## Resolve the intended site",
  );
  assert.match(targetResolution, /partial name, or ambiguous description/);
  assert.match(
    targetResolution,
    /Do not proceed while multiple matches remain/,
  );
  assert.match(
    targetResolution,
    /Before changing an existing site, run `page show <url-or-uuid> --json`/,
  );
  assert.ok(
    source.indexOf("`page show <url-or-uuid> --json`") <
      source.indexOf("`page deploy <path> --to <url-or-uuid> --json`"),
    "the target preflight must be documented before the update command",
  );
  assert.match(source, /Ask the user whether to overwrite/);
  assert.match(source, /Add `--force` only after the user explicitly confirms/);
  assert.match(
    source,
    /Use `openpage-admin` for rollback, retention changes, restoring expired sites, permanent deletion, and audit queries/,
  );
  assert.doesNotMatch(
    source,
    /`page (?:rollback|retention|restore|delete|audit list)\b/,
  );
});

test("given an administrative mutation, confirmation precedes its safety flags", async () => {
  const source = await readSkill("openpage-admin");
  const confirmationSection = markdownSection(
    source,
    "## Confirm state-changing actions",
  );
  const confirmation = source.indexOf("## Confirm state-changing actions");
  assert.match(
    confirmationSection,
    /^3\. Ask for an explicit confirmation for that action and target\./m,
  );
  assert.match(
    confirmationSection,
    /^4\. Execute only after the user confirms\./m,
  );

  for (const command of [
    "`page rollback <url-or-uuid> <version> --json`",
    "`page retention <url-or-uuid> --days <1-365> --json`",
    "`page retention <url-or-uuid> --forever --json`",
    "`page restore <url-or-uuid> --json`",
    "`page delete <url-or-uuid> --yes --json`",
  ]) {
    const commandPosition = source.indexOf(command);
    assert.ok(
      commandPosition > confirmation,
      `${command} must follow confirmation policy`,
    );
  }

  assert.match(
    source,
    /Add delete's required `--yes` only after the confirmation above/,
  );
  assert.match(source, /Never add `--force` based on inference/);
  assert.match(
    source,
    /If the target or requested value changes, obtain a new confirmation/,
  );
  assert.match(source, /Do not proceed while multiple matches remain/);
});

test("given paginated audit results, the workflow keeps the cursor opaque", async () => {
  const source = await readSkill("openpage-admin");
  assert.match(
    source,
    /Audit queries are read-only and do not need confirmation/,
  );
  assert.match(source, /Treat a cursor as opaque/);
  assert.match(source, /do not replay first-page filters/);
  assert.match(source, /audit-page document rather than an `ok` envelope/);
});
