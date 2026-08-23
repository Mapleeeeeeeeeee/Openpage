import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import {
  collectTreeEntries,
  createArchiveManifest,
  serializeArchiveManifest,
} from "./archive-manifest.mjs";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const installer = path.join(repositoryRoot, "install-page.sh");
const bootstrapSource = path.join(
  import.meta.dirname,
  "fixtures",
  "bootstrap-v0.0.0",
  "package",
);
const temporaryDirectories = [];

test.after(async () => {
  await Promise.all(
    temporaryDirectories.map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function octal(value, width) {
  return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

function tarHeader(entry) {
  const header = Buffer.alloc(512);
  header.write(entry.path, 0, 100, "utf8");
  header.write(octal(entry.type === "symlink" ? 0o777 : entry.mode, 8), 100, 8, "ascii");
  header.write(octal(0, 8), 108, 8, "ascii");
  header.write(octal(0, 8), 116, 8, "ascii");
  header.write(octal(entry.content?.length ?? 0, 12), 124, 12, "ascii");
  header.write(octal(0, 12), 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header[156] =
    entry.type === "directory"
      ? "5".charCodeAt(0)
      : entry.type === "symlink"
        ? "2".charCodeAt(0)
        : "0".charCodeAt(0);
  if (entry.type === "symlink") header.write(entry.target, 157, 100, "utf8");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  const checksum = [...header].reduce((total, byte) => total + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

async function writeArchive(rootParent, rootName, destination) {
  const root = path.join(rootParent, rootName);
  const entries = [{ path: rootName, type: "directory", mode: 0o755 }];
  for (const item of await collectTreeEntries(root)) {
    const archivePath = `${rootName}/${item.path}`;
    if (item.type === "directory")
      entries.push({ path: archivePath, type: "directory", mode: item.mode });
    else if (item.type === "symlink")
      entries.push({ path: archivePath, type: "symlink", target: item.target });
    else
      entries.push({
        path: archivePath,
        type: "file",
        mode: item.mode,
        content: await readFile(path.join(root, item.path)),
      });
  }
  const blocks = [];
  for (const entry of entries) {
    blocks.push(tarHeader(entry));
    if (entry.content) {
      blocks.push(entry.content);
      const remainder = entry.content.length % 512;
      if (remainder) blocks.push(Buffer.alloc(512 - remainder));
    }
  }
  blocks.push(Buffer.alloc(1024));
  await writeFile(
    destination,
    gzipSync(Buffer.concat(blocks), { level: 9, mtime: 0 }),
  );
}

async function writeReleaseChecksums(release) {
  const checksums = [
    [sha256(await readFile(path.join(release, "LICENSE"))), "LICENSE"],
    [sha256(await readFile(installer)), "install-page.sh"],
    [
      sha256(await readFile(path.join(release, "openpage-page-cli.tar.gz"))),
      "openpage-page-cli.tar.gz",
    ],
    [
      sha256(await readFile(path.join(release, "openpage-skills.tar.gz"))),
      "openpage-skills.tar.gz",
    ],
  ].sort((left, right) => left[1].localeCompare(right[1]));
  await writeFile(
    path.join(release, "checksums.txt"),
    `${checksums.map(([hash, name]) => `${hash}  ${name}`).join("\n")}\n`,
  );
}

async function buildReleaseAssets(root, version, options = {}) {
  const release = path.join(root, `v${version}`);
  const cliRoot = path.join(release, "cli-tree", "openpage-page-cli");
  const packageRoot = path.join(cliRoot, "package");
  await mkdir(packageRoot, { recursive: true });
  await cp(bootstrapSource, packageRoot, { recursive: true });
  await mkdir(path.join(packageRoot, "dist"), { recursive: true, mode: 0o755 });
  await cp(
    path.join(packageRoot, "main.mjs"),
    path.join(packageRoot, "dist", "main.js"),
  );
  await rm(path.join(packageRoot, "main.mjs"));
  await mkdir(path.join(packageRoot, "node_modules"), {
    recursive: true,
    mode: 0o755,
  });
  if (options.runtimeSymlink) {
    await symlink("../dist", path.join(packageRoot, "node_modules", "runtime-link"));
  }
  const mainFile = path.join(packageRoot, "dist", "main.js");
  const manifestFile = path.join(packageRoot, "package.json");
  let mainSource = (await readFile(mainFile, "utf8")).replaceAll(
    "0.0.0",
    version,
  );
  if (options.failHelp) {
    mainSource = mainSource.replace(
      "const args = process.argv.slice(2);",
      'const args = process.argv.slice(2);\nif (args.length === 1 && args[0] === "--help") { process.stderr.write("fixture help failure\\n"); process.exit(9); }',
    );
  }
  await writeFile(mainFile, mainSource, { mode: 0o755 });
  await writeFile(
    manifestFile,
    (await readFile(manifestFile, "utf8")).replaceAll("0.0.0", version),
    { mode: 0o644 },
  );
  await chmod(mainFile, 0o755);
  await chmod(manifestFile, 0o644);
  await chmod(path.join(packageRoot, "dist"), 0o755);
  await chmod(packageRoot, 0o755);
  await cp(path.join(repositoryRoot, "LICENSE"), path.join(cliRoot, "LICENSE"));
  const cliManifest = await createArchiveManifest({
    rootDirectory: cliRoot,
    product: "cli",
    version,
  });
  await writeFile(
    path.join(cliRoot, "manifest.json"),
    serializeArchiveManifest(cliManifest),
    { mode: 0o644 },
  );

  const skillsRoot = path.join(release, "skills-tree", "openpage-skills");
  for (const name of ["openpage-admin", "openpage-publish"]) {
    await mkdir(path.join(skillsRoot, name), { recursive: true, mode: 0o755 });
    await writeFile(
      path.join(skillsRoot, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Acceptance fixture\n---\n`,
      { mode: 0o644 },
    );
  }
  await cp(
    path.join(repositoryRoot, "LICENSE"),
    path.join(skillsRoot, "LICENSE"),
  );
  const skillsManifest = await createArchiveManifest({
    rootDirectory: skillsRoot,
    product: "skills",
    version,
  });
  await writeFile(
    path.join(skillsRoot, "manifest.json"),
    serializeArchiveManifest(skillsManifest),
    { mode: 0o644 },
  );

  const cliArchive = path.join(release, "openpage-page-cli.tar.gz");
  const skillsArchive = path.join(release, "openpage-skills.tar.gz");
  await cp(path.join(repositoryRoot, "LICENSE"), path.join(release, "LICENSE"));
  await writeArchive(path.dirname(cliRoot), "openpage-page-cli", cliArchive);
  await writeArchive(
    path.dirname(skillsRoot),
    "openpage-skills",
    skillsArchive,
  );
  await writeReleaseChecksums(release);
  return release;
}

async function createIsolatedPath(root, releases) {
  const bin = path.join(root, "commands");
  await mkdir(bin, { recursive: true });
  for (const [name, source] of [
    ["node", process.execPath],
    ["awk", "/usr/bin/awk"],
    ["mktemp", "/usr/bin/mktemp"],
    ["rm", "/bin/rm"],
    ["cat", "/bin/cat"],
    ["tar", "/usr/bin/tar"],
  ])
    await symlink(source, path.join(bin, name));
  const curl = `#!/bin/sh
set -eu
destination=
url=
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then destination=$2; shift 2; continue; fi
  url=$1
  shift
done
case "$url" in
  */releases/download/v0.0.0/*) release='${releases.bootstrap}' ;;
  */releases/download/v0.1.0/*) release='${releases.candidate}' ;;
  */releases/download/v0.2.0/*) release='${releases.next ?? releases.candidate}' ;;
  */releases/download/v0.9.0/*) release='${releases.previous ?? releases.bootstrap}' ;;
  */releases/download/v0.10.0/*) release='${releases.candidate}' ;;
  */releases/download/v0.11.0/*) release='${releases.next ?? releases.candidate}' ;;
  *) printf '%s\\n' "unexpected fixed-origin URL: $url" >&2; exit 22 ;;
esac
asset=\${url##*/}
if [ "\${OPENPAGE_OVERSIZE_ASSET:-}" = "$asset" ]; then
  node -e 'require("node:fs").writeFileSync(process.argv[1], Buffer.alloc(Number(process.argv[2])))' "$destination" "\${OPENPAGE_OVERSIZE_BYTES:?}"
  exit 0
fi
/bin/cp "$release/$asset" "$destination"
`;
  await writeFile(path.join(bin, "curl"), curl, { mode: 0o755 });
  return bin;
}

async function invoke(args, environment) {
  try {
    const result = await execFileAsync("/bin/sh", [installer, ...args], {
      env: environment,
      timeout: 20_000,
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

async function invokeFromStdin(args, environment) {
  const child = spawn("/bin/sh", ["-s", "--", ...args], {
    env: environment,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stdout = [];
  const stderr = [];
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  child.stdin.end(await readFile(installer));
  const [status, signal] = await once(child, "exit");
  return {
    status: status ?? signal,
    stdout: Buffer.concat(stdout).toString("utf8"),
    stderr: Buffer.concat(stderr).toString("utf8"),
  };
}

function spawnInvocation(args, environment) {
  const child = spawn("/bin/sh", [installer, ...args], {
    detached: true,
    env: {
      ...environment,
      OPENPAGE_PAUSE_READY_FD: "3",
      OPENPAGE_PAUSE_RESUME_FD: "4",
    },
    stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
  });
  const stdout = [];
  const stderr = [];
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  const result = once(child, "exit").then(([status, signal]) => ({
    status: status ?? signal,
    stdout: Buffer.concat(stdout).toString("utf8"),
    stderr: Buffer.concat(stderr).toString("utf8"),
  }));
  const ready = new Promise((resolve, reject) => {
    let bytes = "";
    const stream = child.stdio[3];
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      bytes += chunk;
      const newline = bytes.indexOf("\n");
      if (newline !== -1) resolve(bytes.slice(0, newline));
    });
    stream.once("error", reject);
    stream.once("end", () => reject(new Error("actor closed pause IPC before reaching its barrier")));
  });
  let resumed = false;
  const resume = () => {
    if (resumed) return;
    resumed = true;
    const stream = child.stdio[4];
    if (!stream.destroyed) stream.end("r");
  };
  const terminate = async () => {
    resume();
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    await withTimeout(result, 2_000, "actor process group did not exit after SIGKILL").finally(() => {
      for (const stream of child.stdio) stream?.destroy?.();
    });
  };
  return { child, result, ready, resume, terminate };
}

function withTimeout(promise, milliseconds, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), milliseconds);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function assertSafeAbaRefusal(stderr, { lockPath, controlPath }) {
  const allowed = new Set([
    "Openpage installer: owned directory retirement source changed concurrently; refusing rename\n",
    `Openpage installer: installer lock retirement ownership mismatch: ${lockPath}\n`,
    `Openpage installer: installer control retirement transactions are not empty: ${controlPath}\n`,
  ]);
  assert.equal(typeof stderr, "string", "unexpected ABA refusal diagnostic type");
  assert.equal(allowed.has(stderr), true, "unexpected ABA refusal diagnostic");
}

async function invokeInteractive(args, answers, environment) {
  const quote = (value) => `'${value.replaceAll("'", `'"'"'`)}'`;
  const installerCommand = ["/bin/sh", installer, ...args];
  const scriptArguments =
    process.platform === "darwin"
      ? ["-q", "/dev/null", ...installerCommand]
      : ["-q", "-e", "-c", installerCommand.map(quote).join(" "), "/dev/null"];
  try {
    const result = await execFileAsync(
      "/bin/sh",
      [
        "-c",
        `{ printf %s ${quote(answers)}; /bin/sleep 1; } | /usr/bin/script ${scriptArguments.map(quote).join(" ")}`,
      ],
      { env: environment, timeout: 20_000 },
    );
    return { status: 0, ...result };
  } catch (error) {
    return {
      status: error.code,
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? "",
    };
  }
}

async function waitForFile(file) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      await readFile(file);
      return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${file}`);
}

async function createFaultInjector(root) {
  const injector = path.join(root, "installer-fault-injector.cjs");
  await writeFile(
    injector,
    `const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
if (process.env.OPENPAGE_TEST_PLATFORM) Object.defineProperty(process, "platform", { value: process.env.OPENPAGE_TEST_PLATFORM });
if (process.argv[1]?.endsWith("/runtime.mjs")) {
  if (process.env.OPENPAGE_RUNTIME_EXIT_CODE) {
    process.exit(Number(process.env.OPENPAGE_RUNTIME_EXIT_CODE));
  }
  const originalRename = fs.renameSync;
  const originalLstat = fs.lstatSync;
  const originalOpen = fs.openSync;
  const originalClose = fs.closeSync;
  const originalFsync = fs.fsyncSync;
  const originalRm = fs.rmSync;
  const originalUnlink = fs.unlinkSync;
  const originalWriteFile = fs.writeFileSync;
  const descriptors = new Map();
  let writeFaultTriggered = false;
  let pausedRetirement = null;
  let pauseResumed = false;
  const pauseAt = (stage, kind) => {
    if (process.env.OPENPAGE_PAUSE_STAGE !== stage || (process.env.OPENPAGE_PAUSE_KIND && process.env.OPENPAGE_PAUSE_KIND !== kind)) return;
    const readyFd = Number(process.env.OPENPAGE_PAUSE_READY_FD);
    const resumeFd = Number(process.env.OPENPAGE_PAUSE_RESUME_FD);
    if (!Number.isInteger(readyFd) || !Number.isInteger(resumeFd)) throw new Error("pause IPC descriptors are missing");
    fs.writeSync(readyFd, stage + "\\n");
    const resume = Buffer.alloc(1);
    if (fs.readSync(resumeFd, resume, 0, 1, null) !== 1) throw new Error("pause IPC closed before resume");
    pauseResumed = true;
  };
  const writeFault = (stage, target) => {
    if (writeFaultTriggered || process.env.OPENPAGE_WRITE_FAULT_STAGE !== stage || !String(target).includes(process.env.OPENPAGE_WRITE_FAULT_MATCH || "__OPENPAGE_NO_WRITE_FAULT__")) return;
    writeFaultTriggered = true;
    if (process.env.OPENPAGE_WRITE_FAULT_KIND === "kill") process.kill(process.pid, "SIGKILL");
    throw Object.assign(new Error("injected atomic write failure at " + stage), { code: "EIO" });
  };
  const trace = (entry) => {
    if (process.env.OPENPAGE_FS_TRACE) fs.appendFileSync(process.env.OPENPAGE_FS_TRACE, entry + "\\n");
  };
  fs.openSync = function (target) {
    const descriptor = originalOpen.apply(this, arguments);
    descriptors.set(descriptor, String(target));
    writeFault("open", target);
    return descriptor;
  };
  fs.lstatSync = function (target) {
    const stat = originalLstat.apply(this, arguments);
    if (stat === undefined) return stat;
    if (stat.isSymbolicLink() && process.env.OPENPAGE_SYMLINK_MODE_OVERRIDE) {
      const permissions = Number(process.env.OPENPAGE_SYMLINK_MODE_OVERRIDE);
      return new Proxy(stat, { get(subject, property) {
        if (property === "mode") return (subject.mode & ~0o777) | permissions;
        const value = Reflect.get(subject, property);
        return typeof value === "function" ? value.bind(subject) : value;
      } });
    }
    const mode = process.env.OPENPAGE_ABA_IDENTITY_MODE;
    if (!pauseResumed || !pausedRetirement || String(target) !== pausedRetirement.source || !["force-match", "force-mismatch"].includes(mode)) return stat;
    const device = Number(pausedRetirement.identity.device);
    const inode = mode === "force-match" ? Number(pausedRetirement.identity.inode) : Number(pausedRetirement.identity.inode) + 1;
    return new Proxy(stat, { get(subject, property) {
      if (property === "dev") return device;
      if (property === "ino") return inode;
      const value = Reflect.get(subject, property);
      return typeof value === "function" ? value.bind(subject) : value;
    } });
  };
  fs.writeFileSync = function (target) {
    const result = originalWriteFile.apply(this, arguments);
    writeFault("write", typeof target === "number" ? descriptors.get(target) : target);
    return result;
  };
  fs.closeSync = function (descriptor) {
    descriptors.delete(descriptor);
    return originalClose.apply(this, arguments);
  };
  fs.fsyncSync = function (descriptor) {
    trace("fsync:" + descriptors.get(descriptor));
    const result = originalFsync.apply(this, arguments);
    writeFault("fsync", descriptors.get(descriptor));
    return result;
  };
  fs.rmSync = function (target) {
    if ((process.env.OPENPAGE_THROW_RM_SUFFIX && String(target).endsWith(process.env.OPENPAGE_THROW_RM_SUFFIX)) ||
        (process.env.OPENPAGE_THROW_RM_INCLUDES && String(target).includes(process.env.OPENPAGE_THROW_RM_INCLUDES))) {
      throw Object.assign(new Error("injected cleanup failure"), { code: "EIO" });
    }
    if (process.env.OPENPAGE_PARTIAL_RM_INCLUDES && String(target).includes(process.env.OPENPAGE_PARTIAL_RM_INCLUDES)) {
      const entries = fs.readdirSync(target);
      if (entries.length > 0) originalRm(require("node:path").join(String(target), entries[0]), { recursive: true, force: true });
      process.kill(process.pid, "SIGKILL");
    }
    if (process.env.OPENPAGE_THROW_RETIRE_REMOVE && String(target).includes("/.retired-")) throw Object.assign(new Error("injected retirement removal failure"), { code: "EIO" });
    const ownedKind = String(target).includes("/.lock-retired-") ? "lock" : String(target).includes("/.openpage-installer-retired-") ? "control" : null;
    if (ownedKind === process.env.OPENPAGE_OWNED_RETIRE_KIND && process.env.OPENPAGE_OWNED_RETIRE_STEP === "delete-failure") throw Object.assign(new Error("injected owned retirement removal failure"), { code: "EIO" });
    if (ownedKind === process.env.OPENPAGE_OWNED_RETIRE_KIND && process.env.OPENPAGE_OWNED_RETIRE_STEP === "delete-partial") {
      const entries = fs.readdirSync(target);
      if (entries.length > 0) originalRm(require("node:path").join(String(target), entries[0]), { recursive: true, force: true });
      process.kill(process.pid, "SIGKILL");
    }
    const result = originalRm.apply(this, arguments);
    if (process.env.OPENPAGE_KILL_RETIRE_STEP === "tombstone-removed" && String(target).includes("/.retired-")) process.kill(process.pid, "SIGKILL");
    if (ownedKind === process.env.OPENPAGE_OWNED_RETIRE_KIND && process.env.OPENPAGE_OWNED_RETIRE_STEP === "delete-removed") process.kill(process.pid, "SIGKILL");
    return result;
  };
  fs.unlinkSync = function (target) {
    const result = originalUnlink.apply(this, arguments);
    if (process.env.OPENPAGE_KILL_RETIRE_STEP === "active-unlinked" && String(target).endsWith("/active-transaction.json")) process.kill(process.pid, "SIGKILL");
    if (process.env.OPENPAGE_KILL_RETIRE_STEP === "retirement-unlinked" && String(target).endsWith("/retired-transaction.json")) process.kill(process.pid, "SIGKILL");
    return result;
  };
  fs.renameSync = function (source, destination) {
    const destinationText = String(destination);
    let killAfterRename = false;
    let throwAfterRename = false;
    let ownedRecordKind = null;
    if (process.env.OPENPAGE_KILL_RENAME_INCLUDES && destinationText.includes(process.env.OPENPAGE_KILL_RENAME_INCLUDES)) killAfterRename = true;
    if (destinationText.endsWith("/retired-transaction.json") && process.env.OPENPAGE_KILL_RETIRE_STEP) {
      const retirement = JSON.parse(fs.readFileSync(source, "utf8"));
      if ((retirement.state === "prepared" && process.env.OPENPAGE_KILL_RETIRE_STEP === "record-prepared") ||
          (retirement.state === "renamed" && process.env.OPENPAGE_KILL_RETIRE_STEP === "record-renamed")) killAfterRename = true;
    }
    if (/\.(?:lock|openpage-installer)-retirement-[0-9a-f]{16}\.json$/.test(destinationText)) {
      const retirement = JSON.parse(fs.readFileSync(source, "utf8"));
      ownedRecordKind = retirement.kind;
      if (process.env.OPENPAGE_PAUSE_STAGE === "owned-record-written") pausedRetirement = retirement;
    }
    if (destinationText.includes("/.retired-") && process.env.OPENPAGE_KILL_RETIRE_STEP === "tombstone-renamed") killAfterRename = true;
    const ownedRenameKind = destinationText.includes("/.lock-retired-") ? "lock" : destinationText.includes("/.openpage-installer-retired-") ? "control" : null;
    if (ownedRenameKind === process.env.OPENPAGE_OWNED_RETIRE_KIND && process.env.OPENPAGE_OWNED_RETIRE_STEP === "renamed") killAfterRename = true;
    if ((process.env.OPENPAGE_KILL_PHASE || process.env.OPENPAGE_THROW_JOURNAL_PHASE) && destinationText.endsWith("/journal.json")) {
      const journal = JSON.parse(fs.readFileSync(source, "utf8"));
      killAfterRename = journal.phase === process.env.OPENPAGE_KILL_PHASE && journal.operation === process.env.OPENPAGE_KILL_OPERATION;
      throwAfterRename = journal.phase === process.env.OPENPAGE_THROW_JOURNAL_PHASE && journal.operation === process.env.OPENPAGE_THROW_JOURNAL_OPERATION;
    }
    if (process.env.OPENPAGE_KILL_PHASE === "prepared" && destinationText.endsWith("/active-transaction.json")) {
      const active = JSON.parse(fs.readFileSync(source, "utf8"));
      const journalPath = require("node:path").join(require("node:path").dirname(destinationText), "transactions", active.transactionId, "journal.json");
      const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
      killAfterRename = journal.operation === process.env.OPENPAGE_KILL_OPERATION;
    }
    if (process.env.OPENPAGE_THROW_RENAME_SUFFIX && destinationText.endsWith(process.env.OPENPAGE_THROW_RENAME_SUFFIX)) {
      throw Object.assign(new Error("injected rename failure"), { code: "EIO" });
    }
    const result = originalRename.apply(this, arguments);
    trace("rename:" + String(source) + ">" + String(destination));
    writeFault("rename", destination);
    if (ownedRecordKind) pauseAt("owned-record-written", ownedRecordKind);
    if (destinationText.endsWith("/active-transaction.json")) pauseAt("active-written", "transaction");
    if (throwAfterRename) {
      const replacement = process.env.OPENPAGE_FOREIGN_REPLACE_PATH;
      if (replacement) {
        originalRm(replacement, { recursive: true, force: true });
        fs.writeFileSync(replacement, process.env.OPENPAGE_FOREIGN_REPLACE_BYTES || "foreign replacement\\n");
      }
      throw Object.assign(new Error("injected post-journal failure"), { code: "EIO" });
    }
    if (killAfterRename) process.kill(process.pid, "SIGKILL");
    return result;
  };
  syncBuiltinESMExports();
}
`,
  );
  return injector;
}

async function invokeKilledAtPhase(
  args,
  environment,
  injector,
  operation,
  phase,
) {
  const child = spawn("/bin/sh", [installer, ...args], {
    detached: true,
    env: {
      ...environment,
      NODE_OPTIONS: `--require=${injector}`,
      OPENPAGE_KILL_OPERATION: operation,
      OPENPAGE_KILL_PHASE: phase,
    },
    stdio: "ignore",
  });
  const [code, signal] = await once(child, "exit");
  assert.equal(code, null);
  assert.equal(signal, "SIGKILL");
}

test("shell wrapper preserves runtime status and always removes its temporary payload", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openpage-installer-wrapper-"));
  temporaryDirectories.push(root);
  const temporaryRoot = path.join(root, "tmp");
  await mkdir(temporaryRoot);
  const help = await invoke(["--help"], { ...process.env, TMPDIR: temporaryRoot });
  assert.equal(help.status, 0, help.stderr);
  assert.deepEqual(await readdir(temporaryRoot), []);

  const injector = await createFaultInjector(root);
  const failure = await invoke(["--help"], {
    ...process.env,
    TMPDIR: temporaryRoot,
    NODE_OPTIONS: `--require=${injector}`,
    OPENPAGE_RUNTIME_EXIT_CODE: "9",
  });
  assert.equal(failure.status, 9);
  assert.deepEqual(await readdir(temporaryRoot), []);

  const assets = path.join(root, "assets");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, { bootstrap: candidate, candidate });
  const installResult = await invoke(["--version", "0.1.0", "--prefix", path.join(root, "prefix"), "--non-interactive"], {
    HOME: path.join(root, "home"),
    PATH: commandPath,
    TMPDIR: temporaryRoot,
  });
  assert.equal(installResult.status, 0, installResult.stderr);
  assert.deepEqual(await readdir(temporaryRoot), []);
});

test("three upgrades retain the exact immediately previous version", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openpage-installer-retain-"));
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const previous = await buildReleaseAssets(assets, "0.9.0");
  const candidate = await buildReleaseAssets(assets, "0.10.0");
  const next = await buildReleaseAssets(assets, "0.11.0");
  const commandPath = await createIsolatedPath(root, { bootstrap: previous, previous, candidate, next });
  const prefix = path.join(root, "prefix");
  const environment = { HOME: path.join(root, "home"), PATH: commandPath };
  await mkdir(environment.HOME, { recursive: true });
  for (const version of ["0.9.0", "0.10.0", "0.11.0"]) {
    const result = await invoke(["--version", version, "--prefix", prefix, "--non-interactive"], environment);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.deepEqual((await readdir(path.join(prefix, "share", "openpage", "versions"))).sort(), ["0.10.0", "0.11.0"]);
});

test("atomic lock-owner and install-state writes recover from failure at every write stage", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openpage-installer-write-matrix-"));
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const bootstrap = await buildReleaseAssets(assets, "0.0.0");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, { bootstrap, candidate });
  const injector = await createFaultInjector(root);
  for (const kind of ["throw", "kill"]) {
    for (const stage of ["open", "write", "fsync", "rename"]) {
      for (const targetKind of ["lock-owner", "install-state"]) {
        const scenario = path.join(root, `${kind}-${stage}-${targetKind}`);
        const prefix = path.join(scenario, "prefix");
        const environment = { HOME: path.join(scenario, "home"), PATH: commandPath };
        await mkdir(environment.HOME, { recursive: true });
        if (targetKind === "install-state") {
          const initial = await invoke(["--version", "0.0.0", "--prefix", prefix, "--non-interactive"], environment);
          assert.equal(initial.status, 0, initial.stderr);
        }
        const faulted = await invoke(["--version", "0.1.0", "--prefix", prefix, "--non-interactive"], {
          ...environment,
          NODE_OPTIONS: `--require=${injector}`,
          OPENPAGE_WRITE_FAULT_KIND: kind,
          OPENPAGE_WRITE_FAULT_STAGE: stage,
          OPENPAGE_WRITE_FAULT_MATCH: targetKind === "lock-owner" ? ".lock-new-" : "install-state.json",
        });
        assert.notEqual(faulted.status, 0, `${kind}/${stage}/${targetKind} unexpectedly succeeded`);
        const recovered = await invoke(["--version", "0.1.0", "--prefix", prefix, "--non-interactive"], environment);
        assert.equal(recovered.status, 0, `${kind}/${stage}/${targetKind}: ${recovered.stderr}`);
        const control = path.join(prefix, "share", ".openpage-installer");
        const payload = path.join(prefix, "share", "openpage");
        const leftovers = [
          ...(await readdir(control, { recursive: true })),
          ...(await readdir(payload, { recursive: true })),
        ].filter((entry) => /(?:\.tmp-|\.lock-new-|\.new-\d)/u.test(entry));
        assert.deepEqual(leftovers, [], `${kind}/${stage}/${targetKind} left transaction temporary paths`);
      }
    }
  }
});

test("installer rejects an oversized response before parsing or installing it", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "openpage-installer-download-limit-"),
  );
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, {
    bootstrap: candidate,
    candidate,
  });
  const prefix = path.join(root, "prefix");
  const result = await invoke(
    ["--version", "0.1.0", "--prefix", prefix, "--non-interactive"],
    {
      HOME: path.join(root, "home"),
      PATH: commandPath,
      OPENPAGE_OVERSIZE_ASSET: "checksums.txt",
      OPENPAGE_OVERSIZE_BYTES: String(64 * 1024 + 1),
    },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /download exceeded the 65536-byte limit/u);
  await assert.rejects(readFile(path.join(prefix, "bin", "page")), {
    code: "ENOENT",
  });
});

test("API URL preflight never writes through a Linux XDG config path when installation later fails", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openpage-installer-xdg-preflight-"));
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, { bootstrap: candidate, candidate });
  const injector = await createFaultInjector(root);
  const prefix = path.join(root, "prefix");
  const externalXdg = path.join(root, "external-xdg");
  const externalConfig = path.join(externalXdg, "openpage-nodejs", "config.json");
  const originalBytes = Buffer.from('{"apiUrl":"https://preserve.example"}\n');
  await mkdir(path.dirname(externalConfig), { recursive: true });
  await writeFile(externalConfig, originalBytes);
  await mkdir(path.join(prefix, "share", "openpage"), { recursive: true });
  await writeFile(path.join(prefix, "share", "openpage", "foreign.txt"), "foreign\n");

  const result = await invoke(
    ["--version", "0.1.0", "--prefix", prefix, "--api-url", "https://new.example", "--non-interactive"],
    {
      HOME: path.join(root, "home"),
      XDG_CONFIG_HOME: externalXdg,
      PAGE_API_URL: "https://environment.example",
      PATH: commandPath,
      NODE_OPTIONS: `--require=${injector}`,
      OPENPAGE_TEST_PLATFORM: "linux",
    },
  );
  assert.notEqual(result.status, 0);
  assert.deepEqual(await readFile(externalConfig), originalBytes);
});

test("API URL preflight never writes through a macOS home config path when installation later fails", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openpage-installer-macos-preflight-"));
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, { bootstrap: candidate, candidate });
  const injector = await createFaultInjector(root);
  const prefix = path.join(root, "prefix");
  const externalHome = path.join(root, "external-home");
  const externalConfig = path.join(externalHome, "Library", "Preferences", "openpage-nodejs", "config.json");
  const originalBytes = Buffer.from('{"apiUrl":"https://preserve.example"}\n');
  await mkdir(path.dirname(externalConfig), { recursive: true });
  await writeFile(externalConfig, originalBytes);
  await mkdir(path.join(prefix, "share", "openpage"), { recursive: true });
  await writeFile(path.join(prefix, "share", "openpage", "foreign.txt"), "foreign\n");
  const result = await invoke(
    ["--version", "0.1.0", "--prefix", prefix, "--api-url", "https://new.example", "--non-interactive"],
    {
      HOME: externalHome,
      PAGE_API_URL: "https://environment.example",
      PATH: commandPath,
      NODE_OPTIONS: `--require=${injector}`,
      OPENPAGE_TEST_PLATFORM: "darwin",
    },
  );
  assert.notEqual(result.status, 0);
  assert.deepEqual(await readFile(externalConfig), originalBytes);
});

test("invalid API URLs report a safe actionable diagnostic without changing client state", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openpage-installer-invalid-api-url-"));
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, { bootstrap: candidate, candidate });
  const secret = "do-not-print-this-token";
  const cases = [
    "file:///tmp/server",
    `https://publisher.example/\n\"}\nOpenpage installer: forged\nTOKEN=${secret}`,
  ];

  for (const [index, apiUrl] of cases.entries()) {
    const home = path.join(root, `home-${index}`);
    const prefix = path.join(root, `prefix-${index}`);
    const codexHome = path.join(root, `codex-${index}`);
    const result = await invoke(
      [
        "--version",
        "0.1.0",
        "--prefix",
        prefix,
        "--api-url",
        apiUrl,
        "--skills",
        "all",
        "--non-interactive",
      ],
      { HOME: home, CODEX_HOME: codexHome, PATH: commandPath },
    );

    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assert.equal(
      result.stderr,
      "Openpage installer: config set preflight failed: INVALID_API_URL: API URL must be an HTTP or HTTPS origin without credentials, path, query, or fragment.\n",
    );
    assert.doesNotMatch(result.stderr, new RegExp(secret, "u"));
    assert.doesNotMatch(result.stderr, /forged|runtime\.mjs|config-validation|TOKEN=/u);
    await assert.rejects(readFile(path.join(prefix, "bin", "page")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(prefix, "share", "openpage", "install-state.json")), { code: "ENOENT" });
    for (const skillRoot of [path.join(codexHome, "skills"), path.join(home, ".claude", "skills")]) {
      for (const skill of ["openpage-admin", "openpage-publish"]) {
        await assert.rejects(readFile(path.join(skillRoot, skill, "SKILL.md")), { code: "ENOENT" });
      }
    }
    for (const config of [
      path.join(home, ".config", "openpage-nodejs", "config.json"),
      path.join(home, "Library", "Preferences", "openpage-nodejs", "config.json"),
    ]) {
      await assert.rejects(readFile(config), { code: "ENOENT" });
    }
  }
});

test("a config commit error reports safe CLI context and rolls back CLI and Skills", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openpage-installer-config-commit-"));
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const bootstrap = await buildReleaseAssets(assets, "0.0.0");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, { bootstrap, candidate });
  const home = path.join(root, "home");
  const codexHome = path.join(root, "codex-home");
  const prefix = path.join(root, "prefix");
  const environment = { HOME: home, CODEX_HOME: codexHome, PATH: commandPath };

  const initial = await invoke(
    [
      "--version",
      "0.0.0",
      "--prefix",
      prefix,
      "--api-url",
      "https://old.example",
      "--non-interactive",
    ],
    environment,
  );
  assert.equal(initial.status, 0, initial.stderr);

  const failed = await invoke(
    [
      "--version",
      "0.1.0",
      "--prefix",
      prefix,
      "--api-url",
      "https://new.example",
      "--skills",
      "all",
      "--non-interactive",
    ],
    { ...environment, OPENPAGE_FIXTURE_CONFIG_SET_FAIL_AFTER_PREFLIGHT: "1" },
  );

  assert.notEqual(failed.status, 0);
  assert.equal(failed.stdout, "");
  assert.equal(
    failed.stderr,
    "Openpage installer: config set failed: CONFIG_IO_ERROR: The CLI config could not be read or updated. Request ID: req_fixture-123\n",
  );
  assert.doesNotMatch(failed.stderr, /fixture-secret|config\.json|runtime\.mjs/u);
  const launcher = path.join(prefix, "bin", "page");
  assert.equal(
    (await execFileAsync(launcher, ["--version"], { env: environment })).stdout.trim(),
    "0.0.0",
  );
  const config = JSON.parse(
    (await execFileAsync(launcher, ["config", "get", "api-url", "--json"], { env: environment })).stdout,
  );
  assert.equal(config.data.value, "https://old.example");
  assert.equal(
    JSON.parse(await readFile(path.join(prefix, "share", "openpage", "install-state.json"), "utf8"))
      .currentVersion,
    "0.0.0",
  );
  for (const skillRoot of [path.join(codexHome, "skills"), path.join(home, ".claude", "skills")]) {
    for (const skill of ["openpage-admin", "openpage-publish"]) {
      await assert.rejects(readFile(path.join(skillRoot, skill, "SKILL.md")), { code: "ENOENT" });
    }
  }
});

test("client journey installs, survives a corrupt upgrade, upgrades with Skills, and uninstalls without deleting config", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "openpage-installer-acceptance-"),
  );
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const bootstrap = await buildReleaseAssets(assets, "0.0.0");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, { bootstrap, candidate });
  const home = path.join(root, "home");
  const prefix = path.join(root, "client prefix");
  const codexHome = path.join(root, "codex-home");
  await mkdir(home, { recursive: true });
  const environment = { HOME: home, CODEX_HOME: codexHome, PATH: commandPath };

  const firstInstall = await invoke(
    ["--version", "0.0.0", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.equal(firstInstall.status, 0, firstInstall.stderr);
  const launcher = path.join(prefix, "bin", "page");
  assert.equal(
    (
      await execFileAsync(launcher, ["--version"], { env: environment })
    ).stdout.trim(),
    "0.0.0",
  );
  assert.equal(
    await readlink(launcher),
    "../share/openpage/current/package/dist/main.js",
  );
  assert.deepEqual(
    await readFile(path.join(prefix, "share", "openpage", "current", "LICENSE")),
    await readFile(path.join(repositoryRoot, "LICENSE")),
  );

  const blockFile = path.join(root, "installed-version-blocked");
  const crashingInstaller = spawn(
    "/bin/sh",
    [installer, "--version", "0.1.0", "--prefix", prefix, "--non-interactive"],
    {
      env: {
        ...environment,
        OPENPAGE_FIXTURE_BLOCK_INSTALLED_VERSION: blockFile,
      },
      detached: true,
      stdio: "ignore",
    },
  );
  await waitForFile(blockFile);
  const activeTransaction = JSON.parse(
    await readFile(
      path.join(
        prefix,
        "share",
        ".openpage-installer",
        "active-transaction.json",
      ),
      "utf8",
    ),
  );
  const crashJournal = JSON.parse(
    await readFile(
      path.join(
        prefix,
        "share",
        ".openpage-installer",
        "transactions",
        activeTransaction.transactionId,
        "journal.json",
      ),
      "utf8",
    ),
  );
  assert.equal(crashJournal.phase, "side-effects-written");
  process.kill(-crashingInstaller.pid, "SIGKILL");
  await once(crashingInstaller, "exit");

  const candidateArchive = path.join(candidate, "openpage-page-cli.tar.gz");
  const originalCandidate = await readFile(candidateArchive);
  await writeFile(
    candidateArchive,
    Buffer.concat([originalCandidate, Buffer.from("corrupt")]),
  );
  const failedUpgrade = await invoke(
    ["--version", "0.1.0", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.notEqual(failedUpgrade.status, 0);
  assert.match(failedUpgrade.stderr, /SHA-256 mismatch/);
  assert.equal(
    (
      await execFileAsync(launcher, ["--version"], { env: environment })
    ).stdout.trim(),
    "0.0.0",
  );
  await writeFile(candidateArchive, originalCandidate);

  const upgrade = await invoke(
    [
      "--version",
      "v0.1.0",
      "--prefix",
      prefix,
      "--api-url",
      "https://publisher.example/",
      "--skills",
      "all",
      "--non-interactive",
    ],
    environment,
  );
  assert.equal(upgrade.status, 0, upgrade.stderr);
  assert.equal(
    (
      await execFileAsync(launcher, ["--version"], { env: environment })
    ).stdout.trim(),
    "0.1.0",
  );
  const config = JSON.parse(
    (
      await execFileAsync(launcher, ["config", "get", "api-url", "--json"], {
        env: environment,
      })
    ).stdout,
  );
  assert.deepEqual(config.data, {
    key: "api-url",
    value: "https://publisher.example",
    source: "user",
  });
  for (const skillRoot of [
    path.join(codexHome, "skills"),
    path.join(home, ".claude", "skills"),
  ]) {
    for (const skill of ["openpage-admin", "openpage-publish"]) {
      assert.match(
        await readFile(path.join(skillRoot, skill, "SKILL.md"), "utf8"),
        new RegExp(`name: ${skill}`),
      );
    }
  }

  const uninstall = await invoke(
    ["--uninstall", "--prefix", prefix, "--skills", "all", "--non-interactive"],
    environment,
  );
  assert.equal(uninstall.status, 0, uninstall.stderr);
  await assert.rejects(readlink(launcher), { code: "ENOENT" });
  for (const skillRoot of [
    path.join(codexHome, "skills"),
    path.join(home, ".claude", "skills"),
  ]) {
    for (const skill of ["openpage-admin", "openpage-publish"])
      await assert.rejects(readFile(path.join(skillRoot, skill, "SKILL.md")), {
        code: "ENOENT",
      });
  }
  const configPath =
    process.platform === "darwin"
      ? path.join(
          home,
          "Library",
          "Preferences",
          "openpage-nodejs",
          "config.json",
        )
      : path.join(home, ".config", "openpage-nodejs", "config.json");
  assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), {
    apiUrl: "https://publisher.example",
  });
});

test("a foreign Skill collision aborts without changing the existing directory", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "openpage-installer-foreign-skill-"),
  );
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, {
    bootstrap: candidate,
    candidate,
  });
  const home = path.join(root, "home");
  const codexHome = path.join(root, "codex-home");
  const foreign = path.join(codexHome, "skills", "openpage-admin");
  await mkdir(foreign, { recursive: true });
  await writeFile(path.join(foreign, "user.txt"), "keep me\n");
  const result = await invoke(
    [
      "--version",
      "0.1.0",
      "--prefix",
      path.join(root, "prefix"),
      "--skills",
      "codex",
      "--non-interactive",
    ],
    { HOME: home, CODEX_HOME: codexHome, PATH: commandPath },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /foreign Skill target/);
  assert.equal(
    await readFile(path.join(foreign, "user.txt"), "utf8"),
    "keep me\n",
  );
  await assert.rejects(readlink(path.join(root, "prefix", "bin", "page")), {
    code: "ENOENT",
  });
});

