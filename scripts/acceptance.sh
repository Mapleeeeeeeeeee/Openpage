#!/usr/bin/env bash
set -euo pipefail

workspace_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$workspace_directory/scripts/lib/process-cleanup.sh"
temporary_directory="$(mktemp -d)"
data_directory="$temporary_directory/data"
fixture_directory="$temporary_directory/fixtures"
server_log="$temporary_directory/server.log"
server_ready_file="$temporary_directory/server-ready.json"
server_pid=""

cleanup() {
  terminate_process_bounded "$server_pid" 50 0.1
  rm -rf "$temporary_directory" || true
}
trap cleanup EXIT INT TERM

fail() {
  echo "Acceptance failed: $1" >&2
  if [[ -f "$server_log" ]]; then
    echo "Server log:" >&2
    sed -n '1,200p' "$server_log" >&2
  fi
  exit 1
}

json_value() {
  node - "$1" "$2" <<'NODE'
const fs = require("node:fs");
const [filename, propertyPath] = process.argv.slice(2);
const document = JSON.parse(fs.readFileSync(filename, "utf8"));
let value = document;
for (const segment of propertyPath.split(".")) {
  value = value[Number.isNaN(Number(segment)) ? segment : Number(segment)];
}
if (value === undefined || value === null) {
  process.exit(1);
}
process.stdout.write(String(value));
NODE
}

map_artifact_url() {
  node - "$1" "$2" <<'NODE'
const [publicUrl, actualOrigin] = process.argv.slice(2);
const parsed = new URL(publicUrl);
process.stdout.write(new URL(`${parsed.pathname}${parsed.search}${parsed.hash}`, actualOrigin).toString());
NODE
}

assert_json() {
  node - "$1" "$2" "$3" <<'NODE'
const fs = require("node:fs");
const [filename, expression, failureMessage] = process.argv.slice(2);
const document = JSON.parse(fs.readFileSync(filename, "utf8"));
const matches = Function("document", `return (${expression});`)(document);
if (!matches) {
  console.error(`Acceptance failed: ${failureMessage}`);
  process.exit(1);
}
NODE
}

assert_status() {
  local actual_status="$1"
  local expected_status="$2"
  local operation="$3"
  [[ "$actual_status" == "$expected_status" ]] || fail "$operation returned HTTP $actual_status, expected $expected_status"
}

assert_contains() {
  local filename="$1"
  local marker="$2"
  local operation="$3"
  grep -Fq "$marker" "$filename" || fail "$operation did not contain '$marker'"
}

assert_finite_retention() {
  local filename="$1"
  local expected_days="$2"
  local operation="$3"
  node - "$filename" "$expected_days" "$operation" <<'NODE'
const fs = require("node:fs");
const [filename, expectedDaysText, operation] = process.argv.slice(2);
const document = JSON.parse(fs.readFileSync(filename, "utf8"));
const expectedDays = Number(expectedDaysText);
const retentionKeys = Object.keys(document.retention ?? {}).sort().join(",");
const lifecycleKeys = Object.keys(document.lifecycle ?? {}).sort().join(",");
const lastActivityAt = Date.parse(document.lifecycle?.lastActivityAt);
const expiresAt = Date.parse(document.lifecycle?.expiresAt);
const expectedDuration = expectedDays * 24 * 60 * 60 * 1000;
const matches =
  retentionKeys === "days,mode" &&
  document.retention.mode === "finite" &&
  document.retention.days === expectedDays &&
  lifecycleKeys === "expiresAt,lastActivityAt,status" &&
  document.lifecycle.status === "active" &&
  Number.isFinite(lastActivityAt) &&
  Number.isFinite(expiresAt) &&
  expiresAt - lastActivityAt === expectedDuration;
if (!matches) {
  console.error(`Acceptance failed: ${operation} did not return exact finite ${expectedDays}-day retention and active lifecycle`);
  process.exit(1);
}
NODE
}

assert_forever_retention() {
  local filename="$1"
  local operation="$2"
  assert_json "$filename" \
    'Object.keys(document.retention).sort().join(",") === "mode" && document.retention.mode === "forever" && Object.keys(document.lifecycle).sort().join(",") === "expiresAt,lastActivityAt,status" && document.lifecycle.status === "active" && document.lifecycle.expiresAt === null && Number.isFinite(Date.parse(document.lifecycle.lastActivityAt))' \
    "$operation did not return exact forever retention and active lifecycle"
}

