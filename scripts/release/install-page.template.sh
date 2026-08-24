#!/bin/sh
set -eu

fail() {
  printf '%s\n' "Openpage installer: $*" >&2
  exit 1
}

for command_name in node curl tar cat; do
  command -v "$command_name" >/dev/null 2>&1 || fail "required command not found: $command_name"
done

node_version=$(node -p 'process.versions.node' 2>/dev/null) || fail "could not run Node.js"
node_major=${node_version%%.*}
case "$node_major" in
  24|26) ;;
  *) fail "Node.js 24.x or 26.x is required (found Node.js ${node_version:-unknown}). Install Node.js 24.x or 26.x and rerun." ;;
esac

installer_tmp=$(mktemp -d "${TMPDIR:-/tmp}/openpage-installer.XXXXXX") || fail "could not create temporary directory"
cleanup() {
  rm -rf "$installer_tmp"
}
relay_signal() {
  signal_name=$1
  cleanup
  trap - EXIT HUP INT TERM
  kill -s "$signal_name" "$$"
}
trap cleanup EXIT
trap 'relay_signal HUP' HUP
trap 'relay_signal INT' INT
trap 'relay_signal TERM' TERM

cat > "$installer_tmp/runtime.mjs" <<'__OPENPAGE_RUNTIME_END__'
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

const INSTALLER_VERSION = "@OPENPAGE_INSTALLER_VERSION@";
const DISTRIBUTION_CONTRACT = @OPENPAGE_DISTRIBUTION_CONTRACT_JSON@;
const OWNER_IDENTITY = DISTRIBUTION_CONTRACT.ownerIdentity;
const API_ORIGIN = "https://api.github.com";
const DOWNLOAD_ORIGIN = `https://${OWNER_IDENTITY}`;
const ASSETS = DISTRIBUTION_CONTRACT.checksumTargets;
const CLI_ASSET = DISTRIBUTION_CONTRACT.archiveAssets.cli;
const SKILLS_ASSET = DISTRIBUTION_CONTRACT.archiveAssets.skills;
const CHECKSUMS_ASSET = DISTRIBUTION_CONTRACT.checksumsAsset;
const CLI_ARCHIVE_ROOT = DISTRIBUTION_CONTRACT.archiveRoots.cli;
const SKILLS_ARCHIVE_ROOT = DISTRIBUTION_CONTRACT.archiveRoots.skills;
const PHASES = ["prepared", "payload-installed", "links-switched", "state-written", "side-effects-written", "committed"];
const LINK_TARGET = "../share/openpage/current/package/dist/main.js";
const SKILL_NAMES = DISTRIBUTION_CONTRACT.skillNames;
const DOWNLOAD_LIMITS = DISTRIBUTION_CONTRACT.assetSizeLimits;
const ARCHIVE_SCHEMA_VERSION = DISTRIBUTION_CONTRACT.archiveSchemaVersion;
const STABLE_VERSION = new RegExp(`^${DISTRIBUTION_CONTRACT.stableVersionPatternSource}$`, "u");
const SAFE_ASSET_NAME = new RegExp(`^${DISTRIBUTION_CONTRACT.safeAssetNamePatternSource}$`, "u");

function fail(message) {
  throw new Error(message);
}

function usage() {
  return `Usage: install-page.sh [options]

  --version <latest|X.Y.Z|vX.Y.Z>   Release to install (default: latest)
  --prefix <absolute-path>           Install prefix (default: $HOME/.local)
  --api-url <url>                    Set the Management API URL
  --skills <none|codex|claude|all>  Install personal Agent Skills
  --interactive | --non-interactive Select prompt mode
  --yes                              Skip the final interactive confirmation
  --uninstall                        Remove an installer-owned client
  --purge-config                     Also unset the stored API URL
  --help                             Show this help
`;
}

function parseOptions(argv) {
  const options = { version: "latest", prefix: undefined, apiUrl: undefined, skills: undefined, mode: undefined, yes: false, uninstall: false, purgeConfig: false, help: false };
  const seen = new Set();
  const values = new Set(["--version", "--prefix", "--api-url", "--skills"]);
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (!option.startsWith("--")) fail(`unexpected argument: ${option}`);
    if (seen.has(option)) fail(`duplicate option: ${option}`);
    seen.add(option);
    if (values.has(option)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) fail(`${option} requires a value`);
      index += 1;
      if (option === "--version") options.version = value;
      if (option === "--prefix") options.prefix = value;
      if (option === "--api-url") options.apiUrl = value;
      if (option === "--skills") options.skills = value;
      continue;
    }
    if (option === "--interactive" || option === "--non-interactive") {
      if (options.mode !== undefined) fail("--interactive and --non-interactive are mutually exclusive");
      options.mode = option === "--interactive" ? "interactive" : "non-interactive";
    } else if (option === "--yes") options.yes = true;
    else if (option === "--uninstall") options.uninstall = true;
    else if (option === "--purge-config") options.purgeConfig = true;
    else if (option === "--help") options.help = true;
    else fail(`unknown option: ${option}`);
  }
  if (options.purgeConfig && !options.uninstall) fail("--purge-config requires --uninstall");
  if (options.apiUrl !== undefined && options.uninstall) fail("--api-url cannot be used with --uninstall");
  if (options.uninstall && seen.has("--version")) fail("--version cannot be used with --uninstall");
  if (!options.uninstall && options.version !== "latest") normalizeVersion(options.version);
  if (options.skills !== undefined && !["none", "codex", "claude", "all"].includes(options.skills)) fail("--skills must be none, codex, claude, or all");
  return options;
}

function normalizeVersion(version) {
  if (version === "latest") return version;
  const normalized = version.startsWith("v") ? version : `v${version}`;
  if (!normalized.startsWith("v") || !STABLE_VERSION.test(normalized.slice(1))) fail(`invalid stable version: ${version}`);
  return normalized;
}

function normalizePrefix(input) {
  if (!path.isAbsolute(input)) fail("--prefix must be an absolute path");
  return path.normalize(input);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", stdio: options.stdio ?? "pipe", env: options.env ?? process.env });
  if (result.error) fail(`${command} failed: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} failed${result.stderr ? `: ${result.stderr.trim()}` : ""}`);
  return result.stdout ?? "";
}

function curlTo(url, destination, maxBytes) {
  run("curl", ["--fail", "--location", "--silent", "--show-error", "--proto", "=https", "--tlsv1.2", "--max-filesize", String(maxBytes), "--output", destination, url]);
  const downloaded = lstatSync(destination);
  if (!downloaded.isFile() || downloaded.isSymbolicLink() || downloaded.size > maxBytes) {
    rmSync(destination, { force: true });
    fail(`download exceeded the ${maxBytes}-byte limit`);
  }
}

function sha256(file) {
  const digest = createHash("sha256");
  const descriptor = openSync(file, "r");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    while (true) {
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      digest.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    closeSync(descriptor);
  }
  return digest.digest("hex");
}

function parseChecksums(text) {
  const rows = text.endsWith("\n") ? text.slice(0, -1).split("\n") : fail(`${CHECKSUMS_ASSET} must end with a newline`);
  if (rows.length !== ASSETS.length) fail(`${CHECKSUMS_ASSET} must contain exactly ${ASSETS.length} rows`);
  const checksums = new Map();
  for (const row of rows) {
    const separator = row.indexOf("  ");
    const digest = separator < 0 ? "" : row.slice(0, separator);
    const asset = separator < 0 ? "" : row.slice(separator + 2);
    if (!/^[0-9a-f]{64}$/.test(digest) || !SAFE_ASSET_NAME.test(asset) || !ASSETS.includes(asset) || checksums.has(asset)) fail(`${CHECKSUMS_ASSET} has an invalid, duplicate, or unknown row`);
    checksums.set(asset, digest);
  }
  for (const asset of ASSETS) if (!checksums.has(asset)) fail(`${CHECKSUMS_ASSET} is missing ${asset}`);
  return checksums;
}