test("purge-config removes the stored API URL only when explicitly requested", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "openpage-installer-purge-config-"),
  );
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, {
    bootstrap: candidate,
    candidate,
  });
  const home = path.join(root, "home");
  const prefix = path.join(root, "prefix");
  const environment = {
    HOME: home,
    CODEX_HOME: path.join(root, "codex-home"),
    PATH: commandPath,
  };
  const installed = await invoke(
    [
      "--version",
      "0.1.0",
      "--prefix",
      prefix,
      "--api-url",
      "https://purge.example",
      "--non-interactive",
    ],
    environment,
  );
  assert.equal(installed.status, 0, installed.stderr);

  const removed = await invoke(
    ["--uninstall", "--purge-config", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.equal(removed.status, 0, removed.stderr);
  const configPath =
    process.platform === "darwin"
      ? path.join(
          home,
          "Library",
          "Preferences",
          "openpage-nodejs",
          "config.json",
        )
      : path.join(home, ".config", "openpage-nodejs", "config.json");
  await assert.rejects(readFile(configPath), { code: "ENOENT" });
});

test("confirmed TTY answers install the chosen prefix, API URL, and both Skills", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "openpage-installer-interactive-"),
  );
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, {
    bootstrap: candidate,
    candidate,
  });
  const home = path.join(root, "home");
  const prefix = path.join(root, "interactive prefix");
  const codexHome = path.join(root, "codex-home");
  const environment = { HOME: home, CODEX_HOME: codexHome, PATH: commandPath };
  const result = await invokeInteractive(
    [
      "--interactive",
      "--version",
      "0.1.0",
      "--prefix",
      prefix,
      "--api-url",
      "https://interactive.example/",
      "--skills",
      "all",
    ],
    "y\n",
    environment,
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Openpage install summary/);
  const launcher = path.join(prefix, "bin", "page");
  assert.equal(
    (
      await execFileAsync(launcher, ["--version"], { env: environment })
    ).stdout.trim(),
    "0.1.0",
  );
  const config = JSON.parse(
    (
      await execFileAsync(launcher, ["config", "get", "api-url", "--json"], {
        env: environment,
      })
    ).stdout,
  );
  assert.equal(config.data.value, "https://interactive.example");
  for (const skillRoot of [
    path.join(codexHome, "skills"),
    path.join(home, ".claude", "skills"),
  ]) {
    for (const skill of ["openpage-admin", "openpage-publish"]) {
      assert.match(
        await readFile(path.join(skillRoot, skill, "SKILL.md"), "utf8"),
        new RegExp(`name: ${skill}`),
      );
    }
  }
});