assert_activity_advanced() {
  local before_filename="$1"
  local after_filename="$2"
  local expected_days="$3"
  node - "$before_filename" "$after_filename" "$expected_days" <<'NODE'
const fs = require("node:fs");
const [beforeFilename, afterFilename, expectedDaysText] = process.argv.slice(2);
const before = JSON.parse(fs.readFileSync(beforeFilename, "utf8"));
const after = JSON.parse(fs.readFileSync(afterFilename, "utf8"));
const beforeActivity = Date.parse(before.lifecycle.lastActivityAt);
const afterActivity = Date.parse(after.lifecycle.lastActivityAt);
const afterExpiry = Date.parse(after.lifecycle.expiresAt);
const expectedDuration = Number(expectedDaysText) * 24 * 60 * 60 * 1000;
if (
  after.lifecycle.status !== "active" ||
  afterActivity <= beforeActivity ||
  afterExpiry - afterActivity !== expectedDuration
) {
  console.error("Acceptance failed: successful artifact HEAD did not advance activity and recalculate expiry");
  process.exit(1);
}
NODE
}

mkdir -p "$fixture_directory"
printf '%s\n' '<!doctype html><p>acceptance-v1</p>' > "$fixture_directory/version-1.html"
escape_filename="acceptance-escape-$$.html"

FIXTURE_DIRECTORY="$fixture_directory" ESCAPE_FILENAME="$escape_filename" node --input-type=module <<'NODE'
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

function crc32(input) {
  let crc = 0xffff_ffff;
  for (const byte of input) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb8_8320 : 0);
    }
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

function createZip(entries) {
  const localRecords = [];
  const centralRecords = [];
  let localOffset = 0;
  for (const entry of entries) {
    const filename = Buffer.from(entry.name, "utf8");
    const uncompressed = Buffer.from(entry.content, "utf8");
    const compressed = deflateRawSync(uncompressed);
    const checksum = crc32(uncompressed);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x0403_4b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(filename.length, 26);
    const localRecord = Buffer.concat([localHeader, filename, compressed]);
    localRecords.push(localRecord);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x0201_4b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(filename.length, 28);
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);
    centralRecords.push(Buffer.concat([centralHeader, filename]));
    localOffset += localRecord.length;
  }
  const centralDirectory = Buffer.concat(centralRecords);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x0605_4b50, 0);
  endRecord.writeUInt16LE(entries.length, 8);
  endRecord.writeUInt16LE(entries.length, 10);
  endRecord.writeUInt32LE(centralDirectory.length, 12);
  endRecord.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localRecords, centralDirectory, endRecord]);
}

const fixtureDirectory = process.env.FIXTURE_DIRECTORY;
const escapeFilename = process.env.ESCAPE_FILENAME;
writeFileSync(
  join(fixtureDirectory, "version-2.zip"),
  createZip([
    {
      name: "index.html",
      content: '<!doctype html><p>acceptance-v2</p><img src="assets/logo.svg">',
    },
    {
      name: "assets/logo.svg",
      content: '<svg xmlns="http://www.w3.org/2000/svg"><text>acceptance-logo</text></svg>',
    },
  ]),
);
writeFileSync(
  join(fixtureDirectory, "unsafe.zip"),
  createZip([
    { name: "index.html", content: "safe entry" },
    { name: `../${escapeFilename}`, content: "must not escape" },
  ]),
);
NODE

(
  cd "$workspace_directory"
  exec env \
    NODE_ENV=production \
    APP_DATA_DIR="$data_directory" \
    MANAGEMENT_HOST=127.0.0.1 \
    MANAGEMENT_PUBLIC_URL="http://management.example.test:3000" \
    ARTIFACT_HOST=127.0.0.1 \
    ARTIFACT_PUBLIC_BASE_URL="http://artifacts.example.test:3001" \
    ACCEPTANCE_READY_FILE="$server_ready_file" \
    node --experimental-strip-types scripts/acceptance-server.ts
) >"$server_log" 2>&1 &
server_pid=$!

is_ready=false
for _attempt in $(seq 1 100); do
  if [[ -f "$server_ready_file" ]]; then
    is_ready=true
    break
  fi
  if ! kill -0 "$server_pid" 2>/dev/null; then
    fail "acceptance server exited before publishing its listener addresses"
  fi
  sleep 0.1
done
[[ "$is_ready" == true ]] || fail "acceptance server did not publish its listener addresses"
management_base_url="$(json_value "$server_ready_file" managementOrigin)"
artifact_origin="$(json_value "$server_ready_file" artifactOrigin)"
artifact_public_base_url="$(json_value "$server_ready_file" artifactPublicBaseUrl)"
curl -fsS "$management_base_url/health" >/dev/null || fail "health endpoint did not become ready"