function writeAtomic(file, value, mode = 0o600) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}-${randomBytes(5).toString("hex")}`;
  let descriptor;
  try {
    descriptor = openSync(temporary, "wx", mode);
    writeFileSync(descriptor, value);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, file);
    fsyncDirectory(path.dirname(file));
  } catch (error) {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch { /* preserve the original failure */ }
    }
    try { rmSync(temporary, { force: true }); } catch { /* preserve the original failure */ }
    throw error;
  }
}

function fsyncDirectory(directory) {
  const descriptor = openSync(directory, "r");
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

function renameDurable(source, destination) {
  renameSync(source, destination);
  const sourceParent = path.dirname(source);
  const destinationParent = path.dirname(destination);
  fsyncDirectory(sourceParent);
  if (destinationParent !== sourceParent) fsyncDirectory(destinationParent);
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { fail(`invalid JSON at ${file}: ${error.message}`); }
}

function isOwnedMarker(marker, expected = {}) {
  return marker?.schemaVersion === 1 && marker?.owner === OWNER_IDENTITY && Object.entries(expected).every(([key, value]) => marker[key] === value);
}

function hasExactKeys(value, keys) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function assertOwnedControl(paths) {
  if (!existsSync(paths.control)) return false;
  const stat = lstatSync(paths.control);
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail(`foreign installer control path: ${paths.control}`);
  const marker = readJson(paths.controlOwner);
  if (!isOwnedMarker(marker, { canonicalPrefix: paths.prefix })) fail(`installer ownership mismatch at ${paths.control}`);
  return true;
}

function makePaths(prefix) {
  const share = path.join(prefix, "share");
  const payload = path.join(share, "openpage");
  const control = path.join(share, ".openpage-installer");
  return {
    prefix, share, payload, control,
    controlOwner: path.join(control, "owner.json"),
    active: path.join(control, "active-transaction.json"),
    retirement: path.join(control, "retired-transaction.json"),
    transactions: path.join(control, "transactions"),
    lock: path.join(control, "lock"),
    versions: path.join(payload, "versions"),
    current: path.join(payload, "current"),
    state: path.join(payload, "install-state.json"),
    launcher: path.join(prefix, "bin", "page"),
  };
}

function lockOwner(paths, transactionId = null) {
  return { schemaVersion: 1, owner: OWNER_IDENTITY, canonicalPrefix: paths.prefix, pid: process.pid, transactionId };
}

function acquireLock(paths) {
  reapLockRetirements(paths);
  cleanupLockStaging(paths);
  const existing = lstatMaybe(paths.lock);
  if (existing) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) fail("foreign installer lock path");
    const marker = readJson(path.join(paths.lock, "owner.json"));
    if (!isOwnedMarker(marker, { canonicalPrefix: paths.prefix }) || !Number.isSafeInteger(marker.pid) || marker.pid <= 0) fail("invalid installer lock owner");
    try { process.kill(marker.pid, 0); fail(`another installer process is running (pid ${marker.pid})`); }
    catch (error) {
      if (error instanceof Error && error.message.startsWith("another installer")) throw error;
      if (error?.code !== "ESRCH") fail(`cannot determine installer lock owner: ${error?.message ?? error}`);
    }
    retireLock(paths, marker);
  }
  const staged = path.join(paths.control, `.lock-new-${process.pid}-${randomBytes(8).toString("hex")}`);
  try {
    mkdirSync(staged, { mode: 0o700 });
    writeAtomic(path.join(staged, "owner.json"), `${JSON.stringify(lockOwner(paths))}\n`);
    fsyncDirectory(staged);
    renameSync(staged, paths.lock);
    fsyncDirectory(paths.control);
  } catch (error) {
    try { rmSync(staged, { recursive: true, force: true }); } catch { /* preserve the original failure */ }
    if (["EEXIST", "ENOTEMPTY"].includes(error?.code)) fail("another installer process acquired the lock");
    throw error;
  }
}

function cleanupLockStaging(paths) {
  if (!existsSync(paths.control)) return;
  for (const entry of readdirSync(paths.control)) {
    const match = /^\.lock-new-([1-9]\d*)-[0-9a-f]{16}$/.exec(entry);
    if (!match) continue;
    const pid = Number(match[1]);
    try {
      process.kill(pid, 0);
      continue;
    } catch (error) {
      if (error?.code !== "ESRCH") fail(`cannot determine staged installer lock owner: ${error?.message ?? error}`);
    }
    rmSync(path.join(paths.control, entry), { recursive: true, force: true });
  }
}

function updateLock(paths, transactionId) {
  writeAtomic(path.join(paths.lock, "owner.json"), `${JSON.stringify(lockOwner(paths, transactionId))}\n`);
}

function releaseLock(paths) {
  const markerFile = path.join(paths.lock, "owner.json");
  if (!existsSync(markerFile)) return;
  const marker = readJson(markerFile);
  if (!isOwnedMarker(marker, { canonicalPrefix: paths.prefix, pid: process.pid })) fail("installer lock ownership changed while running");
  retireLock(paths, marker);
}

function removeEmptyControl(paths) {
  reapLockRetirements(paths);
  if (!assertOwnedControl(paths) || existsSync(paths.active) || existsSync(paths.payload)) return;
  if (readdirSync(paths.transactions).length !== 0) return;
  const entries = readdirSync(paths.control).sort();
  if (entries.length !== 2 || entries[0] !== "owner.json" || entries[1] !== "transactions") return;
  retireOwnedDirectory(paths, "control", paths.control, paths.share, (target) => assertEmptyControlAt(target, paths.prefix));
}

function createControl(paths) {
  reapControlRetirements(paths);
  if (assertOwnedControl(paths)) {
    mkdirSync(paths.transactions, { recursive: true, mode: 0o700 });
    return;
  }
  mkdirSync(paths.share, { recursive: true, mode: 0o755 });
  const temporary = path.join(paths.share, `.openpage-installer.new-${process.pid}-${randomBytes(5).toString("hex")}`);
  mkdirSync(temporary, { mode: 0o700 });
  writeAtomic(path.join(temporary, "owner.json"), `${JSON.stringify({ schemaVersion: 1, owner: OWNER_IDENTITY, canonicalPrefix: paths.prefix })}\n`);
  try { renameSync(temporary, paths.control); }
  catch (error) { rmSync(temporary, { recursive: true, force: true }); if (!assertOwnedControl(paths)) throw error; }
  mkdirSync(paths.transactions, { recursive: true, mode: 0o700 });
  fsyncDirectory(paths.share);
}

function assertEmptyControlAt(target, prefix) {
  const stat = lstatMaybe(target);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) fail(`installer control retirement source is unsafe: ${target}`);
  const markerFile = path.join(target, "owner.json");
  const markerStat = lstatMaybe(markerFile);
  if (!markerStat?.isFile() || markerStat.isSymbolicLink() || !isOwnedMarker(readJson(markerFile), { canonicalPrefix: prefix })) fail(`installer control retirement ownership mismatch: ${target}`);
  const transactions = path.join(target, "transactions");
  const transactionsStat = lstatMaybe(transactions);
  if (!transactionsStat?.isDirectory() || transactionsStat.isSymbolicLink() || readdirSync(transactions).length !== 0) fail(`installer control retirement transactions are not empty: ${target}`);
  const entries = readdirSync(target).sort();
  if (entries.length !== 2 || entries[0] !== "owner.json" || entries[1] !== "transactions") fail(`installer control retirement contains unexpected paths: ${target}`);
}

function assertRetiredLockAt(target, paths, markerSha256) {
  const stat = lstatMaybe(target);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) fail(`installer lock retirement source is unsafe: ${target}`);
  const entries = readdirSync(target);
  if (entries.length !== 1 || entries[0] !== "owner.json") fail(`installer lock retirement contains unexpected paths: ${target}`);
  const markerFile = path.join(target, "owner.json");
  const markerStat = lstatMaybe(markerFile);
  if (!markerStat?.isFile() || markerStat.isSymbolicLink() || sha256(markerFile) !== markerSha256 || !isOwnedMarker(readJson(markerFile), { canonicalPrefix: paths.prefix })) fail(`installer lock retirement ownership mismatch: ${target}`);
}

function retirementRecordFile(parent, kind, id) {
  return path.join(parent, kind === "lock" ? `.lock-retirement-${id}.json` : `.openpage-installer-retirement-${id}.json`);
}

function retirementTombstone(parent, kind, id) {
  return path.join(parent, kind === "lock" ? `.lock-retired-${id}` : `.openpage-installer-retired-${id}`);
}

function validateOwnedDirectoryRetirement(paths, recordFile, retirement) {
  if (!hasExactKeys(retirement, ["schemaVersion", "owner", "kind", "id", "prefix", "source", "tombstone", "state", "identity", "markerSha256"]) ||
      !isOwnedMarker(retirement, { prefix: paths.prefix }) || !["lock", "control"].includes(retirement.kind) ||
      !/^[0-9a-f]{16}$/.test(retirement.id) || !["prepared", "renamed"].includes(retirement.state) ||
      !/^[0-9a-f]{64}$/.test(retirement.markerSha256) ||
      !hasExactKeys(retirement.identity, ["device", "inode"]) ||
      !/^\d+$/.test(retirement.identity.device) || !/^\d+$/.test(retirement.identity.inode)) fail("owned directory retirement record is invalid");
  const parent = retirement.kind === "lock" ? paths.control : paths.share;
  const source = retirement.kind === "lock" ? paths.lock : paths.control;
  if (recordFile !== retirementRecordFile(parent, retirement.kind, retirement.id) || retirement.source !== source || retirement.tombstone !== retirementTombstone(parent, retirement.kind, retirement.id)) fail("owned directory retirement paths are invalid");
}

function retireLock(paths, marker) {
  const markerFile = path.join(paths.lock, "owner.json");
  if (sha256(markerFile) !== createHash("sha256").update(`${JSON.stringify(marker)}\n`).digest("hex")) fail("installer lock marker bytes changed while retiring");
  retireOwnedDirectory(paths, "lock", paths.lock, paths.control, (target, markerSha256) => assertRetiredLockAt(target, paths, markerSha256));
}

function retireOwnedDirectory(paths, kind, source, parent, verifySource) {
  const id = randomBytes(8).toString("hex");
  const recordFile = retirementRecordFile(parent, kind, id);
  const markerFile = path.join(source, "owner.json");
  const retirement = { schemaVersion: 1, owner: OWNER_IDENTITY, kind, id, prefix: paths.prefix, source, tombstone: retirementTombstone(parent, kind, id), state: "prepared", identity: directoryIdentity(source), markerSha256: sha256(markerFile) };
  verifySource(source, retirement.markerSha256);
  writeAtomic(recordFile, `${JSON.stringify(retirement)}\n`);
  completeOwnedDirectoryRetirement(paths, recordFile, retirement, verifySource);
}

function completeOwnedDirectoryRetirement(paths, recordFile, retirement, verifySource) {
  validateOwnedDirectoryRetirement(paths, recordFile, retirement);
  if (retirement.state === "prepared") {
    const sourceStat = lstatMaybe(retirement.source);
    const tombstoneStat = lstatMaybe(retirement.tombstone);
    if (sourceStat && tombstoneStat) fail("owned directory and retirement tombstone both exist");
    if (sourceStat) {
      if (!sameDirectoryIdentity(retirement.source, retirement.identity)) fail("owned directory retirement source changed concurrently; refusing rename");
      verifySource(retirement.source, retirement.markerSha256);
      renameDurable(retirement.source, retirement.tombstone);
    } else if (tombstoneStat) {
      if (!sameDirectoryIdentity(retirement.tombstone, retirement.identity)) fail("owned directory retirement tombstone changed concurrently; refusing deletion");
      verifySource(retirement.tombstone, retirement.markerSha256);
    }
    else { unlinkDurable(recordFile); return; }
    if (!sameDirectoryIdentity(retirement.tombstone, retirement.identity)) fail("owned directory identity changed during retirement rename");
    retirement.state = "renamed";
    writeAtomic(recordFile, `${JSON.stringify(retirement)}\n`);
  }
  if (!lstatMaybe(retirement.tombstone)) { unlinkDurable(recordFile); return; }
  if (!sameDirectoryIdentity(retirement.tombstone, retirement.identity)) fail("owned directory retirement tombstone changed concurrently; refusing deletion");
  rmSync(retirement.tombstone, { recursive: true });
  fsyncDirectory(path.dirname(retirement.tombstone));
  unlinkDurable(recordFile);
}

function reapLockRetirements(paths) {
  if (!existsSync(paths.control)) return;
  for (const entry of readdirSync(paths.control).sort()) {
    if (!/^\.lock-retirement-[0-9a-f]{16}\.json$/.test(entry)) continue;
    const recordFile = path.join(paths.control, entry);
    const retirement = readOwnedRetirementRecord(recordFile);
    completeOwnedDirectoryRetirement(paths, recordFile, retirement, (target, markerSha256) => assertRetiredLockAt(target, paths, markerSha256));
  }
}

function reapControlRetirements(paths) {
  if (!existsSync(paths.share)) return;
  for (const entry of readdirSync(paths.share).sort()) {
    if (!/^\.openpage-installer-retirement-[0-9a-f]{16}\.json$/.test(entry)) continue;
    const recordFile = path.join(paths.share, entry);
    const retirement = readOwnedRetirementRecord(recordFile);
    completeOwnedDirectoryRetirement(paths, recordFile, retirement, (target) => assertEmptyControlAt(target, paths.prefix));
  }
}

function readOwnedRetirementRecord(recordFile) {
  const stat = lstatMaybe(recordFile);
  if (!stat?.isFile() || stat.isSymbolicLink()) fail(`owned directory retirement record is unsafe: ${recordFile}`);
  return readJson(recordFile);
}

function capturePath(target) {
  if (!existsSync(target) && !lstatMaybe(target)) return { type: "missing" };
  const stat = lstatSync(target);
  if (stat.isSymbolicLink()) return { type: "symlink", target: readlinkSync(target) };
  if (stat.isFile()) return { type: "file", bytes: readFileSync(target).toString("base64"), sha256: sha256(target) };
  if (stat.isDirectory()) return { type: "directory" };
  return { type: "other" };
}

function lstatMaybe(target) {
  try { return lstatSync(target); } catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
}

function restoreCaptured(target, captured) {
  if (captured.type === "missing") {
    rmSync(target, { recursive: true, force: true });
    return;
  }
  mkdirSync(path.dirname(target), { recursive: true });
  if (captured.type === "symlink") {
    const temporary = `${target}.restore-${process.pid}-${randomBytes(5).toString("hex")}`;
    try {
      symlinkSync(captured.target, temporary);
      renameDurable(temporary, target);
    } catch (error) {
      try { rmSync(temporary, { force: true }); } catch { /* preserve the original failure */ }
      throw error;
    }
  } else if (captured.type === "file") writeAtomic(target, Buffer.from(captured.bytes, "base64"));
  else fail(`cannot restore unsupported path type at ${target}`);
}

function capturedEquals(target, captured) {
  const live = capturePath(target);
  if (live.type !== captured.type) return false;
  if (live.type === "missing") return true;
  if (live.type === "symlink") return live.target === captured.target;
  if (live.type === "file") return live.sha256 === captured.sha256 && live.bytes === captured.bytes;
  return false;
}

function restoreCapturedIfTransactionOwned(target, before, after, label) {
  if (capturedEquals(target, before)) return;
  if (!(after && capturedEquals(target, after))) {
    fail(`${label} changed concurrently; refusing rollback`);
  }
  restoreCaptured(target, before);
}

function beginTransaction(paths, operation) {
  if (existsSync(paths.active)) fail("another Openpage installer transaction is active");
  const id = `${Date.now()}-${process.pid}-${randomBytes(8).toString("hex")}`;
  const directory = path.join(paths.transactions, id);
  const stagedDirectory = path.join(paths.transactions, `.new-${id}`);
  const previousState = lstatMaybe(paths.state) ? readJson(paths.state) : null;
  const journal = { schemaVersion: 1, owner: OWNER_IDENTITY, id, operation, phase: "prepared", prefix: paths.prefix, previousCurrentVersion: previousState?.currentVersion ?? null, previous: { payload: capturePath(paths.payload), current: capturePath(paths.current), launcher: capturePath(paths.launcher), state: capturePath(paths.state) }, expected: { current: null, launcher: null, state: null }, stagedVersion: null, createdVersion: null, skillChanges: [], config: null, disposals: [] };
  try {
    mkdirSync(stagedDirectory, { recursive: false, mode: 0o700 });
    writeAtomic(path.join(stagedDirectory, "journal.json"), `${JSON.stringify(journal)}\n`);
    fsyncDirectory(stagedDirectory);
    renameDurable(stagedDirectory, directory);
  } catch (error) {
    try { rmSync(stagedDirectory, { recursive: true, force: true }); } catch { /* preserve the original failure */ }
    throw error;
  }
  updateLock(paths, id);
  writeAtomic(paths.active, `${JSON.stringify({ schemaVersion: 1, owner: OWNER_IDENTITY, transactionId: id })}\n`);
  return { directory, journal };
}

function saveJournal(transaction, phase) {
  if (!PHASES.includes(phase)) fail(`invalid transaction phase: ${phase}`);
  const journal = { ...transaction.journal, phase };
  transaction.journal = journal;
  writeAtomic(path.join(transaction.directory, "journal.json"), `${JSON.stringify(journal)}\n`);
}

function recover(paths) {
  recoverRetirement(paths);
  cleanupTransactionStaging(paths);
  if (!existsSync(paths.active)) {
    const orphan = findOrphanTransaction(paths);
    if (!orphan) return;
    updateLock(paths, orphan.journal.id);
    if (orphan.journal.phase === "committed") cleanupCommitted(paths, orphan);
    else rollbackTransaction(paths, orphan);
    updateLock(paths, null);
    return;
  }
  const active = readJson(paths.active);
  if (!isOwnedMarker(active) || !/^[0-9]+-[0-9]+-[0-9a-f]{16}$/.test(active.transactionId)) fail("invalid active installer transaction");
  const directory = path.join(paths.transactions, active.transactionId);
  if (path.dirname(directory) !== paths.transactions) fail("invalid transaction path");
  const directoryStat = lstatMaybe(directory);
  if (!directoryStat?.isDirectory() || directoryStat.isSymbolicLink()) fail("transaction directory is missing or unsafe");
  const journal = readJson(path.join(directory, "journal.json"));
  if (!isOwnedMarker(journal, { id: active.transactionId, prefix: paths.prefix })) fail("transaction journal identity mismatch");
  updateLock(paths, active.transactionId);
  if (journal.phase === "committed") cleanupCommitted(paths, { directory, journal });
  else rollbackTransaction(paths, { directory, journal });
  updateLock(paths, null);
}

function cleanupTransactionStaging(paths) {
  if (!existsSync(paths.transactions)) return;
  for (const entry of readdirSync(paths.transactions)) {
    if (/^\.new-[0-9]+-[1-9]\d*-[0-9a-f]{16}$/.test(entry)) {
      rmSync(path.join(paths.transactions, entry), { recursive: true, force: true });
      continue;
    }
    if (!/^[0-9]+-[1-9]\d*-[0-9a-f]{16}$/.test(entry)) continue;
    const directory = path.join(paths.transactions, entry);
    for (const child of readdirSync(directory)) {
      if (/^journal\.json\.tmp-[1-9]\d*-[0-9a-f]{10}$/.test(child)) rmSync(path.join(directory, child), { force: true });
    }
  }
  for (const entry of readdirSync(paths.control)) {
    if (/^active-transaction\.json\.tmp-[1-9]\d*-[0-9a-f]{10}$/.test(entry)) rmSync(path.join(paths.control, entry), { force: true });
    if (/^retired-transaction\.json\.tmp-[1-9]\d*-[0-9a-f]{10}$/.test(entry)) rmSync(path.join(paths.control, entry), { force: true });
  }
  if (existsSync(paths.payload)) {
    for (const entry of readdirSync(paths.payload)) {
      if (/^install-state\.json\.tmp-[1-9]\d*-[0-9a-f]{10}$/.test(entry)) rmSync(path.join(paths.payload, entry), { force: true });
      if (/^current\.restore-[1-9]\d*-[0-9a-f]{10}$/.test(entry)) rmSync(path.join(paths.payload, entry), { force: true });
    }
  }
  const launcherDirectory = path.dirname(paths.launcher);
  if (existsSync(launcherDirectory)) {
    for (const entry of readdirSync(launcherDirectory)) {
      if (/^page\.restore-[1-9]\d*-[0-9a-f]{10}$/.test(entry)) rmSync(path.join(launcherDirectory, entry), { force: true });
    }
  }
}

function findOrphanTransaction(paths) {
  const candidates = readdirSync(paths.transactions).filter((entry) => /^[0-9]+-[1-9]\d*-[0-9a-f]{16}$/.test(entry));
  if (candidates.length === 0) return null;
  if (candidates.length !== 1) fail("multiple orphan installer transactions require manual inspection");
  const directory = path.join(paths.transactions, candidates[0]);
  const stat = lstatMaybe(directory);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) fail("orphan installer transaction is unsafe");
  const journal = readJson(path.join(directory, "journal.json"));
  if (!isOwnedMarker(journal, { id: candidates[0], prefix: paths.prefix })) fail("orphan transaction journal identity mismatch");
  return { directory, journal };
}

function rollbackTransaction(paths, transaction) {
  assertRollbackManagedIdentities(paths, transaction);
  for (const change of [...transaction.journal.skillChanges].reverse()) {
    assertSafeSkillChange(change, transaction.journal.id);
    if (change.staged) disposeDirectory(transaction, change.staged, (target) => assertTransactionDirectory(target, change.staged, transaction.journal.id), "Skill staging");
    if (change.backup && existsSync(change.backup)) {
      const skillName = path.basename(change.target);
      assertOwnedSkillTarget(change.backup, skillName);
      if (existsSync(change.target) || hasDisposal(transaction, change.target)) {
        disposeDirectory(transaction, change.target, (target) => assertOwnedSkillTarget(target, skillName), "replaced Skill");
      }
      renameDurable(change.backup, change.target);
    } else if (change.created && (existsSync(change.target) || hasDisposal(transaction, change.target))) {
      disposeDirectory(transaction, change.target, (target) => assertOwnedSkillTarget(target, path.basename(change.target)), "created Skill");
    }
  }
  if (transaction.journal.quarantine) {
    if (transaction.journal.quarantine !== path.join(paths.control, `payload-${transaction.journal.id}`)) fail("transaction quarantine path is invalid");
    if (existsSync(transaction.journal.quarantine) && !existsSync(paths.payload)) renameDurable(transaction.journal.quarantine, paths.payload);
  }
  if (transaction.journal.config) {
    restoreConfig(
      transaction.journal.config,
      path.join(paths.payload, "current", "package", "dist", "main.js"),
    );
  }
  restoreCapturedIfTransactionOwned(paths.state, transaction.journal.previous.state, transaction.journal.expected?.state, "install state");
  restoreCapturedIfTransactionOwned(paths.current, transaction.journal.previous.current, transaction.journal.expected?.current, "current link");
  if (transaction.journal.launcherBackup) {
    const backup = transaction.journal.launcherBackup;
    if (backup !== path.join(transaction.directory, "page-link")) fail("transaction launcher backup path is invalid");
    if (lstatMaybe(backup)) {
      if (!capturedEquals(backup, transaction.journal.previous.launcher)) fail("launcher backup identity mismatch");
      if (!capturedEquals(paths.launcher, { type: "missing" })) fail("launcher changed concurrently; refusing rollback");
      renameDurable(backup, paths.launcher);
    } else {
      restoreCapturedIfTransactionOwned(paths.launcher, transaction.journal.previous.launcher, transaction.journal.expected?.launcher, "launcher");
    }
  } else {
    restoreCapturedIfTransactionOwned(paths.launcher, transaction.journal.previous.launcher, transaction.journal.expected?.launcher, "launcher");
  }
  rmSync(`${paths.current}.next-${transaction.journal.id}`, { force: true });
  rmSync(`${paths.launcher}.next-${transaction.journal.id}`, { force: true });
  if (transaction.journal.createdVersion) {
    if (path.dirname(transaction.journal.createdVersion) !== paths.versions) fail("transaction version path is outside the managed root");
    if (existsSync(transaction.journal.createdVersion) || hasDisposal(transaction, transaction.journal.createdVersion)) {
      const createdVersion = path.basename(transaction.journal.createdVersion);
      disposeDirectory(transaction, transaction.journal.createdVersion, (target) => {
        const verified = assertVersionTree(target, createdVersion);
        if (verified.marker.transactionId !== transaction.journal.id) fail("created version ownership changed while rolling back");
      }, "created version");
    }
  }
  if (transaction.journal.stagedVersion) {
    if (transaction.journal.stagedVersion !== path.join(paths.versions, `.new-${transaction.journal.id}`)) fail("transaction staged version path is invalid");
    disposeDirectory(transaction, transaction.journal.stagedVersion, (target) => assertTransactionDirectory(target, transaction.journal.stagedVersion, transaction.journal.id), "version staging");
  }
  if (transaction.journal.operation === "install" && transaction.journal.previous.payload.type === "missing") {
    removeEmptyFirstInstallPayload(paths);
  }
  finishTransaction(paths, transaction);
}

function assertRollbackManagedIdentities(paths, transaction) {
  for (const [label, target] of [["install state", paths.state], ["current link", paths.current]]) {
    const key = target === paths.state ? "state" : "current";
    if (!capturedEquals(target, transaction.journal.previous[key]) && !(transaction.journal.expected?.[key] && capturedEquals(target, transaction.journal.expected[key]))) {
      fail(`${label} changed concurrently; refusing rollback`);
    }
  }
  if (transaction.journal.launcherBackup && lstatMaybe(transaction.journal.launcherBackup)) {
    if (!capturedEquals(transaction.journal.launcherBackup, transaction.journal.previous.launcher)) fail("launcher backup identity mismatch");
    if (!capturedEquals(paths.launcher, { type: "missing" })) fail("launcher changed concurrently; refusing rollback");
  } else if (!capturedEquals(paths.launcher, transaction.journal.previous.launcher) && !(transaction.journal.expected?.launcher && capturedEquals(paths.launcher, transaction.journal.expected.launcher))) {
    fail("launcher changed concurrently; refusing rollback");
  }
}

function cleanupCommitted(paths, transaction) {
  for (const change of transaction.journal.skillChanges) {
    assertSafeSkillChange(change, transaction.journal.id);
    if (change.staged) disposeDirectory(transaction, change.staged, (target) => assertTransactionDirectory(target, change.staged, transaction.journal.id), "Skill staging");
    if (change.backup && (existsSync(change.backup) || hasDisposal(transaction, change.backup))) {
      disposeDirectory(transaction, change.backup, (target) => assertOwnedSkillTarget(target, path.basename(change.target)), "Skill backup");
    }
  }
  if (transaction.journal.quarantine) {
    if (transaction.journal.quarantine !== path.join(paths.control, `payload-${transaction.journal.id}`)) fail("transaction quarantine path is invalid");
    if (existsSync(transaction.journal.quarantine) || hasDisposal(transaction, transaction.journal.quarantine)) {
      disposeDirectory(transaction, transaction.journal.quarantine, (target) => {
        const quarantinedPaths = {
          ...paths,
          payload: target,
          versions: path.join(target, "versions"),
          current: path.join(target, "current"),
          state: path.join(target, "install-state.json"),
        };
        assertManagedInstall(quarantinedPaths, false);
      }, "uninstalled payload");
    }
  }
  if (transaction.journal.operation === "install") {
    const currentVersion = transaction.journal.currentVersion;
    if (typeof currentVersion !== "string" || !STABLE_VERSION.test(currentVersion)) fail("committed install journal is missing its current version");
    pruneVersions(paths, currentVersion, transaction.journal.previousCurrentVersion, transaction);
  }
  finishTransaction(paths, transaction);
}

function assertTransactionDirectory(target, expected, transactionId) {
  if (path.dirname(target) !== path.dirname(expected) || (target !== expected && !path.basename(target).startsWith(`.openpage-trash-${transactionId}-`)) || !expected.includes(transactionId)) fail("transaction staging path is invalid");
  const stat = lstatMaybe(target);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) fail(`transaction staging path is unsafe: ${target}`);
}

function directoryIdentity(target) {
  const stat = lstatMaybe(target);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) fail(`disposal target is unsafe: ${target}`);
  return { device: String(stat.dev), inode: String(stat.ino) };
}

function sameDirectoryIdentity(target, identity) {
  const stat = lstatMaybe(target);
  return Boolean(stat?.isDirectory() && !stat.isSymbolicLink() && String(stat.dev) === identity?.device && String(stat.ino) === identity?.inode);
}

function hasDisposal(transaction, source) {
  return Boolean(transaction.journal.disposals?.some((entry) => entry.source === source && entry.state !== "deleted"));
}

function disposeDirectory(transaction, source, verifySource, label) {
  let disposal = transaction.journal.disposals?.find((entry) => entry.source === source);
  if (!disposal) {
    const index = transaction.journal.disposals?.length ?? 0;
    const trash = path.join(path.dirname(source), `.openpage-trash-${transaction.journal.id}-${index}`);
    disposal = { source, trash, label, state: "prepared", identity: null };
    transaction.journal.disposals ??= [];
    transaction.journal.disposals.push(disposal);
    saveJournal(transaction, transaction.journal.phase);
  }
  const expectedTrash = path.join(path.dirname(source), `.openpage-trash-${transaction.journal.id}-${transaction.journal.disposals.indexOf(disposal)}`);
  if (disposal.trash !== expectedTrash || disposal.label !== label || !["prepared", "renamed", "deleted"].includes(disposal.state)) fail("transaction disposal journal is invalid");
  if (disposal.state === "deleted") return;
  if (disposal.state === "prepared") {
    const sourceStat = lstatMaybe(source);
    const trashStat = lstatMaybe(disposal.trash);
    if (sourceStat && trashStat) fail(`both ${label} and its disposal trash exist`);
    if (sourceStat) {
      verifySource(source);
      renameDurable(source, disposal.trash);
    } else if (trashStat) {
      verifySource(disposal.trash);
    } else {
      disposal.state = "deleted";
      saveJournal(transaction, transaction.journal.phase);
      return;
    }
    disposal.identity = directoryIdentity(disposal.trash);
    disposal.state = "renamed";
    saveJournal(transaction, transaction.journal.phase);
  }
  if (!lstatMaybe(disposal.trash)) {
    disposal.state = "deleted";
    saveJournal(transaction, transaction.journal.phase);
    return;
  }
  if (!sameDirectoryIdentity(disposal.trash, disposal.identity)) fail(`${label} disposal trash changed concurrently; refusing deletion`);
  rmSync(disposal.trash, { recursive: true });
  disposal.state = "deleted";
  saveJournal(transaction, transaction.journal.phase);
}

function finishTransaction(paths, transaction) {
  if ((transaction.journal.disposals ?? []).some((entry) => entry.state !== "deleted")) fail("transaction has unfinished disposal work");
  const launcherBackup = path.join(transaction.directory, "page-link");
  if (lstatMaybe(launcherBackup)) {
    if (!capturedEquals(launcherBackup, transaction.journal.previous.launcher)) fail("launcher backup identity mismatch during cleanup");
    rmSync(launcherBackup, { force: true });
  }
  const leftovers = readdirSync(transaction.directory);
  if (leftovers.length !== 1 || leftovers[0] !== "journal.json") fail(`transaction directory contains unexpected paths: ${transaction.directory}`);
  retireTransaction(paths, transaction);
}

function retirementDocument(paths, transaction) {
  return {
    schemaVersion: 1,
    owner: OWNER_IDENTITY,
    id: transaction.journal.id,
    prefix: paths.prefix,
    source: transaction.directory,
    tombstone: path.join(paths.transactions, `.retired-${transaction.journal.id}`),
    state: "prepared",
    identity: null,
  };
}

function validateRetirement(paths, retirement) {
  if (!hasExactKeys(retirement, ["schemaVersion", "owner", "id", "prefix", "source", "tombstone", "state", "identity"]) ||
      !isOwnedMarker(retirement, { prefix: paths.prefix }) ||
      !/^[0-9]+-[1-9]\d*-[0-9a-f]{16}$/.test(retirement.id) ||
      retirement.source !== path.join(paths.transactions, retirement.id) ||
      retirement.tombstone !== path.join(paths.transactions, `.retired-${retirement.id}`) ||
      !["prepared", "renamed"].includes(retirement.state)) fail("transaction retirement record is invalid");
}

function unlinkDurable(target) {
  unlinkSync(target);
  fsyncDirectory(path.dirname(target));
}

function retireTransaction(paths, transaction) {
  if (existsSync(paths.retirement)) fail("another transaction retirement is active");
  const retirement = retirementDocument(paths, transaction);
  writeAtomic(paths.retirement, `${JSON.stringify(retirement)}\n`);
  completeRetirement(paths, retirement);
}

function recoverRetirement(paths) {
  if (!existsSync(paths.retirement)) return;
  const retirement = readJson(paths.retirement);
  validateRetirement(paths, retirement);
  completeRetirement(paths, retirement);
}

function completeRetirement(paths, retirement) {
  validateRetirement(paths, retirement);
  if (existsSync(paths.active)) {
    const active = readJson(paths.active);
    if (!isOwnedMarker(active, { transactionId: retirement.id })) fail("retiring transaction does not own the active record");
    unlinkDurable(paths.active);
  }
  const sourceStat = lstatMaybe(retirement.source);
  const tombstoneStat = lstatMaybe(retirement.tombstone);
  if (retirement.state === "prepared") {
    if (sourceStat && tombstoneStat) fail("transaction source and retirement tombstone both exist");
    if (sourceStat) {
      if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) fail("transaction retirement source is unsafe");
      const journal = readJson(path.join(retirement.source, "journal.json"));
      if (!isOwnedMarker(journal, { id: retirement.id, prefix: paths.prefix })) fail("transaction retirement journal identity mismatch");
      renameDurable(retirement.source, retirement.tombstone);
    } else if (tombstoneStat) {
      if (!tombstoneStat.isDirectory() || tombstoneStat.isSymbolicLink()) fail("transaction retirement tombstone is unsafe");
      const journal = readJson(path.join(retirement.tombstone, "journal.json"));
      if (!isOwnedMarker(journal, { id: retirement.id, prefix: paths.prefix })) fail("transaction retirement journal identity mismatch");
    } else {
      unlinkDurable(paths.retirement);
      return;
    }
    retirement.identity = directoryIdentity(retirement.tombstone);
    retirement.state = "renamed";
    writeAtomic(paths.retirement, `${JSON.stringify(retirement)}\n`);
  }
  if (!lstatMaybe(retirement.tombstone)) {
    unlinkDurable(paths.retirement);
    return;
  }
  if (!sameDirectoryIdentity(retirement.tombstone, retirement.identity)) fail("transaction retirement tombstone changed concurrently; refusing deletion");
  rmSync(retirement.tombstone, { recursive: true });
  fsyncDirectory(paths.transactions);
  unlinkDurable(paths.retirement);
}

function removeEmptyFirstInstallPayload(paths) {
  if (!existsSync(paths.payload)) return;
  const payloadEntries = readdirSync(paths.payload);
  if (payloadEntries.some((entry) => entry !== "versions")) fail(`first-install rollback found an unowned payload path: ${paths.payload}`);
  if (existsSync(paths.versions)) {
    if (readdirSync(paths.versions).length !== 0) fail(`first-install rollback found an unowned version path: ${paths.versions}`);
    rmdirSync(paths.versions);
  }
  if (readdirSync(paths.payload).length !== 0) fail(`first-install rollback cannot remove non-empty payload: ${paths.payload}`);
  rmdirSync(paths.payload);
}

function assertSafeSkillChange(change, transactionId) {
  const allowedTargets = new Set(skillRoots("all").flatMap((root) => SKILL_NAMES.map((name) => path.join(root, name))));
  if (!allowedTargets.has(change.target)) fail("transaction Skill target is invalid");
  const expectedBackup = path.join(path.dirname(change.target), `.${path.basename(change.target)}.backup-${transactionId}`);
  if (change.backup !== null && change.backup !== expectedBackup) fail("transaction Skill backup path is invalid");
  const expectedStaged = path.join(path.dirname(change.target), `.${path.basename(change.target)}.new-${transactionId}`);
  if (change.staged !== null && change.staged !== expectedStaged) fail("transaction Skill staging path is invalid");
}

function resolveLatestTag(temp) {
  const metadata = path.join(temp, "latest.json");
  curlTo(`${API_ORIGIN}/repos/${OWNER_IDENTITY.replace(/^github\.com\//u, "")}/releases/latest`, metadata, DISTRIBUTION_CONTRACT.latestMetadataMaxBytes);
  const release = readJson(metadata);
  if (release.draft || release.prerelease || typeof release.tag_name !== "string") fail("latest release metadata is not a stable release");
  return normalizeVersion(release.tag_name);
}

function downloadAssets(tag, skills, temp) {
  const base = `${DOWNLOAD_ORIGIN}/releases/download/${tag}`;
  const checksumFile = path.join(temp, CHECKSUMS_ASSET);
  curlTo(`${base}/${CHECKSUMS_ASSET}`, checksumFile, DOWNLOAD_LIMITS[CHECKSUMS_ASSET]);
  const checksums = parseChecksums(readFileSync(checksumFile, "utf8"));
  const names = [CLI_ASSET];
  if (skills !== "none") names.push(SKILLS_ASSET);
  const result = { checksums };
  for (const name of names) {
    const destination = path.join(temp, name);
    curlTo(`${base}/${name}`, destination, DOWNLOAD_LIMITS[name]);
    if (sha256(destination) !== checksums.get(name)) fail(`SHA-256 mismatch for ${name}`);
    result[name] = destination;
  }
  return result;
}

function validateArchive(archive, product, destination, temp) {
  const validator = `
    const { pathToFileURL } = await import("node:url");
    const policy = await import(pathToFileURL(process.argv[2]).href);
    await policy.verifyArchive({ archivePath: process.argv[3], product: process.argv[4], extractTo: process.argv[5] });
  `;
  run(process.execPath, ["--input-type=module", "--eval", validator, "openpage-installer-validator", path.join(temp, "archive-policy.mjs"), archive, product, destination]);
}

function cliPath(root) {
  return path.join(root, "package", "dist", "main.js");
}

function assertVersionTree(target, version, expectedAssetSha256) {
  const targetStat = lstatMaybe(target);
  if (!targetStat?.isDirectory() || targetStat.isSymbolicLink() || (targetStat.mode & 0o777) !== 0o755) fail(`managed version directory is missing or altered: ${target}`);
  const marker = readJson(path.join(target, ".openpage-owner.json"));
  if (!hasExactKeys(marker, ["schemaVersion", "owner", "version", "assetSha256", "manifestSha256", "transactionId"]) || !isOwnedMarker(marker, { version }) || !/^[0-9a-f]{64}$/.test(marker.assetSha256) || !/^[0-9a-f]{64}$/.test(marker.manifestSha256) || (expectedAssetSha256 !== undefined && marker.assetSha256 !== expectedAssetSha256)) fail(`managed version ownership mismatch: ${target}`);
  const manifestFile = path.join(target, "manifest.json");
  const manifestStat = lstatSync(manifestFile);
  const markerStat = lstatSync(path.join(target, ".openpage-owner.json"));
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || (manifestStat.mode & 0o777) !== 0o644 || !markerStat.isFile() || markerStat.isSymbolicLink() || (markerStat.mode & 0o777) !== 0o600) fail(`managed version metadata identity changed: ${target}`);
  if (sha256(manifestFile) !== marker.manifestSha256) fail(`managed version manifest was modified: ${target}`);
  const manifest = readJson(manifestFile);
  if (!hasExactKeys(manifest, ["schemaVersion", "product", "version", "entries"]) || manifest.schemaVersion !== ARCHIVE_SCHEMA_VERSION || manifest.product !== "cli" || manifest.version !== version || !Array.isArray(manifest.entries)) fail(`managed version manifest identity is invalid: ${target}`);
  const expectedPaths = new Set(["manifest.json", ...manifest.entries.map((entry) => entry.path)]);
  const actualPaths = [];
  function walk(directory, relative = "") {
    for (const name of readdirSync(directory)) {
      const childRelative = relative ? `${relative}/${name}` : name;
      if (childRelative === ".openpage-owner.json") continue;
      actualPaths.push(childRelative);
      const stat = lstatSync(path.join(directory, name));
      if (stat.isDirectory() && !stat.isSymbolicLink()) walk(path.join(directory, name), childRelative);
    }
  }
  walk(target);
  if (actualPaths.length !== expectedPaths.size || actualPaths.some((entry) => !expectedPaths.has(entry))) fail(`existing version tree contains missing or extra paths: ${target}`);
  const seen = new Set();
  for (const expected of manifest.entries) {
    if (typeof expected.path !== "string" || seen.has(expected.path)) fail(`managed version manifest contains an invalid path: ${target}`);
    seen.add(expected.path);
    const file = path.join(target, ...expected.path.split("/"));
    const stat = lstatSync(file);
    const type = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : stat.isSymbolicLink() ? "symlink" : "other";
    const expectedKeys = expected.type === "file" ? ["path", "type", "mode", "size", "sha256"] : expected.type === "directory" ? ["path", "type", "mode"] : expected.type === "symlink" ? ["path", "type", "target"] : [];
    if (expectedKeys.length === 0 || !hasExactKeys(expected, expectedKeys) || type !== expected.type || (type !== "symlink" && (!Number.isInteger(expected.mode) || (stat.mode & 0o777) !== expected.mode))) fail(`managed version entry differs from manifest: ${expected.path}`);
    if (type === "file" && (stat.size !== expected.size || sha256(file) !== expected.sha256)) fail(`managed version file differs from manifest: ${expected.path}`);
    if (type === "symlink" && readlinkSync(file) !== expected.target) fail(`managed version symlink differs from manifest: ${expected.path}`);
  }
  return { manifest, marker };
}