test("piped defaults install only the CLI without changing config or Skills", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "openpage-installer-piped-defaults-"),
  );
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, {
    bootstrap: candidate,
    candidate,
  });
  const home = path.join(root, "home");
  const prefix = path.join(root, "prefix");
  const codexHome = path.join(root, "codex-home");
  const environment = { HOME: home, CODEX_HOME: codexHome, PATH: commandPath };
  const result = await invoke(
    ["--version", "0.1.0", "--prefix", prefix],
    environment,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    (
      await execFileAsync(path.join(prefix, "bin", "page"), ["--version"], {
        env: environment,
      })
    ).stdout.trim(),
    "0.1.0",
  );
  const configPath =
    process.platform === "darwin"
      ? path.join(
          home,
          "Library",
          "Preferences",
          "openpage-nodejs",
          "config.json",
        )
      : path.join(home, ".config", "openpage-nodejs", "config.json");
  await assert.rejects(readFile(configPath), { code: "ENOENT" });
  await assert.rejects(
    readFile(path.join(codexHome, "skills", "openpage-admin", "SKILL.md")),
    {
      code: "ENOENT",
    },
  );
  await assert.rejects(
    readFile(
      path.join(home, ".claude", "skills", "openpage-admin", "SKILL.md"),
    ),
    {
      code: "ENOENT",
    },
  );
});