create_body="$temporary_directory/create.json"
create_status="$(curl -sS -o "$create_body" -w '%{http_code}' \
  -F 'name=Acceptance site' \
  -F 'slug=acceptance-site' \
  -F "artifact=@$fixture_directory/version-1.html;type=text/html" \
  "$management_base_url/api/sites")"
assert_status "$create_status" 201 "create HTML site"
site_id="$(json_value "$create_body" id)"
initial_deployment_id="$(json_value "$create_body" activeDeploymentId)"
version_one_id="$(json_value "$create_body" deployments.0.id)"
artifact_url="$(json_value "$create_body" artifactUrl)"
[[ "$artifact_url" == "$artifact_public_base_url/s/acceptance-site/" ]] || fail "create response did not preserve the configured public artifact URL"
artifact_request_url="$(map_artifact_url "$artifact_url" "$artifact_origin")"
assert_json "$create_body" 'document.deployments.length === 1 && document.deployments[0].versionNumber === 1 && document.deployments[0].isActive === true' "create response did not contain active version 1"
assert_finite_retention "$create_body" 14 "create site"

retention_365_body="$temporary_directory/retention-365.json"
retention_365_status="$(curl -sS -o "$retention_365_body" -w '%{http_code}' \
  -X PATCH \
  -H 'content-type: application/json' \
  --data-binary '{"mode":"finite","days":365}' \
  "$management_base_url/api/sites/$site_id/retention")"
assert_status "$retention_365_status" 200 "set 365-day retention"
assert_finite_retention "$retention_365_body" 365 "set 365-day retention"

retention_1_body="$temporary_directory/retention-1.json"
retention_1_status="$(curl -sS -o "$retention_1_body" -w '%{http_code}' \
  -X PATCH \
  -H 'content-type: application/json' \
  --data-binary '{"mode":"finite","days":1}' \
  "$management_base_url/api/sites/$site_id/retention")"
assert_status "$retention_1_status" 200 "set 1-day retention"
assert_finite_retention "$retention_1_body" 1 "set 1-day retention"

artifact_head_status="$(curl -sS -o /dev/null -w '%{http_code}' -I "$artifact_request_url")"
assert_status "$artifact_head_status" 200 "HEAD version 1 artifact"
after_access_body="$temporary_directory/after-artifact-access.json"
after_access_status="$(curl -sS -o "$after_access_body" -w '%{http_code}' \
  "$management_base_url/api/sites/$site_id")"
assert_status "$after_access_status" 200 "query site after artifact HEAD"
assert_activity_advanced "$retention_1_body" "$after_access_body" 1

for invalid_retention_days in 0 366; do
  invalid_retention_body="$temporary_directory/retention-invalid-$invalid_retention_days.json"
  invalid_retention_status="$(curl -sS -o "$invalid_retention_body" -w '%{http_code}' \
    -X PATCH \
    -H 'content-type: application/json' \
    --data-binary "{\"mode\":\"finite\",\"days\":$invalid_retention_days}" \
    "$management_base_url/api/sites/$site_id/retention")"
  assert_status "$invalid_retention_status" 400 "set invalid $invalid_retention_days-day retention"
  assert_json "$invalid_retention_body" \
    'document.error.code === "INVALID_INPUT"' \
    "invalid $invalid_retention_days-day retention did not use INVALID_INPUT"
done

forever_body="$temporary_directory/retention-forever.json"
forever_status="$(curl -sS -o "$forever_body" -w '%{http_code}' \
  -X PATCH \
  -H 'content-type: application/json' \
  --data-binary '{"mode":"forever"}' \
  "$management_base_url/api/sites/$site_id/retention")"
assert_status "$forever_status" 200 "set forever retention"
assert_forever_retention "$forever_body" "set forever retention"

restore_active_body="$temporary_directory/restore-active.json"
restore_active_status="$(curl -sS -o "$restore_active_body" -w '%{http_code}' \
  -X POST "$management_base_url/api/sites/$site_id/restore")"
assert_status "$restore_active_status" 409 "restore active site"
assert_json "$restore_active_body" \
  'document.error.code === "SITE_NOT_EXPIRED"' \
  "restore active site did not use SITE_NOT_EXPIRED"

artifact_body="$temporary_directory/artifact-v1.html"
artifact_status="$(curl -sS -o "$artifact_body" -w '%{http_code}' "$artifact_request_url")"
assert_status "$artifact_status" 200 "fetch version 1 artifact"
assert_contains "$artifact_body" acceptance-v1 "version 1 artifact"