function assertInstalledVersion(target, source, manifest, version, assetSha256) {
  const verified = assertVersionTree(target, version, assetSha256);
  if (!readFileSync(path.join(target, "manifest.json")).equals(readFileSync(path.join(source, "manifest.json"))) || verified.marker.manifestSha256 !== sha256(path.join(source, "manifest.json"))) fail(`existing version manifest differs from release: ${target}`);
}

function executeCli(script, args, environment = process.env) {
  return run(process.execPath, [script, ...args], { env: environment });
}

const SAFE_CONFIG_CLI_MESSAGES = Object.freeze({
  INVALID_API_URL: "API URL must be an HTTP or HTTPS origin without credentials, path, query, or fragment.",
  CONFIG_INVALID: "The CLI config is invalid.",
  CONFIG_IO_ERROR: "The CLI config could not be read or updated.",
  USAGE_ERROR: "The CLI rejected the configuration command.",
});

function parseCliError(output) {
  let document;
  try { document = JSON.parse(output); } catch { return null; }
  const code = document?.ok === false && typeof document?.error?.code === "string"
    ? document.error.code
    : null;
  if (code === null || !/^[A-Z][A-Z0-9_]{0,63}$/u.test(code)) return null;
  const message = SAFE_CONFIG_CLI_MESSAGES[code] ?? "The CLI rejected the configuration operation.";
  const requestId = document?.error?.details?.requestId;
  return {
    code,
    message,
    requestId: typeof requestId === "string" && /^[A-Za-z0-9._:-]{1,128}$/u.test(requestId)
      ? requestId
      : null,
  };
}