test("foreign launcher and foreign Skill uninstall targets remain byte-for-byte unchanged", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "openpage-installer-foreign-targets-"),
  );
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, {
    bootstrap: candidate,
    candidate,
  });
  const home = path.join(root, "home");
  const codexHome = path.join(root, "codex-home");
  const environment = { HOME: home, CODEX_HOME: codexHome, PATH: commandPath };
  const occupiedPrefix = path.join(root, "occupied");
  const foreignLauncher = path.join(occupiedPrefix, "bin", "page");
  await mkdir(path.dirname(foreignLauncher), { recursive: true });
  await writeFile(foreignLauncher, "user binary\n");
  const collision = await invoke(
    ["--version", "0.1.0", "--prefix", occupiedPrefix, "--non-interactive"],
    environment,
  );
  assert.notEqual(collision.status, 0);
  assert.equal(await readFile(foreignLauncher, "utf8"), "user binary\n");

  const prefix = path.join(root, "installed");
  const installed = await invoke(
    ["--version", "0.1.0", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.equal(installed.status, 0, installed.stderr);
  const foreignSkill = path.join(codexHome, "skills", "openpage-admin");
  await mkdir(foreignSkill, { recursive: true });
  await writeFile(path.join(foreignSkill, "user.txt"), "user skill\n");
  const refusedUninstall = await invoke(
    [
      "--uninstall",
      "--prefix",
      prefix,
      "--skills",
      "codex",
      "--non-interactive",
    ],
    environment,
  );
  assert.notEqual(refusedUninstall.status, 0);
  assert.equal(
    await readFile(path.join(foreignSkill, "user.txt"), "utf8"),
    "user skill\n",
  );
  assert.equal(
    (
      await execFileAsync(path.join(prefix, "bin", "page"), ["--version"], {
        env: environment,
      })
    ).stdout.trim(),
    "0.1.0",
  );
});