publish_body="$temporary_directory/publish.json"
publish_status="$(curl -sS -o "$publish_body" -w '%{http_code}' \
  -F "expectedActiveDeploymentId=$initial_deployment_id" \
  -F "artifact=@$fixture_directory/version-2.zip;type=application/zip" \
  "$management_base_url/api/sites/$site_id/deployments")"
assert_status "$publish_status" 201 "publish version 2 ZIP"
published_artifact_url="$(json_value "$publish_body" artifactUrl)"
[[ "$published_artifact_url" == "$artifact_url" ]] || fail "version 2 changed the fixed artifact URL"
assert_json "$publish_body" 'document.deployments.length === 2 && document.deployments[0].versionNumber === 2 && document.deployments[0].isActive === true && document.deployments[1].versionNumber === 1 && document.deployments[1].isActive === false' "publish response did not contain two versions with version 2 active"

artifact_status="$(curl -sS -o "$artifact_body" -w '%{http_code}' "$artifact_request_url")"
assert_status "$artifact_status" 200 "fetch version 2 artifact"
assert_contains "$artifact_body" acceptance-v2 "version 2 artifact"
asset_body="$temporary_directory/logo.svg"
asset_status="$(curl -sS -o "$asset_body" -w '%{http_code}' "${artifact_request_url}assets/logo.svg")"
assert_status "$asset_status" 200 "fetch nested ZIP asset"
assert_contains "$asset_body" acceptance-logo "nested ZIP asset"

rollback_request="$temporary_directory/rollback.json"
printf '{"deploymentId":"%s"}\n' "$version_one_id" > "$rollback_request"
rollback_body="$temporary_directory/rollback-response.json"
rollback_status="$(curl -sS -o "$rollback_body" -w '%{http_code}' \
  -H 'content-type: application/json' \
  --data-binary "@$rollback_request" \
  "$management_base_url/api/sites/$site_id/rollback")"
assert_status "$rollback_status" 200 "rollback to version 1"
assert_json "$rollback_body" "document.artifactUrl === '$artifact_url' && document.deployments.length === 2 && document.deployments.filter((deployment) => deployment.isActive).length === 1 && document.deployments.find((deployment) => deployment.id === '$version_one_id').isActive === true" "rollback did not activate only version 1 or preserve history"
artifact_status="$(curl -sS -o "$artifact_body" -w '%{http_code}' "$artifact_request_url")"
assert_status "$artifact_status" 200 "fetch rolled-back artifact"
assert_contains "$artifact_body" acceptance-v1 "rolled-back artifact"

delete_body="$temporary_directory/delete-response.txt"
delete_status="$(curl -sS -o "$delete_body" -w '%{http_code}' \
  -X DELETE "$management_base_url/api/sites/$site_id")"
assert_status "$delete_status" 204 "delete site"
[[ ! -s "$delete_body" ]] || fail "delete response body was not empty"
artifact_status="$(curl -sS -o "$artifact_body" -w '%{http_code}' "$artifact_request_url")"
assert_status "$artifact_status" 404 "fetch deleted artifact URL"
list_body="$temporary_directory/list.json"
list_status="$(curl -sS -o "$list_body" -w '%{http_code}' "$management_base_url/api/sites")"
assert_status "$list_status" 200 "list sites after delete"
assert_json "$list_body" "!document.sites.some((site) => site.id === '$site_id')" "deleted site remained in the list"

unsafe_body="$temporary_directory/unsafe.json"
unsafe_status="$(curl -sS -o "$unsafe_body" -w '%{http_code}' \
  -F 'name=Unsafe upload' \
  -F 'slug=unsafe-upload' \
  -F "artifact=@$fixture_directory/unsafe.zip;type=application/zip" \
  "$management_base_url/api/sites")"
assert_status "$unsafe_status" 422 "upload traversal ZIP"
assert_json "$unsafe_body" 'document.error.code === "INVALID_ARTIFACT"' "unsafe ZIP response did not use INVALID_ARTIFACT"
[[ ! -e "$workspace_directory/$escape_filename" ]] || fail "unsafe ZIP wrote into the workspace"
[[ ! -e "$data_directory/$escape_filename" ]] || fail "unsafe ZIP wrote outside its operation directory"
escaped_path="$(find "$temporary_directory" -name "$escape_filename" -print -quit)"
[[ -z "$escaped_path" ]] || fail "unsafe ZIP left escaped file '$escaped_path'"

echo "Acceptance passed: publishing lifecycle, retention policy/access, restore guard, nested asset, and unsafe ZIP"
bash "$workspace_directory/scripts/observability-acceptance.sh"
