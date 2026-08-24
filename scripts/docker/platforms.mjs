import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runDocker } from "./command.mjs";

const EXPECTED_PLATFORMS = new Set(["linux/amd64", "linux/arm64"]);
const INDEX_MEDIA_TYPES = new Set([
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
]);
const MANIFEST_MEDIA_TYPES = new Set([
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
]);

const workspace = fileURLToPath(new URL("../../", import.meta.url));
if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main();
}

async function main() {
  const explicitOutput = optionValue("--output");
  const nodeVersion = optionValue("--node-version") ?? "24";
  const temporaryRoot = explicitOutput
    ? null
    : await mkdtemp(path.join(tmpdir(), "openpage-platforms-"));
  const layout = path.resolve(
    explicitOutput ?? path.join(temporaryRoot, "oci"),
  );
  try {
    await runDocker(
      [
        "buildx",
        "build",
        "--build-arg",
        `NODE_VERSION=${nodeVersion}`,
        "--platform",
        [...EXPECTED_PLATFORMS].join(","),
        "--output",
        `type=oci,dest=${layout},tar=false`,
        workspace,
      ],
      { echo: true, capture: false },
    );
    const platforms = await validateLayout(layout);
    console.log(`Verified OCI platforms: ${[...platforms].sort().join(", ")}`);
  } finally {
    if (temporaryRoot !== null)
      await rm(temporaryRoot, { recursive: true, force: true });
  }
}

export async function validateLayout(directory) {
  const cache = { verifiedBlobs: new Set(), jsonBlobs: new Map() };
  const index = await readJson(path.join(directory, "index.json"));
  if (index.schemaVersion !== 2 || !Array.isArray(index.manifests)) {
    throw new Error(
      "OCI index.json does not contain a schemaVersion 2 manifest list",
    );
  }
  const runnable = new Set();
  for (const descriptor of index.manifests) {
    await walkDescriptor(directory, descriptor, runnable, cache);
  }
  const missing = [...EXPECTED_PLATFORMS].filter(
    (value) => !runnable.has(value),
  );
  const unexpected = [...runnable].filter(
    (value) => !EXPECTED_PLATFORMS.has(value),
  );
  if (missing.length > 0 || unexpected.length > 0) {
    throw new Error(
      `OCI runnable platforms differ: missing=[${missing.join(",")}] unexpected=[${unexpected.join(",")}]`,
    );
  }
  return runnable;
}

async function walkDescriptor(directory, descriptor, runnable, cache) {
  assertDescriptor(descriptor);
  if (INDEX_MEDIA_TYPES.has(descriptor.mediaType)) {
    const index = await readDescriptorJson(directory, descriptor, cache);
    if (!Array.isArray(index.manifests))
      throw new Error("Nested OCI index has no manifests");
    for (const nested of index.manifests)
      await walkDescriptor(directory, nested, runnable, cache);
    return;
  }
  if (!MANIFEST_MEDIA_TYPES.has(descriptor.mediaType)) {
    throw new Error(
      `Unsupported OCI descriptor media type: ${descriptor.mediaType}`,
    );
  }
  const manifest = await readDescriptorJson(directory, descriptor, cache);
  const config = await readDescriptorJson(directory, manifest.config, cache);
  if (!Array.isArray(manifest.layers))
    throw new Error("OCI manifest has no layers");
  for (const layer of manifest.layers)
    await verifyDescriptorBlob(directory, layer, cache);

  const isAttestation =
    descriptor.annotations?.["vnd.docker.reference.type"] ===
    "attestation-manifest";
  if (isAttestation) return;
  const os = descriptor.platform?.os ?? config.os;
  const architecture = descriptor.platform?.architecture ?? config.architecture;
  if (typeof os !== "string" || typeof architecture !== "string") {
    throw new Error(
      "Runnable OCI manifest does not declare an OS and architecture",
    );
  }
  runnable.add(`${os}/${architecture}`);
}

async function readDescriptorJson(directory, descriptor, cache) {
  const cached = cache.jsonBlobs.get(descriptor.digest);
  if (cached !== undefined) return cached;
  assertDescriptor(descriptor);
  const filename = descriptorFilename(directory, descriptor);
  const metadata = await stat(filename);
  if (metadata.size !== descriptor.size) identityMismatch(descriptor);
  const content = await readFile(filename);
  const actual = createHash("sha256").update(content).digest("hex");
  if (actual !== descriptor.digest.slice("sha256:".length))
    identityMismatch(descriptor);
  let value;
  try {
    value = JSON.parse(content.toString("utf8"));
  } catch {
    throw new Error(`OCI descriptor is not valid JSON: ${descriptor.digest}`);
  }
  cache.verifiedBlobs.add(descriptor.digest);
  cache.jsonBlobs.set(descriptor.digest, value);
  return value;
}

async function verifyDescriptorBlob(directory, descriptor, cache) {
  if (cache.verifiedBlobs.has(descriptor.digest)) return;
  assertDescriptor(descriptor);
  const filename = descriptorFilename(directory, descriptor);
  const metadata = await stat(filename);
  if (metadata.size !== descriptor.size) identityMismatch(descriptor);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  if (hash.digest("hex") !== descriptor.digest.slice("sha256:".length))
    identityMismatch(descriptor);
  cache.verifiedBlobs.add(descriptor.digest);
}

function descriptorFilename(directory, descriptor) {
  const [algorithm, digest] = descriptor.digest.split(":", 2);
  if (algorithm !== "sha256" || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error(`Unsupported OCI digest: ${descriptor.digest}`);
  }
  return path.join(directory, "blobs", algorithm, digest);
}

function identityMismatch(descriptor) {
  throw new Error(`OCI descriptor identity mismatch: ${descriptor.digest}`);
}

function assertDescriptor(value) {
  if (
    typeof value !== "object" ||
    value === null ||
    typeof value.digest !== "string" ||
    typeof value.mediaType !== "string" ||
    !Number.isSafeInteger(value.size) ||
    value.size < 0
  ) {
    throw new Error("Invalid OCI descriptor");
  }
}

async function readJson(filename) {
  return JSON.parse(await readFile(filename, "utf8"));
}

function optionValue(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith("--"))
    throw new Error(`${name} requires a value`);
  return value;
}