test("download, archive, and staged smoke failures each preserve the installed version", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "openpage-installer-failure-matrix-"),
  );
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const bootstrap = await buildReleaseAssets(assets, "0.0.0");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const brokenSmoke = await buildReleaseAssets(
    path.join(root, "broken-smoke-assets"),
    "0.1.0",
    { failHelp: true },
  );
  const commandPath = await createIsolatedPath(root, { bootstrap, candidate });
  const home = path.join(root, "home");
  const prefix = path.join(root, "prefix");
  const environment = {
    HOME: home,
    CODEX_HOME: path.join(root, "codex-home"),
    PATH: commandPath,
  };
  const installed = await invoke(
    ["--version", "0.0.0", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.equal(installed.status, 0, installed.stderr);
  const launcher = path.join(prefix, "bin", "page");
  const candidateArchive = path.join(candidate, "openpage-page-cli.tar.gz");
  const validCandidate = await readFile(candidateArchive);

  await rm(candidateArchive);
  const downloadFailure = await invoke(
    ["--version", "0.1.0", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.notEqual(downloadFailure.status, 0);
  assert.equal(
    (
      await execFileAsync(launcher, ["--version"], { env: environment })
    ).stdout.trim(),
    "0.0.0",
  );

  await writeFile(candidateArchive, "not a gzip archive");
  await writeReleaseChecksums(candidate);
  const archiveFailure = await invoke(
    ["--version", "0.1.0", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.notEqual(archiveFailure.status, 0);
  assert.match(archiveFailure.stderr, /Invalid Openpage archive/);
  assert.equal(
    (
      await execFileAsync(launcher, ["--version"], { env: environment })
    ).stdout.trim(),
    "0.0.0",
  );

  await cp(
    path.join(brokenSmoke, "openpage-page-cli.tar.gz"),
    candidateArchive,
  );
  await writeReleaseChecksums(candidate);
  const smokeFailure = await invoke(
    ["--version", "0.1.0", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.notEqual(smokeFailure.status, 0);
  assert.match(smokeFailure.stderr, /fixture help failure/);
  assert.equal(
    (
      await execFileAsync(launcher, ["--version"], { env: environment })
    ).stdout.trim(),
    "0.0.0",
  );
  await writeFile(candidateArchive, validCandidate);
});

test("manifest and filesystem rename failures reject the candidate and preserve the installed version", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "openpage-installer-manifest-rename-"),
  );
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const bootstrap = await buildReleaseAssets(assets, "0.0.0");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, { bootstrap, candidate });
  const home = path.join(root, "home");
  const prefix = path.join(root, "prefix");
  const environment = {
    HOME: home,
    CODEX_HOME: path.join(root, "codex-home"),
    PATH: commandPath,
  };
  const first = await invoke(
    ["--version", "0.0.0", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.equal(first.status, 0, first.stderr);
  const launcher = path.join(prefix, "bin", "page");
  const archive = path.join(candidate, "openpage-page-cli.tar.gz");
  const validArchive = await readFile(archive);
  const manifestPath = path.join(
    candidate,
    "cli-tree",
    "openpage-page-cli",
    "manifest.json",
  );
  const validManifest = await readFile(manifestPath, "utf8");
  const invalidManifest = JSON.parse(validManifest);
  invalidManifest.version = "9.9.9";
  await writeFile(
    manifestPath,
    `${JSON.stringify(invalidManifest, null, 2)}\n`,
  );
  await writeArchive(
    path.join(candidate, "cli-tree"),
    "openpage-page-cli",
    archive,
  );
  await writeReleaseChecksums(candidate);
  const manifestFailure = await invoke(
    ["--version", "0.1.0", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.notEqual(manifestFailure.status, 0);
  assert.match(
    manifestFailure.stderr,
    /archive version 9\.9\.9 does not match/,
  );
  assert.equal(
    (
      await execFileAsync(launcher, ["--version"], { env: environment })
    ).stdout.trim(),
    "0.0.0",
  );
  await writeFile(manifestPath, validManifest);
  await writeFile(archive, validArchive);
  await writeReleaseChecksums(candidate);

  const injector = await createFaultInjector(root);
  const renameFailure = await invoke(
    ["--version", "0.1.0", "--prefix", prefix, "--non-interactive"],
    {
      ...environment,
      NODE_OPTIONS: `--require=${injector}`,
      OPENPAGE_THROW_RENAME_SUFFIX: "/current",
    },
  );
  assert.notEqual(renameFailure.status, 0);
  assert.match(renameFailure.stderr, /injected rename failure/);
  assert.equal(
    (
      await execFileAsync(launcher, ["--version"], { env: environment })
    ).stdout.trim(),
    "0.0.0",
  );
});

test("every persisted install and uninstall phase recovers by rollback or committed roll-forward", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "openpage-installer-crash-matrix-"),
  );
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const bootstrap = await buildReleaseAssets(assets, "0.0.0");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, { bootstrap, candidate });
  const injector = await createFaultInjector(root);
  const candidateArchive = path.join(candidate, "openpage-page-cli.tar.gz");
  const candidateBytes = await readFile(candidateArchive);
  const phases = [
    "prepared",
    "payload-installed",
    "links-switched",
    "state-written",
    "side-effects-written",
    "committed",
  ];

  async function recoverThenFailDownload(prefix, environment) {
    await rm(candidateArchive);
    const result = await invoke(
      ["--version", "0.1.0", "--prefix", prefix, "--non-interactive"],
      environment,
    );
    assert.notEqual(result.status, 0);
    await writeFile(candidateArchive, candidateBytes);
  }

  for (const phase of phases) {
    const scenario = path.join(root, `first-${phase}`);
    const prefix = path.join(scenario, "prefix");
    const environment = {
      HOME: path.join(scenario, "home"),
      CODEX_HOME: path.join(scenario, "codex"),
      PATH: commandPath,
    };
    await mkdir(environment.HOME, { recursive: true });
    await invokeKilledAtPhase(
      ["--version", "0.1.0", "--prefix", prefix, "--non-interactive"],
      environment,
      injector,
      "install",
      phase,
    );
    await recoverThenFailDownload(prefix, environment);
    const launcher = path.join(prefix, "bin", "page");
    if (phase === "committed") {
      assert.equal(
        (
          await execFileAsync(launcher, ["--version"], { env: environment })
        ).stdout.trim(),
        "0.1.0",
      );
    } else {
      await assert.rejects(readlink(launcher), { code: "ENOENT" });
    }
  }

  for (const phase of phases) {
    const scenario = path.join(root, `upgrade-${phase}`);
    const prefix = path.join(scenario, "prefix");
    const environment = {
      HOME: path.join(scenario, "home"),
      CODEX_HOME: path.join(scenario, "codex"),
      PATH: commandPath,
    };
    await mkdir(environment.HOME, { recursive: true });
    const initial = await invoke(
      ["--version", "0.0.0", "--prefix", prefix, "--non-interactive"],
      environment,
    );
    assert.equal(initial.status, 0, initial.stderr);
    await invokeKilledAtPhase(
      ["--version", "0.1.0", "--prefix", prefix, "--non-interactive"],
      environment,
      injector,
      "install",
      phase,
    );
    await recoverThenFailDownload(prefix, environment);
    const version = (
      await execFileAsync(path.join(prefix, "bin", "page"), ["--version"], {
        env: environment,
      })
    ).stdout.trim();
    assert.equal(version, phase === "committed" ? "0.1.0" : "0.0.0");
  }

  for (const phase of ["prepared", "side-effects-written", "committed"]) {
    const scenario = path.join(root, `uninstall-${phase}`);
    const prefix = path.join(scenario, "prefix");
    const environment = {
      HOME: path.join(scenario, "home"),
      CODEX_HOME: path.join(scenario, "codex"),
      PATH: commandPath,
    };
    await mkdir(environment.HOME, { recursive: true });
    const initial = await invoke(
      ["--version", "0.1.0", "--prefix", prefix, "--non-interactive"],
      environment,
    );
    assert.equal(initial.status, 0, initial.stderr);
    await invokeKilledAtPhase(
      ["--uninstall", "--prefix", prefix, "--non-interactive"],
      environment,
      injector,
      "uninstall",
      phase,
    );
    await recoverThenFailDownload(prefix, environment);
    const launcher = path.join(prefix, "bin", "page");
    if (phase === "committed") {
      await assert.rejects(readlink(launcher), { code: "ENOENT" });
    } else {
      assert.equal(
        (
          await execFileAsync(launcher, ["--version"], { env: environment })
        ).stdout.trim(),
        "0.1.0",
      );
    }
  }
});

test("rollback refuses concurrent replacements of state, current, or launcher and preserves its journal", async () => {
  for (const targetName of ["install-state.json", "current", "launcher"]) {
    const root = await mkdtemp(path.join(os.tmpdir(), `openpage-installer-foreign-rollback-${targetName}-`));
    temporaryDirectories.push(root);
    const assets = path.join(root, "assets");
    const bootstrap = await buildReleaseAssets(assets, "0.0.0");
    const candidate = await buildReleaseAssets(assets, "0.1.0");
    const commandPath = await createIsolatedPath(root, { bootstrap, candidate });
    const injector = await createFaultInjector(root);
    const prefix = path.join(root, "prefix");
    const environment = { HOME: path.join(root, "home"), PATH: commandPath };
    await mkdir(environment.HOME, { recursive: true });
    const initial = await invoke(["--version", "0.0.0", "--prefix", prefix, "--non-interactive"], environment);
    assert.equal(initial.status, 0, initial.stderr);
    const payload = path.join(prefix, "share", "openpage");
    const target = targetName === "launcher" ? path.join(prefix, "bin", "page") : path.join(payload, targetName);
    const foreignBytes = `foreign-${targetName}\n`;
    const failed = await invoke(["--version", "0.1.0", "--prefix", prefix, "--non-interactive"], {
      ...environment,
      NODE_OPTIONS: `--require=${injector}`,
      OPENPAGE_THROW_JOURNAL_OPERATION: "install",
      OPENPAGE_THROW_JOURNAL_PHASE: "state-written",
      OPENPAGE_FOREIGN_REPLACE_PATH: target,
      OPENPAGE_FOREIGN_REPLACE_BYTES: foreignBytes,
    });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /changed concurrently; refusing rollback/u);
    assert.equal(await readFile(target, "utf8"), foreignBytes);
    const activePath = path.join(prefix, "share", ".openpage-installer", "active-transaction.json");
    const activeBefore = await readFile(activePath, "utf8");
    const recovery = await invoke(["--version", "0.1.0", "--prefix", prefix, "--non-interactive"], environment);
    assert.notEqual(recovery.status, 0);
    assert.match(recovery.stderr, /changed concurrently; refusing rollback/u);
    assert.equal(await readFile(target, "utf8"), foreignBytes);
    assert.equal(await readFile(activePath, "utf8"), activeBefore);
  }
});

test("extra files in an installed CLI version block upgrade and uninstall without data loss", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "openpage-installer-cli-extra-file-"),
  );
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const bootstrap = await buildReleaseAssets(assets, "0.0.0");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, { bootstrap, candidate });
  const prefix = path.join(root, "prefix");
  const environment = {
    HOME: path.join(root, "home"),
    CODEX_HOME: path.join(root, "codex"),
    PATH: commandPath,
  };
  await mkdir(environment.HOME, { recursive: true });
  const installed = await invoke(
    ["--version", "0.0.0", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.equal(installed.status, 0, installed.stderr);
  const extraFile = path.join(
    prefix,
    "share",
    "openpage",
    "versions",
    "0.0.0",
    "user-notes.txt",
  );
  await writeFile(extraFile, "keep this CLI note\n");

  const upgrade = await invoke(
    ["--version", "0.1.0", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.notEqual(upgrade.status, 0);
  assert.match(upgrade.stderr, /missing or extra paths/);
  assert.equal(await readFile(extraFile, "utf8"), "keep this CLI note\n");
  assert.equal(
    (
      await execFileAsync(path.join(prefix, "bin", "page"), ["--version"], {
        env: environment,
      })
    ).stdout.trim(),
    "0.0.0",
  );

  const uninstall = await invoke(
    ["--uninstall", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.notEqual(uninstall.status, 0);
  assert.match(uninstall.stderr, /missing or extra paths/);
  assert.equal(await readFile(extraFile, "utf8"), "keep this CLI note\n");
  assert.equal(
    (
      await execFileAsync(path.join(prefix, "bin", "page"), ["--version"], {
        env: environment,
      })
    ).stdout.trim(),
    "0.0.0",
  );

  await rm(extraFile);
  const installedMain = path.join(
    prefix,
    "share",
    "openpage",
    "versions",
    "0.0.0",
    "package",
    "dist",
    "main.js",
  );
  const modifiedMain = `${await readFile(installedMain, "utf8")}\n// user modification\n`;
  await writeFile(installedMain, modifiedMain, { mode: 0o755 });
  const modifiedUpgrade = await invoke(
    ["--version", "0.1.0", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.notEqual(modifiedUpgrade.status, 0);
  assert.match(modifiedUpgrade.stderr, /file differs from manifest/);
  assert.equal(await readFile(installedMain, "utf8"), modifiedMain);
  const modifiedUninstall = await invoke(
    ["--uninstall", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.notEqual(modifiedUninstall.status, 0);
  assert.equal(await readFile(installedMain, "utf8"), modifiedMain);
});

test("extra files in Codex or Claude Skills block updates and uninstall without data loss", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "openpage-installer-skill-extra-file-"),
  );
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const next = await buildReleaseAssets(assets, "0.2.0");
  const commandPath = await createIsolatedPath(root, {
    bootstrap: candidate,
    candidate,
    next,
  });
  const prefix = path.join(root, "prefix");
  const home = path.join(root, "home");
  const codexHome = path.join(root, "codex");
  const environment = { HOME: home, CODEX_HOME: codexHome, PATH: commandPath };
  await mkdir(home, { recursive: true });
  const installed = await invoke(
    [
      "--version",
      "0.1.0",
      "--prefix",
      prefix,
      "--skills",
      "all",
      "--non-interactive",
    ],
    environment,
  );
  assert.equal(installed.status, 0, installed.stderr);
  const codexExtra = path.join(
    codexHome,
    "skills",
    "openpage-admin",
    "user.txt",
  );
  const claudeExtra = path.join(
    home,
    ".claude",
    "skills",
    "openpage-publish",
    "user.txt",
  );
  await writeFile(codexExtra, "keep Codex file\n");
  await writeFile(claudeExtra, "keep Claude file\n");

  for (const target of ["codex", "claude"]) {
    const update = await invoke(
      [
        "--version",
        "0.2.0",
        "--prefix",
        prefix,
        "--skills",
        target,
        "--non-interactive",
      ],
      environment,
    );
    assert.notEqual(update.status, 0);
    assert.match(update.stderr, /contains unowned or missing files/);
    assert.equal(await readFile(codexExtra, "utf8"), "keep Codex file\n");
    assert.equal(await readFile(claudeExtra, "utf8"), "keep Claude file\n");
    assert.equal(
      (
        await execFileAsync(path.join(prefix, "bin", "page"), ["--version"], {
          env: environment,
        })
      ).stdout.trim(),
      "0.1.0",
    );
  }

  const uninstall = await invoke(
    ["--uninstall", "--prefix", prefix, "--skills", "all", "--non-interactive"],
    environment,
  );
  assert.notEqual(uninstall.status, 0);
  assert.match(uninstall.stderr, /contains unowned or missing files/);
  assert.equal(await readFile(codexExtra, "utf8"), "keep Codex file\n");
  assert.equal(await readFile(claudeExtra, "utf8"), "keep Claude file\n");
  assert.equal(
    (
      await execFileAsync(path.join(prefix, "bin", "page"), ["--version"], {
        env: environment,
      })
    ).stdout.trim(),
    "0.1.0",
  );

  await rm(codexExtra);
  await rm(claudeExtra);
  const codexSkillFile = path.join(
    codexHome,
    "skills",
    "openpage-admin",
    "SKILL.md",
  );
  const claudeSkillFile = path.join(
    home,
    ".claude",
    "skills",
    "openpage-publish",
    "SKILL.md",
  );
  const modifiedCodexSkill = `${await readFile(codexSkillFile, "utf8")}\nuser edit\n`;
  const modifiedClaudeSkill = `${await readFile(claudeSkillFile, "utf8")}\nuser edit\n`;
  await writeFile(codexSkillFile, modifiedCodexSkill);
  await writeFile(claudeSkillFile, modifiedClaudeSkill);
  for (const target of ["codex", "claude"]) {
    const update = await invoke(
      [
        "--version",
        "0.2.0",
        "--prefix",
        prefix,
        "--skills",
        target,
        "--non-interactive",
      ],
      environment,
    );
    assert.notEqual(update.status, 0);
    assert.match(update.stderr, /Skill target identity changed/);
  }
  assert.equal(await readFile(codexSkillFile, "utf8"), modifiedCodexSkill);
  assert.equal(await readFile(claudeSkillFile, "utf8"), modifiedClaudeSkill);
  const modifiedUninstall = await invoke(
    ["--uninstall", "--prefix", prefix, "--skills", "all", "--non-interactive"],
    environment,
  );
  assert.notEqual(modifiedUninstall.status, 0);
  assert.equal(await readFile(codexSkillFile, "utf8"), modifiedCodexSkill);
  assert.equal(await readFile(claudeSkillFile, "utf8"), modifiedClaudeSkill);
});

test("committed install and uninstall cleanup failures recover only by roll-forward", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "openpage-installer-committed-cleanup-"),
  );
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const bootstrap = await buildReleaseAssets(assets, "0.0.0");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const next = await buildReleaseAssets(assets, "0.2.0");
  const commandPath = await createIsolatedPath(root, {
    bootstrap,
    candidate,
    next,
  });
  const injector = await createFaultInjector(root);
  const environment = {
    HOME: path.join(root, "home"),
    CODEX_HOME: path.join(root, "codex"),
    PATH: commandPath,
  };
  await mkdir(environment.HOME, { recursive: true });
  const prefix = path.join(root, "prefix");
  for (const version of ["0.0.0", "0.1.0"]) {
    const result = await invoke(
      ["--version", version, "--prefix", prefix, "--non-interactive"],
      environment,
    );
    assert.equal(result.status, 0, result.stderr);
  }

  const pruneFailure = await invoke(
    ["--version", "0.2.0", "--prefix", prefix, "--non-interactive"],
    {
      ...environment,
      NODE_OPTIONS: `--require=${injector}`,
      OPENPAGE_THROW_RM_INCLUDES: "/.openpage-trash-",
    },
  );
  assert.notEqual(pruneFailure.status, 0);
  assert.match(pruneFailure.stderr, /injected cleanup failure/);
  const launcher = path.join(prefix, "bin", "page");
  assert.equal(
    (
      await execFileAsync(launcher, ["--version"], { env: environment })
    ).stdout.trim(),
    "0.2.0",
  );
  const active = path.join(
    prefix,
    "share",
    ".openpage-installer",
    "active-transaction.json",
  );
  const activeDocument = JSON.parse(await readFile(active, "utf8"));
  const journal = JSON.parse(
    await readFile(
      path.join(
        prefix,
        "share",
        ".openpage-installer",
        "transactions",
        activeDocument.transactionId,
        "journal.json",
      ),
      "utf8",
    ),
  );
  assert.equal(journal.phase, "committed");
  await rm(path.join(next, "openpage-page-cli.tar.gz"));
  const recovered = await invoke(
    ["--version", "0.2.0", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.notEqual(recovered.status, 0);
  await assert.rejects(readFile(active), { code: "ENOENT" });
  assert.equal(
    (
      await execFileAsync(launcher, ["--version"], { env: environment })
    ).stdout.trim(),
    "0.2.0",
  );

  const uninstallFailure = await invoke(
    ["--uninstall", "--prefix", prefix, "--non-interactive"],
    {
      ...environment,
      NODE_OPTIONS: `--require=${injector}`,
      OPENPAGE_THROW_RM_INCLUDES: "/.openpage-trash-",
    },
  );
  assert.notEqual(uninstallFailure.status, 0);
  assert.match(uninstallFailure.stderr, /injected cleanup failure/);
  await assert.rejects(readlink(launcher), { code: "ENOENT" });
  const uninstallActive = JSON.parse(await readFile(active, "utf8"));
  const uninstallJournal = JSON.parse(
    await readFile(
      path.join(
        prefix,
        "share",
        ".openpage-installer",
        "transactions",
        uninstallActive.transactionId,
        "journal.json",
      ),
      "utf8",
    ),
  );
  assert.equal(uninstallJournal.phase, "committed");
  const uninstallRecovery = await invoke(
    ["--uninstall", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.notEqual(uninstallRecovery.status, 0);
  assert.match(uninstallRecovery.stderr, /not installed/);
  await assert.rejects(readFile(active), { code: "ENOENT" });
  await assert.rejects(readlink(launcher), { code: "ENOENT" });
});

test("partial recursive disposal resumes from journal in rollback and committed recovery", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openpage-installer-partial-disposal-"));
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const bootstrap = await buildReleaseAssets(assets, "0.0.0");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const next = await buildReleaseAssets(assets, "0.2.0");
  const commandPath = await createIsolatedPath(root, { bootstrap, candidate, next });
  const injector = await createFaultInjector(root);

  for (const scenario of ["rollback", "committed"]) {
    const scenarioRoot = path.join(root, scenario);
    const prefix = path.join(scenarioRoot, "prefix");
    const environment = { HOME: path.join(scenarioRoot, "home"), PATH: commandPath };
    await mkdir(environment.HOME, { recursive: true });
    const initial = await invoke(["--version", "0.0.0", "--prefix", prefix, "--non-interactive"], environment);
    assert.equal(initial.status, 0, initial.stderr);
    if (scenario === "committed") {
      const second = await invoke(["--version", "0.1.0", "--prefix", prefix, "--non-interactive"], environment);
      assert.equal(second.status, 0, second.stderr);
    }
    const targetVersion = scenario === "rollback" ? "0.1.0" : "0.2.0";
    const killed = await invoke(
      ["--version", targetVersion, "--prefix", prefix, "--non-interactive"],
      {
        ...environment,
        NODE_OPTIONS: `--require=${injector}`,
        OPENPAGE_PARTIAL_RM_INCLUDES: "/.openpage-trash-",
        ...(scenario === "rollback" ? { OPENPAGE_THROW_RENAME_SUFFIX: "/current" } : {}),
      },
    );
    assert.notEqual(killed.status, 0);
    const control = path.join(prefix, "share", ".openpage-installer");
    const active = JSON.parse(await readFile(path.join(control, "active-transaction.json"), "utf8"));
    const journalFile = path.join(control, "transactions", active.transactionId, "journal.json");
    const journal = JSON.parse(await readFile(journalFile, "utf8"));
    const partial = journal.disposals.find((entry) => entry.state === "renamed");
    assert.ok(partial, `${scenario} did not persist a renamed disposal`);
    await readFile(journalFile);

    const archive = path.join(scenario === "rollback" ? candidate : next, "openpage-page-cli.tar.gz");
    const archiveBytes = await readFile(archive);
    await rm(archive);
    const recovered = await invoke(["--version", targetVersion, "--prefix", prefix, "--non-interactive"], environment);
    assert.notEqual(recovered.status, 0);
    await writeFile(archive, archiveBytes);
    await assert.rejects(readFile(path.join(control, "active-transaction.json")), { code: "ENOENT" });
    await assert.rejects(readdir(partial.trash), { code: "ENOENT" });
    const installed = (await execFileAsync(path.join(prefix, "bin", "page"), ["--version"], { env: environment })).stdout.trim();
    assert.equal(installed, scenario === "rollback" ? "0.0.0" : "0.2.0");
  }
});

test("created-version recovery keeps the stable version identity across the disposal rename journal window", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openpage-installer-created-version-window-"));
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const bootstrap = await buildReleaseAssets(assets, "0.0.0");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, { bootstrap, candidate });
  const injector = await createFaultInjector(root);
  const prefix = path.join(root, "prefix");
  const environment = { HOME: path.join(root, "home"), PATH: commandPath };
  await mkdir(environment.HOME, { recursive: true });
  const initial = await invoke(["--version", "0.0.0", "--prefix", prefix, "--non-interactive"], environment);
  assert.equal(initial.status, 0, initial.stderr);
  const killed = await invoke(["--version", "0.1.0", "--prefix", prefix, "--non-interactive"], {
    ...environment,
    NODE_OPTIONS: `--require=${injector}`,
    OPENPAGE_THROW_RENAME_SUFFIX: "/current",
    OPENPAGE_KILL_RENAME_INCLUDES: "/.openpage-trash-",
  });
  assert.notEqual(killed.status, 0);
  const control = path.join(prefix, "share", ".openpage-installer");
  const active = JSON.parse(await readFile(path.join(control, "active-transaction.json"), "utf8"));
  const journal = JSON.parse(await readFile(path.join(control, "transactions", active.transactionId, "journal.json"), "utf8"));
  const disposal = journal.disposals.find((entry) => entry.label === "created version");
  assert.equal(disposal.state, "prepared");
  await readdir(disposal.trash);
  const archive = path.join(candidate, "openpage-page-cli.tar.gz");
  const archiveBytes = await readFile(archive);
  await rm(archive);
  const recovered = await invoke(["--version", "0.1.0", "--prefix", prefix, "--non-interactive"], environment);
  assert.notEqual(recovered.status, 0);
  await writeFile(archive, archiveBytes);
  assert.equal((await execFileAsync(path.join(prefix, "bin", "page"), ["--version"], { env: environment })).stdout.trim(), "0.0.0");
  await assert.rejects(readdir(disposal.trash), { code: "ENOENT" });
});

test("every durable transaction retirement step and removal failure recovers on the next invocation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openpage-installer-retirement-matrix-"));
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, { bootstrap: candidate, candidate });
  const injector = await createFaultInjector(root);
  const scenarios = ["record-prepared", "active-unlinked", "tombstone-renamed", "record-renamed", "tombstone-partial", "tombstone-removed", "retirement-unlinked", "remove-failure"];
  const archive = path.join(candidate, "openpage-page-cli.tar.gz");
  for (const scenario of scenarios) {
    const scenarioRoot = path.join(root, scenario);
    const prefix = path.join(scenarioRoot, "prefix");
    const environment = { HOME: path.join(scenarioRoot, "home"), PATH: commandPath };
    await mkdir(environment.HOME, { recursive: true });
    const interrupted = await invoke(["--version", "0.1.0", "--prefix", prefix, "--non-interactive"], {
      ...environment,
      NODE_OPTIONS: `--require=${injector}`,
      ...(scenario === "tombstone-partial" ? { OPENPAGE_PARTIAL_RM_INCLUDES: "/.retired-" } : {}),
      ...(scenario === "remove-failure" ? { OPENPAGE_THROW_RETIRE_REMOVE: "1" } : { OPENPAGE_KILL_RETIRE_STEP: scenario }),
    });
    assert.notEqual(interrupted.status, 0, `${scenario} did not interrupt retirement`);
    const archiveBytes = await readFile(archive);
    await rm(archive);
    const recovered = await invoke(["--version", "0.1.0", "--prefix", prefix, "--non-interactive"], environment);
    assert.notEqual(recovered.status, 0);
    await writeFile(archive, archiveBytes);
    const control = path.join(prefix, "share", ".openpage-installer");
    await assert.rejects(readFile(path.join(control, "active-transaction.json")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(control, "retired-transaction.json")), { code: "ENOENT" });
    assert.deepEqual(await readdir(path.join(control, "transactions")), []);
    assert.equal((await execFileAsync(path.join(prefix, "bin", "page"), ["--version"], { env: environment })).stdout.trim(), "0.1.0");
  }
});