function executeConfigCli(script, args, environment, operation) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    stdio: "pipe",
    env: environment,
  });
  if (result.error) fail(`${operation} failed`);
  if (result.status !== 0) {
    const error = parseCliError(result.stdout ?? "");
    if (error === null) fail(`${operation} failed`);
    fail(`${operation} failed: ${error.code}: ${error.message}${error.requestId === null ? "" : ` Request ID: ${error.requestId}`}`);
  }
  return parseCliJson(result.stdout ?? "", operation);
}

function parseCliJson(output, operation) {
  let document;
  try { document = JSON.parse(output); } catch { fail(`${operation} did not return one JSON document`); }
  if (document?.ok !== true) fail(`${operation} returned ok=false`);
  return document.data;
}

function validateApiUrl(script, apiUrl, temp) {
  const isolatedHome = path.join(temp, "config-validation-home");
  const isolatedConfig = path.join(temp, "config-validation-xdg", "config");
  const isolatedData = path.join(temp, "config-validation-xdg", "data");
  const isolatedCache = path.join(temp, "config-validation-xdg", "cache");
  const isolatedState = path.join(temp, "config-validation-xdg", "state");
  mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
  const environment = {
    ...process.env,
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    XDG_CONFIG_HOME: isolatedConfig,
    XDG_DATA_HOME: isolatedData,
    XDG_CACHE_HOME: isolatedCache,
    XDG_STATE_HOME: isolatedState,
    APPDATA: isolatedConfig,
    LOCALAPPDATA: isolatedData,
  };
  delete environment.PAGE_API_URL;
  const set = executeConfigCli(script, ["config", "set", "api-url", apiUrl, "--json"], environment, "config set preflight");
  const get = executeConfigCli(script, ["config", "get", "api-url", "--json"], environment, "config get preflight");
  if (get.source !== "user" || get.value !== set.value) fail("API URL preflight did not persist the normalized value");
  return set.value;
}

