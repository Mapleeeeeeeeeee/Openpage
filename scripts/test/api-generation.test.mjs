import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  checkOpenApi,
  generateOpenApiBytes,
  writeOpenApi,
} from "../api-generation.mjs";

test("OpenAPI generation writes a deterministic contract and detects drift", async () => {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), "openapi-generation-test-"),
  );
  const targetPath = path.join(temporaryDirectory, "openapi.json");
  try {
    const firstGeneration = await generateOpenApiBytes();
    const secondGeneration = await generateOpenApiBytes();
    assert.equal(firstGeneration, secondGeneration);

    await writeOpenApi(targetPath);
    assert.equal(await readFile(targetPath, "utf8"), firstGeneration);
    await checkOpenApi(targetPath);

    await writeFile(targetPath, "{}\n", "utf8");
    await assert.rejects(
      checkOpenApi(targetPath),
      /OpenAPI contract drift: .*openapi\.json is out of date/u,
    );
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("OpenAPI check reports a missing committed contract", async () => {
  const missingPath = path.join(
    tmpdir(),
    `missing-openapi-${process.pid}.json`,
  );
  await assert.rejects(
    checkOpenApi(missingPath),
    /OpenAPI contract drift: .* is missing/u,
  );
});

test("OpenAPI check rejects extra files inside the managed output directory", async () => {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), "openapi-extra-output-test-"),
  );
  const managedDirectory = path.join(temporaryDirectory, "openapi");
  const targetPath = path.join(managedDirectory, "openapi.json");
  try {
    await writeOpenApi(targetPath);
    await writeFile(path.join(managedDirectory, "stale.json"), "{}\n", "utf8");

    await assert.rejects(
      checkOpenApi(targetPath),
      /OpenAPI contract drift: unexpected managed output stale\.json/u,
    );
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("OpenAPI check leaves files outside its managed directory unmanaged", async () => {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), "openapi-output-boundary-test-"),
  );
  const managedDirectory = path.join(temporaryDirectory, "openapi");
  const targetPath = path.join(managedDirectory, "openapi.json");
  try {
    await writeOpenApi(targetPath);
    await writeFile(
      path.join(temporaryDirectory, "release-notes.txt"),
      "keep",
      "utf8",
    );

    await checkOpenApi(targetPath);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});