test("normal locks, stale locks, and empty control roots recover from owned retirement rename and delete failures", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openpage-installer-owned-retirement-"));
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, { bootstrap: candidate, candidate });
  const injector = await createFaultInjector(root);
  const steps = ["renamed", "delete-partial", "delete-failure", "delete-removed"];
  for (const kind of ["normal-lock", "stale-lock", "control"]) {
    for (const step of steps) {
      const scenario = path.join(root, `${kind}-${step}`);
      const prefix = path.join(scenario, "prefix");
      const environment = { HOME: path.join(scenario, "home"), PATH: commandPath };
      await mkdir(environment.HOME, { recursive: true });
      if (kind !== "normal-lock") {
        const installed = await invoke(["--version", "0.1.0", "--prefix", prefix, "--non-interactive"], environment);
        assert.equal(installed.status, 0, installed.stderr);
      }
      const control = path.join(prefix, "share", ".openpage-installer");
      if (kind === "stale-lock") {
        const owner = JSON.parse(await readFile(path.join(control, "owner.json"), "utf8"));
        const lock = path.join(control, "lock");
        await mkdir(lock, { mode: 0o700 });
        await writeFile(path.join(lock, "owner.json"), `${JSON.stringify({ schemaVersion: 1, owner: owner.owner, canonicalPrefix: prefix, pid: 2147483647, transactionId: null })}\n`);
      }
      const operationArgs = kind === "control"
        ? ["--uninstall", "--prefix", prefix, "--non-interactive"]
        : ["--version", "0.1.0", "--prefix", prefix, "--non-interactive"];
      const interrupted = await invoke(operationArgs, {
        ...environment,
        NODE_OPTIONS: `--require=${injector}`,
        OPENPAGE_OWNED_RETIRE_KIND: kind === "control" ? "control" : "lock",
        OPENPAGE_OWNED_RETIRE_STEP: step,
      });
      assert.notEqual(interrupted.status, 0, `${kind}/${step} did not interrupt retirement`);
      const recovered = await invoke(["--version", "0.1.0", "--prefix", prefix, "--non-interactive"], environment);
      assert.equal(recovered.status, 0, `${kind}/${step}: ${recovered.stderr}`);
      assert.equal((await execFileAsync(path.join(prefix, "bin", "page"), ["--version"], { env: environment })).stdout.trim(), "0.1.0");
      await assert.rejects(readFile(path.join(control, "lock", "owner.json")), { code: "ENOENT" });
      assert.deepEqual((await readdir(control)).filter((entry) => entry.startsWith(".lock-retire")), []);
      assert.deepEqual((await readdir(path.join(prefix, "share"))).filter((entry) => entry.startsWith(".openpage-installer-retire")), []);
    }
  }
});

