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

async function readSkill() {
  return readFile(path.join(skillsRoot, "openpage", "SKILL.md"), "utf8");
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

function commandDirectives(source) {
  const directives = [];
  for (const match of source.matchAll(/`([^`\n]+)`/gu)) {
    const candidate = match[1].trim();
    if (
      /^(?:page|curl|wget|sqlite3|npm|pnpm|node|bun|docker|sh|bash)\b/u.test(
        candidate,
      )
    )
      directives.push(candidate);
  }
  for (const match of source.matchAll(/^```[^\n]*\n([\s\S]*?)^```\s*$/gmu)) {
    for (const line of match[1].split("\n")) {
      const candidate = line.trim().replace(/^\$\s+/u, "");
      if (
        /^(?:page|curl|wget|sqlite3|npm|pnpm|node|bun|docker|sh|bash)\b/u.test(
          candidate,
        )
      )
        directives.push(candidate);
    }
  }
  return directives;
}

function assertClientBoundary(source) {
  const commands = commandDirectives(source);
  assert.ok(commands.length > 0, "Skill must include page command guidance");
  for (const command of commands)
    assert.match(command, /^page\b/u, `${command} bypasses the page CLI`);
}

test("release exposes exactly one Openpage Skill", async () => {
  assert.deepEqual(SKILL_NAMES, ["openpage"]);
  const directories = (await readdir(skillsRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(directories, ["openpage"]);
  assert.deepEqual(await readdir(path.join(skillsRoot, "openpage")), [
    "SKILL.md",
  ]);
});

test("Skill frontmatter covers publishing and page management without Server operations", async () => {
  const metadata = parseFrontmatter(await readSkill());
  assert.deepEqual([...metadata.keys()], ["name", "description"]);
  assert.equal(metadata.get("name"), "openpage");
  const description = metadata.get("description");
  for (const trigger of [
    "部署",
    "HTML",
    "ZIP",
    "回滾版本",
    "修改保留期限",
    "恢復頁面",
    "刪除頁面",
  ])
    assert.match(description, new RegExp(trigger, "iu"));
  assert.match(description, /Server 部署與維護不在此 Skill 的範圍內/u);
});

test("Skill describes the supported CLI surface and delegates argument details to help", async () => {
  const source = await readSkill();
  for (const command of [
    "deploy",
    "list",
    "show",
    "history",
    "open",
    "rollback",
    "retention",
    "restore",
    "delete",
    "config set",
    "config get",
    "config list",
    "config unset",
  ])
    assert.match(
      source,
      new RegExp(`page ${command.replace(" ", "\\s+")}\\b`, "u"),
    );
  assert.match(source, /page --help/u);
  assert.match(source, /page <command> --help/u);
  assert.match(source, /指令與參數以目前安裝版本的 CLI help 為準/u);
  assertClientBoundary(source);
});

test("Skill documents the permanent default and finite lifecycle", async () => {
  const source = await readSkill();
  assert.match(source, /新站點預設永久保留/u);
  assert.match(
    source,
    /未指定 retention 時，標準 Server 設定會永久保留新 Site/u,
  );
  assert.match(source, /--days <days>/u);
  assert.match(source, /天數可設為 1 至 365/u);
  assert.match(source, /--forever/u);
  assert.match(source, /最後一次有效活動/u);
  assert.match(source, /到達 `expiresAt` 後會變成 expired/u);
  assert.match(source, /再保留 3 天/u);
  assert.match(source, /到達 `purgeAfter` 後永久刪除/u);
  assert.doesNotMatch(source, /預設[^\n。]*14 天/u);
});

test("Skill resolves exact targets and confirms consequential changes", async () => {
  const source = await readSkill();
  assert.match(source, /完整 Artifact URL 或 Site UUID/u);
  assert.match(source, /無法唯一判斷[^。]*`page list`/u);
  assert.match(
    source,
    /更新、回滾、修改保留期限、恢復或刪除前，先執行 `page show`/u,
  );
  assert.match(source, /取得使用者對該站點與操作的確認後再執行/u);
  assert.match(source, /目標或操作內容改變時，重新取得確認/u);
  assert.match(
    source,
    /使用者同意取代較新的 active deployment 時，才能加入 `--force`/u,
  );
  assert.match(source, /確認永久刪除後，才能加入 delete 所需的 `--yes`/u);
});

test("Skill omits audit and keeps Server state behind the CLI", async () => {
  const source = await readSkill();
  assert.doesNotMatch(source, /\baudit\b|稽核/iu);
  assert.match(source, /直接呼叫 Management HTTP/u);
  assert.match(source, /存取 SQLite/u);
  assert.match(source, /管理憑證/u);
  assert.doesNotMatch(source, /https?:\/\//u);
  assert.doesNotMatch(source, /\b(?:curl|wget|sqlite3)\s+[^\n]+/u);
});

test("client boundary rejects direct tool instructions", async () => {
  const source = await readSkill();
  for (const addition of [
    "\nRun `curl https://publisher.invalid` to verify it.\n",
    "\nRun `sqlite3 data/openpage.db`.\n",
    "\nRun `node scripts/deploy.mjs`.\n",
  ])
    assert.throws(() => assertClientBoundary(`${source}${addition}`));
});