function currentStoredConfig(script) {
  const environment = { ...process.env }; delete environment.PAGE_API_URL;
  const data = executeConfigCli(script, ["config", "list", "--json"], environment, "config list");
  return data?.values?.["api-url"]?.stored ?? null;
}

function setConfig(script, value) {
  const environment = { ...process.env }; delete environment.PAGE_API_URL;
  if (value === null) executeConfigCli(script, ["config", "unset", "api-url", "--json"], environment, "config unset");
  else executeConfigCli(script, ["config", "set", "api-url", value, "--json"], environment, "config set");
}

function restoreConfig(config, script) {
  if (!script || !existsSync(script)) fail("cannot recover config without an owned CLI");
  const current = currentStoredConfig(script);
  if (current !== config.after && current !== config.before) fail("stored API URL changed concurrently; refusing to overwrite it");
  if (current !== config.before) setConfig(script, config.before);
}

function skillRoots(selection) {
  const roots = [];
  if (selection === "codex" || selection === "all") {
    const codexHome = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
    if (!path.isAbsolute(codexHome)) fail("CODEX_HOME must be an absolute path");
    roots.push(path.join(codexHome, "skills"));
  }
  if (selection === "claude" || selection === "all") roots.push(path.join(os.homedir(), ".claude", "skills"));
  return roots;
}