test("ABA refusal oracle accepts only the explicit concurrency diagnostics", () => {
  const expectedPaths = { lockPath: "/owned/control/lock", controlPath: "/owned/control" };
  const allowed = [
    "Openpage installer: owned directory retirement source changed concurrently; refusing rename\n",
    "Openpage installer: installer lock retirement ownership mismatch: /owned/control/lock\n",
    "Openpage installer: installer control retirement transactions are not empty: /owned/control\n",
  ];
  for (const diagnostic of allowed) assert.doesNotThrow(() => assertSafeAbaRefusal(diagnostic, expectedPaths));
  for (const diagnostic of [
    "Openpage installer: unexpected failure\n",
    "Openpage installer: installer lock retirement source is unsafe\n",
    `forged prefix ${allowed[0]}`,
    allowed[0].replace("\n", " forged suffix\n"),
    `${allowed[0]}second line\n`,
    allowed[1].replace("\n", " token=do-not-leak-this-secret\n"),
    `${allowed[2]}    at attacker (/tmp/stack.js:1:1)\n`,
    "Openpage installer: installer lock retirement ownership mismatch: /foreign/control/lock\n",
    "Openpage installer: installer control retirement transactions are not empty: /tmp/foreign-control\n",
    allowed[0].slice(0, -1),
    allowed[0].replace("\n", "\r\n"),
    "",
  ]) assert.throws(() => assertSafeAbaRefusal(diagnostic, expectedPaths), /unexpected ABA refusal diagnostic/u);
});

test("a paused prepared retirement cannot rename or delete another actor's recreated formal directory", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openpage-installer-retirement-aba-"));
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, { bootstrap: candidate, candidate });
  const injector = await createFaultInjector(root);
  const actors = new Set();
  t.after(async () => {
    await Promise.allSettled([...actors].map((actor) => actor.terminate()));
  });
  const cases = [
    { name: "natural-lock", kind: "lock", identityMode: undefined, expected: undefined },
    { name: "natural-control", kind: "control", identityMode: undefined, expected: undefined },
    { name: "forced-source-identity", kind: "lock", identityMode: "force-mismatch", expected: /owned directory retirement source changed concurrently; refusing rename/u },
    { name: "forced-lock-marker", kind: "lock", identityMode: "force-match", expected: /installer lock retirement ownership mismatch:/u },
    { name: "forced-control-contents", kind: "control", identityMode: "force-match", expected: /installer control retirement transactions are not empty:/u },
  ];
  for (const scenarioCase of cases) {
    const { kind } = scenarioCase;
    const scenario = path.join(root, scenarioCase.name);
    const prefix = path.join(scenario, "prefix");
    const environment = { HOME: path.join(scenario, "home"), PATH: commandPath };
    await mkdir(environment.HOME, { recursive: true });
    if (kind === "control") {
      const installed = await invoke(["--version", "0.1.0", "--prefix", prefix, "--non-interactive"], environment);
      assert.equal(installed.status, 0, installed.stderr);
    }
    let actorA;
    let actorB;
    try {
      actorA = spawnInvocation(
        kind === "control" ? ["--uninstall", "--prefix", prefix, "--non-interactive"] : ["--version", "0.1.0", "--prefix", prefix, "--non-interactive"],
        {
          ...environment,
          NODE_OPTIONS: `--require=${injector}`,
          OPENPAGE_PAUSE_STAGE: "owned-record-written",
          OPENPAGE_PAUSE_KIND: kind,
          ...(scenarioCase.identityMode ? { OPENPAGE_ABA_IDENTITY_MODE: scenarioCase.identityMode } : {}),
        },
      );
      actors.add(actorA);
      const aStage = await withTimeout(
        Promise.race([
          actorA.ready,
          actorA.result.then((result) => { throw new Error(`actor A exited before pause: ${result.stderr}`); }),
        ]),
        10_000,
        `actor A did not reach the ${kind} retirement barrier`,
      );
      assert.equal(aStage, "owned-record-written");

      actorB = spawnInvocation(["--version", "0.1.0", "--prefix", prefix, "--non-interactive"], {
        ...environment,
        NODE_OPTIONS: `--require=${injector}`,
        OPENPAGE_PAUSE_STAGE: "active-written",
        OPENPAGE_PAUSE_KIND: "transaction",
      });
      actors.add(actorB);
      const bStage = await withTimeout(
        Promise.race([
          actorB.ready,
          actorB.result.then((result) => { throw new Error(`actor B exited before pause: ${result.stderr}`); }),
        ]),
        10_000,
        `actor B did not recreate the ${kind} formal directory`,
      );
      assert.equal(bStage, "active-written");
      const protectedMarker = kind === "lock"
        ? path.join(prefix, "share", ".openpage-installer", "lock", "owner.json")
        : path.join(prefix, "share", ".openpage-installer", "owner.json");
      const before = await readFile(protectedMarker);
      actorA.resume();
      const aResult = await withTimeout(actorA.result, 10_000, "actor A did not fail after resume");
      assert.notEqual(aResult.status, 0);
      const controlPath = path.join(prefix, "share", ".openpage-installer");
      assertSafeAbaRefusal(aResult.stderr, { lockPath: path.join(controlPath, "lock"), controlPath });
      if (scenarioCase.expected) assert.match(aResult.stderr, scenarioCase.expected);
      assert.deepEqual(await readFile(protectedMarker), before);
      actorB.resume();
      const bResult = await withTimeout(actorB.result, 20_000, "actor B did not finish after resume");
      assert.equal(bResult.status, 0, bResult.stderr);
      assert.equal((await execFileAsync(path.join(prefix, "bin", "page"), ["--version"], { env: environment })).stdout.trim(), "0.1.0");
    } finally {
      actorA?.resume();
      actorB?.resume();
      await Promise.allSettled([actorA, actorB].filter(Boolean).map((actor) => actor.terminate()));
    }
  }
});

