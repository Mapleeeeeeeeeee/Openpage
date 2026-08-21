import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { validateLayout } from "./platforms.mjs";

const CONFIG_MEDIA_TYPE = "application/vnd.oci.image.config.v1+json";
const LAYER_MEDIA_TYPE = "application/vnd.oci.image.layer.v1.tar+gzip";
const MANIFEST_MEDIA_TYPE = "application/vnd.oci.image.manifest.v1+json";

test("OCI validation accepts exactly amd64 and arm64 while streaming shared layers", async () => {
  await withLayout(async (directory) => {
    const sharedLayer = await addBlob(
      directory,
      Buffer.alloc(4 * 1024 * 1024, 0x5a),
      LAYER_MEDIA_TYPE,
    );
    const manifests = [];
    for (const architecture of ["amd64", "arm64"]) {
      const config = await addJsonBlob(
        directory,
        {
          architecture,
          os: "linux",
        },
        CONFIG_MEDIA_TYPE,
      );
      const manifest = await addJsonBlob(
        directory,
        {
          schemaVersion: 2,
          config,
          layers: [sharedLayer],
        },
        MANIFEST_MEDIA_TYPE,
      );
      manifests.push({ ...manifest, platform: { architecture, os: "linux" } });
    }
    await writeFile(
      path.join(directory, "index.json"),
      JSON.stringify({ schemaVersion: 2, manifests }),
    );

    assert.deepEqual([...(await validateLayout(directory))].sort(), [
      "linux/amd64",
      "linux/arm64",
    ]);
  });
});

test("OCI validation rejects a same-size layer content mutation", async () => {
  await withLayout(async (directory) => {
    const layer = await addBlob(
      directory,
      Buffer.from("original-layer"),
      LAYER_MEDIA_TYPE,
    );
    const manifests = [];
    for (const architecture of ["amd64", "arm64"]) {
      const config = await addJsonBlob(
        directory,
        {
          architecture,
          os: "linux",
        },
        CONFIG_MEDIA_TYPE,
      );
      const manifest = await addJsonBlob(
        directory,
        {
          schemaVersion: 2,
          config,
          layers: [layer],
        },
        MANIFEST_MEDIA_TYPE,
      );
      manifests.push({ ...manifest, platform: { architecture, os: "linux" } });
    }
    await writeFile(
      path.join(directory, "index.json"),
      JSON.stringify({ schemaVersion: 2, manifests }),
    );
    await writeFile(
      blobFilename(directory, layer.digest),
      Buffer.from("mutated-layer!"),
    );

    await assert.rejects(
      validateLayout(directory),
      /OCI descriptor identity mismatch/u,
    );
  });
});

async function withLayout(run) {
  const directory = await mkdtemp(path.join(tmpdir(), "openpage-oci-test-"));
  try {
    await mkdir(path.join(directory, "blobs", "sha256"), { recursive: true });
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function addJsonBlob(directory, value, mediaType) {
  return await addBlob(
    directory,
    Buffer.from(JSON.stringify(value)),
    mediaType,
  );
}

async function addBlob(directory, content, mediaType) {
  const digest = `sha256:${createHash("sha256").update(content).digest("hex")}`;
  await writeFile(blobFilename(directory, digest), content);
  return { digest, mediaType, size: content.byteLength };
}

function blobFilename(directory, digest) {
  return path.join(
    directory,
    "blobs",
    "sha256",
    digest.slice("sha256:".length),
  );
}