function installSkills(extractedRoot, selection, version, assetHash, transaction) {
  const roots = skillRoots(selection);
  assertSelectedSkillTargets(selection);
  for (const root of roots) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const name of SKILL_NAMES) {
      const source = path.join(extractedRoot, name);
      const target = path.join(root, name);
      const staged = path.join(root, `.${name}.new-${transaction.journal.id}`);
      const change = { target, staged, backup: null, created: lstatMaybe(target) === undefined };
      transaction.journal.skillChanges.push(change);
      saveJournal(transaction, transaction.journal.phase);
      copyTree(source, staged);
      writeAtomic(path.join(staged, ".openpage-owner.json"), `${JSON.stringify({ schemaVersion: 1, owner: OWNER_IDENTITY, skill: name, version, assetSha256: assetHash, skillFileSha256: sha256(path.join(staged, "SKILL.md")) })}\n`);
      if (lstatMaybe(target)) {
        change.backup = path.join(root, `.${name}.backup-${transaction.journal.id}`);
        saveJournal(transaction, transaction.journal.phase);
        renameDurable(target, change.backup);
      }
      renameDurable(staged, target);
      assertOwnedSkillTarget(target, name);
    }
  }
}

function assertSelectedSkillTargets(selection) {
  for (const root of skillRoots(selection)) for (const name of SKILL_NAMES) {
    const target = path.join(root, name);
    if (lstatMaybe(target)) assertOwnedSkillTarget(target, name);
  }
}