test("recovery preserves a foreign directory or symlink that replaces journal-bound disposal trash", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openpage-installer-disposal-replacement-"));
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const bootstrap = await buildReleaseAssets(assets, "0.0.0");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const next = await buildReleaseAssets(assets, "0.2.0");
  const commandPath = await createIsolatedPath(root, { bootstrap, candidate, next });
  const injector = await createFaultInjector(root);
  const prefix = path.join(root, "prefix");
  const environment = { HOME: path.join(root, "home"), PATH: commandPath };
  await mkdir(environment.HOME, { recursive: true });
  for (const version of ["0.0.0", "0.1.0"]) {
    const installed = await invoke(["--version", version, "--prefix", prefix, "--non-interactive"], environment);
    assert.equal(installed.status, 0, installed.stderr);
  }
  const killed = await invoke(["--version", "0.2.0", "--prefix", prefix, "--non-interactive"], {
    ...environment,
    NODE_OPTIONS: `--require=${injector}`,
    OPENPAGE_PARTIAL_RM_INCLUDES: "/.openpage-trash-",
  });
  assert.notEqual(killed.status, 0);
  const control = path.join(prefix, "share", ".openpage-installer");
  const active = JSON.parse(await readFile(path.join(control, "active-transaction.json"), "utf8"));
  const journal = JSON.parse(await readFile(path.join(control, "transactions", active.transactionId, "journal.json"), "utf8"));
  const disposal = journal.disposals.find((entry) => entry.state === "renamed");
  assert.ok(disposal);
  const external = path.join(root, "external");
  const sentinel = path.join(external, "sentinel.txt");
  await mkdir(external);
  await writeFile(sentinel, "preserve\n");
  await rm(disposal.trash, { recursive: true });
  await symlink(external, disposal.trash);
  const recovery = await invoke(["--version", "0.2.0", "--prefix", prefix, "--non-interactive"], environment);
  assert.notEqual(recovery.status, 0);
  assert.match(recovery.stderr, /disposal trash changed concurrently; refusing deletion/u);
  assert.equal(await readlink(disposal.trash), external);
  assert.equal(await readFile(sentinel, "utf8"), "preserve\n");
  await rm(disposal.trash);
  await mkdir(disposal.trash);
  const foreignFile = path.join(disposal.trash, "foreign.txt");
  await writeFile(foreignFile, "foreign directory\n");
  const directoryRecovery = await invoke(["--version", "0.2.0", "--prefix", prefix, "--non-interactive"], environment);
  assert.notEqual(directoryRecovery.status, 0);
  assert.match(directoryRecovery.stderr, /disposal trash changed concurrently; refusing deletion/u);
  assert.equal(await readFile(foreignFile, "utf8"), "foreign directory\n");
});

test("transaction renames fsync source and destination parents before later mutations", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "openpage-installer-fsync-"),
  );
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const bootstrap = await buildReleaseAssets(assets, "0.0.0");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, { bootstrap, candidate });
  const injector = await createFaultInjector(root);
  const traceFile = path.join(root, "fs-trace.log");
  const prefix = path.join(root, "prefix");
  const environment = {
    HOME: path.join(root, "home"),
    CODEX_HOME: path.join(root, "codex"),
    PATH: commandPath,
    NODE_OPTIONS: `--require=${injector}`,
    OPENPAGE_FS_TRACE: traceFile,
  };
  await mkdir(environment.HOME, { recursive: true });
  for (const args of [
    [
      "--version",
      "0.0.0",
      "--prefix",
      prefix,
      "--skills",
      "all",
      "--non-interactive",
    ],
    [
      "--version",
      "0.1.0",
      "--prefix",
      prefix,
      "--skills",
      "all",
      "--non-interactive",
    ],
    ["--uninstall", "--prefix", prefix, "--skills", "all", "--non-interactive"],
  ]) {
    const result = await invoke(args, environment);
    assert.equal(result.status, 0, result.stderr);
  }
  const lines = (await readFile(traceFile, "utf8")).trim().split("\n");
  const seen = new Set();
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^rename:(.*)>(.*)$/u.exec(lines[index]);
    if (!match) continue;
    const [, source, destination] = match;
    let kind;
    if (
      /\/versions\/\.new-/u.test(source) &&
      /\/versions\/\d/u.test(destination)
    )
      kind = "version";
    else if (
      /\/current\.next-/u.test(source) &&
      destination.endsWith("/current")
    )
      kind = "current";
    else if (/\/page\.next-/u.test(source) && destination.endsWith("/bin/page"))
      kind = "launcher";
    else if (
      source.includes("/skills/") &&
      (/\.new-/u.test(source) || /\.backup-/u.test(destination))
    )
      kind = "skill";
    else if (destination.includes("/.openpage-installer/payload-"))
      kind = "quarantine";
    else if (destination.endsWith("/page-link")) kind = "launcher-backup";
    if (!kind) continue;
    seen.add(kind);
    const sourceFsync = `fsync:${path.dirname(source)}`;
    const destinationFsync = `fsync:${path.dirname(destination)}`;
    assert.equal(
      lines[index + 1],
      sourceFsync,
      `${kind} source parent was not fsynced immediately`,
    );
    if (sourceFsync !== destinationFsync) {
      assert.equal(
        lines[index + 2],
        destinationFsync,
        `${kind} destination parent was not fsynced immediately`,
      );
    }
  }
  assert.deepEqual([...seen].sort(), [
    "current",
    "launcher",
    "launcher-backup",
    "quarantine",
    "skill",
    "version",
  ]);
});

test("dangling Skill symlinks are foreign and leave the CLI and symlink untouched", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "openpage-installer-dangling-skill-"),
  );
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const bootstrap = await buildReleaseAssets(assets, "0.0.0");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, { bootstrap, candidate });
  const prefix = path.join(root, "prefix");
  const codexHome = path.join(root, "codex");
  const environment = {
    HOME: path.join(root, "home"),
    CODEX_HOME: codexHome,
    PATH: commandPath,
  };
  await mkdir(environment.HOME, { recursive: true });
  const initial = await invoke(
    ["--version", "0.0.0", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.equal(initial.status, 0, initial.stderr);
  const skillRoot = path.join(codexHome, "skills");
  const dangling = path.join(skillRoot, "openpage-admin");
  await mkdir(skillRoot, { recursive: true });
  await symlink("missing-openpage-admin", dangling);
  const launcher = path.join(prefix, "bin", "page");

  for (const args of [
    [
      "--version",
      "0.1.0",
      "--prefix",
      prefix,
      "--skills",
      "codex",
      "--non-interactive",
    ],
    [
      "--uninstall",
      "--prefix",
      prefix,
      "--skills",
      "codex",
      "--non-interactive",
    ],
  ]) {
    const result = await invoke(args, environment);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /foreign Skill target/);
    assert.equal(await readlink(dangling), "missing-openpage-admin");
    assert.equal(
      (
        await execFileAsync(launcher, ["--version"], { env: environment })
      ).stdout.trim(),
      "0.0.0",
    );
  }
});

test("installer piped on stdin accepts flags and installs CLI, API URL, and Skills", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "openpage-installer-stdin-"),
  );
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, {
    bootstrap: candidate,
    candidate,
  });
  const prefix = path.join(root, "prefix with spaces");
  const codexHome = path.join(root, "codex home");
  const environment = {
    HOME: path.join(root, "home"),
    CODEX_HOME: codexHome,
    PATH: commandPath,
  };
  await mkdir(environment.HOME, { recursive: true });
  const result = await invokeFromStdin(
    [
      "--version",
      "0.1.0",
      "--prefix",
      prefix,
      "--api-url",
      "https://publisher.example",
      "--skills",
      "codex",
      "--non-interactive",
    ],
    environment,
  );
  assert.equal(result.status, 0, result.stderr);
  const launcher = path.join(prefix, "bin", "page");
  assert.equal(
    (
      await execFileAsync(launcher, ["--version"], { env: environment })
    ).stdout.trim(),
    "0.1.0",
  );
  const config = JSON.parse(
    (
      await execFileAsync(launcher, ["config", "get", "api-url", "--json"], {
        env: environment,
      })
    ).stdout,
  );
  assert.equal(config.data.value, "https://publisher.example");
  await readFile(
    path.join(codexHome, "skills", "openpage-admin", "SKILL.md"),
    "utf8",
  );
});

test("Linux archive symlinks remain portable across filesystem modes while target and type mutations stay red", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openpage-installer-portable-symlink-"));
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const bootstrap = await buildReleaseAssets(assets, "0.0.0", { runtimeSymlink: true });
  const candidate = await buildReleaseAssets(assets, "0.1.0", { runtimeSymlink: true });
  const commandPath = await createIsolatedPath(root, { bootstrap, candidate });
  const injector = await createFaultInjector(root);
  const prefix = path.join(root, "prefix");
  const environment = {
    HOME: path.join(root, "home"),
    PATH: commandPath,
    NODE_OPTIONS: `--require=${injector}`,
    OPENPAGE_SYMLINK_MODE_OVERRIDE: String(0o700),
  };
  await mkdir(environment.HOME, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(bootstrap, "cli-tree", "openpage-page-cli", "manifest.json"), "utf8"));
  const manifestLink = manifest.entries.find((entry) => entry.path === "package/node_modules/runtime-link");
  assert.deepEqual(manifestLink, { path: "package/node_modules/runtime-link", type: "symlink", target: "../dist" });

  const initial = await invoke(["--version", "0.0.0", "--prefix", prefix, "--non-interactive"], environment);
  assert.equal(initial.status, 0, initial.stderr);
  const installedLink = path.join(prefix, "share", "openpage", "versions", "0.0.0", "package", "node_modules", "runtime-link");
  await rm(installedLink);
  await symlink("../package.json", installedLink);
  const wrongTarget = await invoke(["--version", "0.1.0", "--prefix", prefix, "--non-interactive"], environment);
  assert.notEqual(wrongTarget.status, 0);
  assert.match(wrongTarget.stderr, /managed version symlink differs from manifest/u);

  await rm(installedLink);
  await mkdir(installedLink);
  const wrongType = await invoke(["--version", "0.1.0", "--prefix", prefix, "--non-interactive"], environment);
  assert.notEqual(wrongType.status, 0);
  assert.match(wrongType.stderr, /managed version entry differs from manifest/u);

  await rm(installedLink, { recursive: true });
  await symlink("../dist", installedLink);
  const upgraded = await invoke(["--version", "0.1.0", "--prefix", prefix, "--non-interactive"], environment);
  assert.equal(upgraded.status, 0, upgraded.stderr);
  const uninstalled = await invoke(["--uninstall", "--prefix", prefix, "--non-interactive"], environment);
  assert.equal(uninstalled.status, 0, uninstalled.stderr);
});

test("symlinked payload, versions, or state are rejected without external writes or CLI loss", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "openpage-installer-managed-symlinks-"),
  );
  temporaryDirectories.push(root);
  const assets = path.join(root, "assets");
  const bootstrap = await buildReleaseAssets(assets, "0.0.0");
  const candidate = await buildReleaseAssets(assets, "0.1.0");
  const commandPath = await createIsolatedPath(root, { bootstrap, candidate });
  const prefix = path.join(root, "prefix");
  const environment = {
    HOME: path.join(root, "home"),
    CODEX_HOME: path.join(root, "codex"),
    PATH: commandPath,
  };
  await mkdir(environment.HOME, { recursive: true });
  const initial = await invoke(
    ["--version", "0.0.0", "--prefix", prefix, "--non-interactive"],
    environment,
  );
  assert.equal(initial.status, 0, initial.stderr);
  const payload = path.join(prefix, "share", "openpage");
  const launcher = path.join(prefix, "bin", "page");
  const attacks = [
    { name: "payload", target: payload, externalKind: "directory" },
    {
      name: "versions",
      target: path.join(payload, "versions"),
      externalKind: "directory",
    },
    {
      name: "state",
      target: path.join(payload, "install-state.json"),
      externalKind: "file",
    },
  ];

  for (const attack of attacks) {
    const original = `${attack.target}.owned`;
    const external = path.join(root, `external-${attack.name}`);
    const sentinel =
      attack.externalKind === "directory"
        ? path.join(external, "sentinel.txt")
        : external;
    if (attack.externalKind === "directory") await mkdir(external);
    await writeFile(sentinel, `preserve-${attack.name}\n`);
    await rename(attack.target, original);
    await symlink(external, attack.target);

    for (const args of [
      ["--version", "0.1.0", "--prefix", prefix, "--non-interactive"],
      ["--uninstall", "--prefix", prefix, "--non-interactive"],
    ]) {
      const result = await invoke(args, environment);
      assert.notEqual(
        result.status,
        0,
        `${attack.name} unexpectedly succeeded`,
      );
      assert.equal(
        await readFile(sentinel, "utf8"),
        `preserve-${attack.name}\n`,
      );
      assert.equal(await readlink(attack.target), external);
    }

    await rm(attack.target);
    await rename(original, attack.target);
    assert.equal(
      (
        await execFileAsync(launcher, ["--version"], { env: environment })
      ).stdout.trim(),
      "0.0.0",
    );
  }
});
