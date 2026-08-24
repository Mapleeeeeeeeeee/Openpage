import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  access,
  chmod,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { promisify } from "node:util";
import { OWNER_IDENTITY } from "./distribution-contract.mjs";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const installer = path.join(repositoryRoot, "install-page.sh");
const runtimePath = [path.dirname(process.execPath), "/usr/bin", "/bin"].join(
  path.delimiter,
);

async function invoke(args, options = {}) {
  try {
    const result = await execFileAsync("sh", [installer, ...args], {
      cwd: repositoryRoot,
      env: { ...process.env, PATH: runtimePath },
      timeout: 5_000,
      ...options,
    });
    return { status: 0, ...result };
  } catch (error) {
    return {
      status: error.code,
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? "",
    };
  }
}

test("generated installer is current and exposes the fixed public options", async () => {
  await execFileAsync(
    process.execPath,
    ["scripts/release/render-installer.mjs", "--check"],
    { cwd: repositoryRoot },
  );
  const result = await invoke(["--help"]);
  assert.equal(result.status, 0);
  for (const option of [
    "--version",
    "--prefix",
    "--api-url",
    "--skills",
    "--interactive",
    "--non-interactive",
    "--yes",
    "--uninstall",
    "--purge-config",
  ]) {
    assert.match(result.stdout, new RegExp(option.replaceAll("-", "\\-")));
  }
});

test("client runtime manifests and installer accept exactly Node.js 24.x or 26.x without pnpm", async () => {
  const [rootManifest, cliManifest, template] = await Promise.all([
    readFile(path.join(repositoryRoot, "package.json"), "utf8").then(
      JSON.parse,
    ),
    readFile(path.join(repositoryRoot, "apps/cli/package.json"), "utf8").then(
      JSON.parse,
    ),
    readFile(
      path.join(repositoryRoot, "scripts/release/install-page.template.sh"),
      "utf8",
    ),
  ]);
  const expectedEngine = ">=24 <25 || >=26 <27";

  assert.deepEqual(rootManifest.engines, { node: expectedEngine });
  assert.deepEqual(cliManifest.engines, { node: expectedEngine });
  assert.equal(cliManifest.packageManager, undefined);
  assert.match(template, /Node\.js 24\.x or 26\.x is required/u);
  assert.doesNotMatch(template, /Node\.js 24 is required/u);
  assert.doesNotMatch(template, /pnpm/u);
});

test("installer accepts both supported majors and rejects other majors before download", async (t) => {
  for (const [version, expectedStatus] of [
    ["24.14.0", 0],
    ["26.3.0", 0],
    ["25.0.0", 1],
    ["27.0.0", 1],
  ]) {
    await t.test(`handles Node.js ${version}`, async () => {
      const nodeDirectory = await createNodeVersionFixture(version);
      try {
        const result = await invoke(["--help"], {
          env: {
            ...process.env,
            PATH: `${nodeDirectory}${path.delimiter}${runtimePath}`,
          },
        });

        assert.equal(result.status, expectedStatus);
        if (expectedStatus === 0) {
          assert.match(result.stdout, /Usage: install-page\.sh/u);
          assert.equal(result.stderr, "");
        } else {
          assert.match(
            result.stderr,
            /Node\.js 24\.x or 26\.x is required \(found Node\.js /u,
          );
          assert.match(
            result.stderr,
            /Install Node\.js 24\.x or 26\.x and rerun/u,
          );
        }
      } finally {
        await rm(nodeDirectory, { recursive: true, force: true });
      }
    });
  }
});

test("generated installer embeds the distribution contract byte-for-byte", async () => {
  const [source, contract] = await Promise.all([
    readFile(installer, "utf8"),
    readFile(
      path.join(repositoryRoot, "scripts/release/distribution-contract.mjs"),
      "utf8",
    ),
  ]);
  assert.match(
    source,
    new RegExp(
      `${escapePattern(contract.trimEnd())}\n__OPENPAGE_DISTRIBUTION_CONTRACT_END__`,
      "u",
    ),
  );
});

test("installer state and archive checks consume serialized contract rules", async () => {
  const template = await readFile(
    path.join(repositoryRoot, "scripts/release/install-page.template.sh"),
    "utf8",
  );
  assert.match(
    template,
    /ARCHIVE_SCHEMA_VERSION = DISTRIBUTION_CONTRACT\.archiveSchemaVersion/u,
  );
  assert.match(template, /manifest\.schemaVersion !== ARCHIVE_SCHEMA_VERSION/u);
  for (const value of [
    "currentVersion",
    "state.currentVersion",
    "installedVersion",
    "version",
  ]) {
    assert.match(
      template,
      new RegExp(`STABLE_VERSION\\.test\\(${escapePattern(value)}\\)`, "u"),
    );
  }
  assert.doesNotMatch(
    template,
    /manifest\.schemaVersion !== 1|\/\^\(\?:0\|\[1-9\]\\d\*\)/u,
  );
});

test("public installer keeps GitHub origins fixed while the external harness remains explicit", async () => {
  const source = await readFile(installer, "utf8");
  const template = await readFile(
    path.join(repositoryRoot, "scripts/release/install-page.template.sh"),
    "utf8",
  );
  assert.match(source, /https:\/\/api\.github\.com/);
  assert.match(source, new RegExp(OWNER_IDENTITY.replaceAll(".", "\\.")));
  assert.match(source, /DOWNLOAD_ORIGIN = `https:\/\/\$\{OWNER_IDENTITY\}`/);
  assert.doesNotMatch(template, /github\.com\/Mapleeeeeeeeeee\/Openpage/);
  assert.doesNotMatch(source, /OPENPAGE_(?:API|DOWNLOAD|GITHUB)_ORIGIN/);
  const harness = await execFileAsync(
    process.execPath,
    ["scripts/release/github-origin-harness.mjs", "--help"],
    { cwd: repositoryRoot },
  );
  assert.match(harness.stdout, /--assets DIR --tag vX\.Y\.Z/);
  assert.match(harness.stdout, /--certificate FILE --key FILE --ca FILE/);
  const harnessSource = await readFile(
    path.join(repositoryRoot, "scripts/release/github-origin-harness.mjs"),
    "utf8",
  );
  assert.match(
    harnessSource,
    /githubRepositoryFromOwnerIdentity\(OWNER_IDENTITY\)/u,
  );
  assert.doesNotMatch(harnessSource, /Mapleeeeeeeeeee\/Openpage/u);
});

function escapePattern(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

async function createNodeVersionFixture(version) {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "openpage-node-version-"),
  );
  const node = path.join(directory, "node");
  await writeFile(
    node,
    `#!/bin/sh
set -eu
if [ "\${1:-}" = "-p" ]; then
  printf '%s\\n' '${version}'
  exit 0
fi
exec ${shellQuote(process.execPath)} "$@"
`,
    { mode: 0o755 },
  );
  await chmod(node, 0o755);
  return directory;
}