function assertOwnedSkillTarget(target, name) {
  const stat = lstatMaybe(target);
  const markerFile = path.join(target, ".openpage-owner.json");
  if (!stat?.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o755 || !existsSync(markerFile)) fail(`foreign Skill target: ${target}`);
  const marker = readJson(markerFile);
  if (!hasExactKeys(marker, ["schemaVersion", "owner", "skill", "version", "assetSha256", "skillFileSha256"]) || !isOwnedMarker(marker, { skill: name }) || !/^[0-9a-f]{64}$/.test(marker.assetSha256) || !/^[0-9a-f]{64}$/.test(marker.skillFileSha256)) fail(`foreign Skill target: ${target}`);
  const entries = readdirSync(target).sort();
  if (entries.length !== 2 || entries[0] !== ".openpage-owner.json" || entries[1] !== "SKILL.md") fail(`Skill target contains unowned or missing files: ${target}`);
  const skillFile = path.join(target, "SKILL.md");
  const skillStat = lstatSync(skillFile);
  const markerStat = lstatSync(markerFile);
  if (!skillStat.isFile() || skillStat.isSymbolicLink() || (skillStat.mode & 0o777) !== 0o644 || sha256(skillFile) !== marker.skillFileSha256 || !markerStat.isFile() || markerStat.isSymbolicLink() || (markerStat.mode & 0o777) !== 0o600) fail(`Skill target identity changed: ${target}`);
  return marker;
}

function uninstallSkills(selection, transaction) {
  const roots = skillRoots(selection);
  for (const root of roots) for (const name of SKILL_NAMES) {
    const target = path.join(root, name);
    if (lstatMaybe(target)) assertOwnedSkillTarget(target, name);
  }
  for (const root of roots) for (const name of SKILL_NAMES) {
    const target = path.join(root, name);
    if (!lstatMaybe(target)) continue;
    assertOwnedSkillTarget(target, name);
    const backup = path.join(root, `.${name}.backup-${transaction.journal.id}`);
    transaction.journal.skillChanges.push({ target, staged: null, backup, created: false });
    saveJournal(transaction, transaction.journal.phase);
    renameDurable(target, backup);
  }
}

function copyTree(source, destination) {
  const stat = lstatSync(source);
  if (stat.isSymbolicLink()) { symlinkSync(readlinkSync(source), destination); return; }
  if (stat.isDirectory()) {
    mkdirSync(destination, { mode: stat.mode & 0o777 });
    for (const entry of readdirSync(source)) copyTree(path.join(source, entry), path.join(destination, entry));
    return;
  }
  copyFileSync(source, destination); chmodSync(destination, stat.mode & 0o777);
}

function assertLauncher(paths) {
  const stat = lstatMaybe(paths.launcher);
  if (!stat) return false;
  if (!stat.isSymbolicLink() || readlinkSync(paths.launcher) !== LINK_TARGET) fail(`foreign page launcher: ${paths.launcher}`);
  return true;
}

function assertManagedInstall(paths, validateLauncher = true) {
  const payloadStat = lstatMaybe(paths.payload);
  if (!payloadStat?.isDirectory() || payloadStat.isSymbolicLink() || (payloadStat.mode & 0o777) !== 0o755) fail(`managed payload directory is missing or altered: ${paths.payload}`);
  const versionsStat = lstatMaybe(paths.versions);
  if (!versionsStat?.isDirectory() || versionsStat.isSymbolicLink() || (versionsStat.mode & 0o777) !== 0o755) fail(`managed versions directory is missing or altered: ${paths.versions}`);
  const stateStat = lstatMaybe(paths.state);
  if (!stateStat?.isFile() || stateStat.isSymbolicLink() || (stateStat.mode & 0o777) !== 0o600) fail(`managed state file is missing or altered: ${paths.state}`);
  const state = readJson(paths.state);
  if (!hasExactKeys(state, ["schemaVersion", "owner", "canonicalPrefix", "currentVersion", "cliAssetSha256", "installerVersion"]) || !isOwnedMarker(state, { canonicalPrefix: paths.prefix }) || !STABLE_VERSION.test(state.currentVersion) || !/^[0-9a-f]{64}$/.test(state.cliAssetSha256)) fail(`installed state ownership mismatch at ${paths.payload}`);
  const payloadEntries = readdirSync(paths.payload).sort();
  if (payloadEntries.length !== 3 || payloadEntries[0] !== "current" || payloadEntries[1] !== "install-state.json" || payloadEntries[2] !== "versions") fail(`managed payload contains unowned or missing paths: ${paths.payload}`);
  const currentStat = lstatMaybe(paths.current);
  const expectedCurrent = `versions/${state.currentVersion}`;
  if (!currentStat?.isSymbolicLink() || readlinkSync(paths.current) !== expectedCurrent) fail(`managed current link is missing or altered: ${paths.current}`);
  const versionNames = readdirSync(paths.versions);
  if (versionNames.length === 0) fail(`managed versions directory is empty: ${paths.versions}`);
  for (const installedVersion of versionNames) {
    if (!STABLE_VERSION.test(installedVersion)) fail(`managed versions directory contains an unowned path: ${installedVersion}`);
    assertVersionTree(path.join(paths.versions, installedVersion), installedVersion, installedVersion === state.currentVersion ? state.cliAssetSha256 : undefined);
  }
  if (validateLauncher && !assertLauncher(paths)) fail(`managed page launcher is missing: ${paths.launcher}`);
  return state;
}

function installUnlocked(options, paths, temp) {
  const tag = options.version === "latest" ? resolveLatestTag(temp) : normalizeVersion(options.version);
  const version = tag.slice(1);
  const assets = downloadAssets(tag, options.skills, temp);
  const cliExtract = path.join(temp, "cli");
  validateArchive(assets[CLI_ASSET], "cli", cliExtract, temp);
  const cliRoot = path.join(cliExtract, CLI_ARCHIVE_ROOT);
  const manifest = readJson(path.join(cliRoot, "manifest.json"));
  if (manifest.version !== version) fail(`CLI archive version ${manifest.version} does not match ${version}`);
  const stagedCli = cliPath(cliRoot);
  if (executeCli(stagedCli, ["--version"]).trim() !== version) fail("staged page --version does not match the release");
  executeCli(stagedCli, ["--help"]);
  const normalizedApiUrl = options.apiUrl === undefined ? undefined : validateApiUrl(stagedCli, options.apiUrl, temp);
  let skillsRoot;
  if (options.skills !== "none") {
    const skillsExtract = path.join(temp, "skills");
    validateArchive(assets[SKILLS_ASSET], "skills", skillsExtract, temp);
    skillsRoot = path.join(skillsExtract, SKILLS_ARCHIVE_ROOT);
    const skillsManifest = readJson(path.join(skillsRoot, "manifest.json"));
    if (skillsManifest.version !== version) fail("Skills archive version does not match the release");
    for (const name of SKILL_NAMES) if (!existsSync(path.join(skillsRoot, name, "SKILL.md"))) fail(`Skills archive is missing ${name}`);
  }
  if (existsSync(paths.payload)) {
    assertManagedInstall(paths);
  } else if (lstatMaybe(paths.payload) || lstatMaybe(paths.launcher)) fail("foreign path occupies an Openpage install target");
  const targetVersion = path.join(paths.versions, version);
  if (existsSync(targetVersion)) {
    assertInstalledVersion(targetVersion, cliRoot, manifest, version, assets.checksums.get(CLI_ASSET));
  }
  assertSelectedSkillTargets(options.skills);
  const transaction = beginTransaction(paths, "install");
  try {
    mkdirSync(paths.versions, { recursive: true, mode: 0o755 });
    if (!existsSync(targetVersion)) {
      const stagedVersion = path.join(paths.versions, `.new-${transaction.journal.id}`);
      transaction.journal.stagedVersion = stagedVersion;
      transaction.journal.createdVersion = targetVersion;
      saveJournal(transaction, transaction.journal.phase);
      copyTree(cliRoot, stagedVersion);
      writeAtomic(path.join(stagedVersion, ".openpage-owner.json"), `${JSON.stringify({ schemaVersion: 1, owner: OWNER_IDENTITY, version, assetSha256: assets.checksums.get(CLI_ASSET), manifestSha256: sha256(path.join(stagedVersion, "manifest.json")), transactionId: transaction.journal.id })}\n`);
      renameDurable(stagedVersion, targetVersion);
    }
    saveJournal(transaction, "payload-installed");
    const nextCurrent = `${paths.current}.next-${transaction.journal.id}`;
    transaction.journal.expected.current = { type: "symlink", target: `versions/${version}` };
    saveJournal(transaction, transaction.journal.phase);
    symlinkSync(`versions/${version}`, nextCurrent);
    renameDurable(nextCurrent, paths.current);
    mkdirSync(path.dirname(paths.launcher), { recursive: true, mode: 0o755 });
    if (!assertLauncher(paths)) {
      const nextLauncher = `${paths.launcher}.next-${transaction.journal.id}`;
      transaction.journal.expected.launcher = { type: "symlink", target: LINK_TARGET };
      saveJournal(transaction, transaction.journal.phase);
      symlinkSync(LINK_TARGET, nextLauncher);
      renameDurable(nextLauncher, paths.launcher);
    }
    saveJournal(transaction, "links-switched");
    const stateBytes = `${JSON.stringify({ schemaVersion: 1, owner: OWNER_IDENTITY, canonicalPrefix: paths.prefix, currentVersion: version, cliAssetSha256: assets.checksums.get(CLI_ASSET), installerVersion: INSTALLER_VERSION })}\n`;
    transaction.journal.expected.state = { type: "file", bytes: Buffer.from(stateBytes).toString("base64"), sha256: createHash("sha256").update(stateBytes).digest("hex") };
    saveJournal(transaction, transaction.journal.phase);
    writeAtomic(paths.state, stateBytes);
    saveJournal(transaction, "state-written");
    if (skillsRoot) installSkills(skillsRoot, options.skills, version, assets.checksums.get(SKILLS_ASSET), transaction);
    if (normalizedApiUrl !== undefined) {
      const before = currentStoredConfig(stagedCli);
      transaction.journal.config = { before, after: normalizedApiUrl };
      saveJournal(transaction, transaction.journal.phase);
      setConfig(stagedCli, normalizedApiUrl);
      if (currentStoredConfig(stagedCli) !== normalizedApiUrl) fail("API URL verification failed");
    }
    saveJournal(transaction, "side-effects-written");
    if (executeCli(cliPath(targetVersion), ["--version"]).trim() !== version) fail("installed page verification failed");
    transaction.journal.currentVersion = version;
    saveJournal(transaction, "committed");
    cleanupCommitted(paths, transaction);
    process.stdout.write(`Openpage page ${version} installed at ${paths.launcher}\n`);
    if (!(process.env.PATH ?? "").split(path.delimiter).includes(path.dirname(paths.launcher))) process.stdout.write(`Add ${path.dirname(paths.launcher)} to PATH.\n`);
  } catch (error) {
    if (transaction.journal.phase !== "committed") rollbackTransaction(paths, transaction);
    throw error;
  }
}