function shellQuote(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

for (const [name, args, expected] of [
  [
    "duplicate flags",
    ["--prefix", "/tmp/a", "--prefix", "/tmp/b"],
    "duplicate option",
  ],
  [
    "relative prefix",
    ["--prefix", "relative", "--non-interactive"],
    "absolute path",
  ],
  [
    "unstable version",
    [
      "--version",
      "1.0.0-beta",
      "--prefix",
      "/tmp/openpage",
      "--non-interactive",
    ],
    "invalid stable version",
  ],
  [
    "leading-zero version",
    ["--version", "01.0.0", "--prefix", "/tmp/openpage", "--non-interactive"],
    "invalid stable version",
  ],
  [
    "unknown skills target",
    ["--skills", "cursor", "--prefix", "/tmp/openpage", "--non-interactive"],
    "--skills must be",
  ],
  [
    "conflicting modes",
    ["--interactive", "--non-interactive"],
    "mutually exclusive",
  ],
  ["purge outside uninstall", ["--purge-config"], "requires --uninstall"],
  [
    "API URL during uninstall",
    ["--uninstall", "--api-url", "https://example.com"],
    "cannot be used",
  ],
  [
    "version during uninstall",
    ["--uninstall", "--version", "1.0.0"],
    "cannot be used",
  ],
]) {
  test(`rejects ${name} before network or filesystem mutation`, async () => {
    const result = await invoke(args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(expected));
  });
}

test("piped default mode does not read stdin or prompt", async () => {
  const result = await invoke(["--prefix", "relative"], {
    input: "answers that must not be read\n",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /absolute path/);
  assert.doesNotMatch(
    result.stderr,
    /requires a readable and writable \/dev\/tty/,
  );
});

test("forced interactive mode requires a controlling terminal", async () => {
  const result = await invoke(["--interactive"], { input: "" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /interactive mode requires/);
});

test("TTY mode shows the complete summary and cancellation leaves targets untouched", async () => {
  const prefix = path.join(
    os.tmpdir(),
    `openpage-interactive-cancel-${process.pid}-${Date.now()}`,
  );
  const installerArguments = [
    "/bin/sh",
    installer,
    "--interactive",
    "--version",
    "0.1.0",
    "--prefix",
    prefix,
    "--api-url",
    "https://publisher.example",
    "--skills",
    "all",
  ];
  const quote = (value) => `'${value.replaceAll("'", `'"'"'`)}'`;
  const scriptArguments =
    process.platform === "darwin"
      ? ["-q", "/dev/null", ...installerArguments]
      : [
          "-q",
          "-e",
          "-c",
          installerArguments.map(quote).join(" "),
          "/dev/null",
        ];
  let result;
  try {
    await execFileAsync(
      "/bin/sh",
      [
        "-c",
        `printf 'n\\n' | /usr/bin/script ${scriptArguments.map(quote).join(" ")}`,
      ],
      {
        env: { ...process.env, PATH: runtimePath },
        timeout: 5_000,
      },
    );
    assert.fail("interactive cancellation must return non-zero");
  } catch (error) {
    result = `${error.stdout ?? ""}${error.stderr ?? ""}`;
  }
  assert.match(result, /Openpage install summary/);
  assert.match(result, /API config: https:\/\/publisher\.example/);
  assert.match(result, /Skills: all/);
  assert.match(result, /cancelled/);
  await assert.rejects(access(path.join(prefix, "share", "openpage")), {
    code: "ENOENT",
  });
});