function install(options, paths, temp) {
  createControl(paths);
  acquireLock(paths);
  try {
    recover(paths);
    installUnlocked(options, paths, temp);
  } finally {
    releaseLock(paths);
  }
}

function pruneVersions(paths, currentVersion, previousCurrentVersion, transaction) {
  if (!existsSync(paths.versions)) return;
  for (const disposal of transaction.journal.disposals ?? []) {
    if (disposal.label !== "pruned version" || disposal.state === "deleted") continue;
    if (path.dirname(disposal.source) !== paths.versions) fail("pruned version disposal path is invalid");
    const version = path.basename(disposal.source);
    if (!STABLE_VERSION.test(version)) fail("pruned version disposal identity is invalid");
    disposeDirectory(transaction, disposal.source, (candidate) => assertVersionTree(candidate, version), "pruned version");
  }
  const owned = readdirSync(paths.versions).filter((name) => {
    const marker = path.join(paths.versions, name, ".openpage-owner.json");
    return existsSync(marker) && isOwnedMarker(readJson(marker), { version: name });
  });
  const keep = new Set([currentVersion]);
  if (typeof previousCurrentVersion === "string" && owned.includes(previousCurrentVersion)) keep.add(previousCurrentVersion);
  for (const version of owned) if (!keep.has(version)) {
    assertVersionTree(path.join(paths.versions, version), version);
    const target = path.join(paths.versions, version);
    disposeDirectory(transaction, target, (candidate) => assertVersionTree(candidate, version), "pruned version");
  }
}

function uninstallUnlocked(options, paths) {
  if (!existsSync(paths.payload) || !existsSync(paths.state)) fail(`Openpage is not installed at ${paths.prefix}`);
  assertManagedInstall(paths);
  const currentCli = path.join(paths.payload, "current", "package", "dist", "main.js");
  if (!existsSync(currentCli)) fail("installed CLI is missing");
  assertSelectedSkillTargets(options.skills);
  const transaction = beginTransaction(paths, "uninstall");
  try {
    if (options.purgeConfig) {
      const before = currentStoredConfig(currentCli);
      transaction.journal.config = { before, after: null };
      saveJournal(transaction, transaction.journal.phase);
      setConfig(currentCli, null);
    }
    uninstallSkills(options.skills, transaction);
    const quarantine = path.join(paths.control, `payload-${transaction.journal.id}`);
    transaction.journal.quarantine = quarantine;
    transaction.journal.expected.state = { type: "missing" };
    transaction.journal.expected.current = { type: "missing" };
    saveJournal(transaction, transaction.journal.phase);
    renameDurable(paths.payload, quarantine);
    const launcherBackup = path.join(transaction.directory, "page-link");
    transaction.journal.launcherBackup = launcherBackup;
    transaction.journal.expected.launcher = { type: "missing" };
    saveJournal(transaction, transaction.journal.phase);
    renameDurable(paths.launcher, launcherBackup);
    saveJournal(transaction, "side-effects-written");
    saveJournal(transaction, "committed");
    cleanupCommitted(paths, transaction);
    process.stdout.write(`Openpage page removed from ${paths.prefix}; config ${options.purgeConfig ? "was purged" : "was preserved"}.\n`);
  } catch (error) {
    if (transaction.journal.phase !== "committed") {
      rollbackTransaction(paths, transaction);
    }
    throw error;
  }
}

function uninstall(options, paths) {
  if (!assertOwnedControl(paths)) fail(`Openpage is not installed at ${paths.prefix}`);
  acquireLock(paths);
  let succeeded = false;
  try {
    recover(paths);
    uninstallUnlocked(options, paths);
    succeeded = true;
  } finally {
    releaseLock(paths);
  }
  if (succeeded) removeEmptyControl(paths);
}

function openTty() {
  try {
    const input = openSync("/dev/tty", "r");
    const output = openSync("/dev/tty", "w");
    return { input, output };
  } catch { fail("interactive mode requires a readable and writable /dev/tty"); }
}

function ask(tty, prompt, defaultValue = "") {
  writeFileSync(tty.output, `${prompt}${defaultValue ? ` [${defaultValue}]` : ""}: `);
  const bytes = [];
  const buffer = Buffer.alloc(1);
  while (true) {
    const count = requireRead(tty.input, buffer);
    if (count === 0 || buffer[0] === 10) break;
    if (buffer[0] !== 13) bytes.push(buffer[0]);
  }
  const value = Buffer.from(bytes).toString("utf8").trim();
  return value || defaultValue;
}

function requireRead(descriptor, buffer) {
  return readSync(descriptor, buffer, 0, 1, null);
}

async function promptOptions(options) {
  const tty = openTty();
  try {
    if (options.prefix === undefined) options.prefix = ask(tty, "Install prefix", path.join(os.homedir(), ".local"));
    if (!options.uninstall && options.apiUrl === undefined) {
      const value = ask(tty, "Management API URL (blank keeps current setting)");
      if (value) options.apiUrl = value;
    }
    if (options.skills === undefined) options.skills = ask(tty, "Skills (none, codex, claude, all)", "none");
    if (!["none", "codex", "claude", "all"].includes(options.skills)) fail("invalid Skills selection");
    writeFileSync(tty.output, `\nOpenpage ${options.uninstall ? "uninstall" : "install"} summary\n  Version: ${options.uninstall ? "installed" : options.version}\n  Prefix: ${options.prefix}\n  API config: ${options.purgeConfig ? "purge" : options.apiUrl === undefined ? "unchanged" : options.apiUrl}\n  Skills: ${options.skills}\n`);
    if (!options.yes) {
      const confirmed = ask(tty, "Continue? (y/N)", "n").toLowerCase();
      if (confirmed !== "y" && confirmed !== "yes") fail("cancelled");
    }
  } finally { closeSync(tty.input); closeSync(tty.output); }
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) { process.stdout.write(usage()); return; }
  const interactive = options.mode === "interactive" || (options.mode === undefined && process.stdin.isTTY === true && process.stdout.isTTY === true);
  if (interactive) await promptOptions(options);
  if (options.prefix === undefined) options.prefix = path.join(os.homedir(), ".local");
  if (options.skills === undefined) options.skills = "none";
  const prefix = normalizePrefix(options.prefix);
  const paths = makePaths(prefix);
  const temp = process.env.OPENPAGE_INSTALLER_TEMP;
  if (!temp || !path.isAbsolute(temp)) fail("installer temporary directory is unavailable");
  if (options.uninstall) uninstall(options, paths);
  else install(options, paths, temp);
}

main().catch((error) => {
  process.stderr.write(`Openpage installer: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
__OPENPAGE_RUNTIME_END__
cat > "$installer_tmp/distribution-contract.mjs" <<'__OPENPAGE_DISTRIBUTION_CONTRACT_END__'
@OPENPAGE_DISTRIBUTION_CONTRACT_SOURCE@
__OPENPAGE_DISTRIBUTION_CONTRACT_END__
cat > "$installer_tmp/archive-policy.mjs" <<'__OPENPAGE_ARCHIVE_POLICY_END__'
@OPENPAGE_ARCHIVE_POLICY_SOURCE@
__OPENPAGE_ARCHIVE_POLICY_END__

set +e
OPENPAGE_INSTALLER_TEMP="$installer_tmp" node "$installer_tmp/runtime.mjs" "$@"
runtime_status=$?
set -e
cleanup
trap - EXIT HUP INT TERM
if [ "$runtime_status" -ge 129 ] && [ "$runtime_status" -le 192 ]; then
  runtime_signal=$((runtime_status - 128))
  kill -s "$runtime_signal" "$$"
fi
exit "$runtime_status"
