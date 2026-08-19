import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  checkApiArtifacts,
  checkOpenApi,
  generateOpenApiBytes,
  writeApiArtifacts,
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

test("API artifacts generate byte-identically and the full check accepts them", async () => {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), "api-artifact-stability-test-"),
  );
  const first = artifactPaths(path.join(temporaryDirectory, "first"));
  const second = artifactPaths(path.join(temporaryDirectory, "second"));
  try {
    await writeApiArtifacts(first);
    await writeApiArtifacts(second);

    assert.equal(
      await readFile(first.openApiPath, "utf8"),
      await readFile(second.openApiPath, "utf8"),
    );
    assert.equal(
      await readFile(generatedClientPath(first), "utf8"),
      await readFile(generatedClientPath(second), "utf8"),
    );
    await checkApiArtifacts(first);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("API artifact check reports missing, outdated, and extra generated output", async () => {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), "api-artifact-drift-test-"),
  );
  const targets = artifactPaths(path.join(temporaryDirectory, "committed"));
  try {
    await writeApiArtifacts(targets);
    await writeFile(generatedClientPath(targets), "// stale\n", "utf8");
    await assert.rejects(
      checkApiArtifacts(targets),
      /Generated API client drift:[\s\S]*page-api\.ts is out of date/u,
    );

    await writeApiArtifacts(targets);
    await rm(generatedClientPath(targets));
    await assert.rejects(
      checkApiArtifacts(targets),
      /Generated API client drift:[\s\S]*page-api\.ts is missing/u,
    );

    await writeApiArtifacts(targets);
    await writeFile(
      path.join(targets.generatedClientDirectory, "stale.ts"),
      "export {};\n",
      "utf8",
    );
    await assert.rejects(
      checkApiArtifacts(targets),
      /Generated API client drift:[\s\S]*unexpected managed output .*stale\.ts/u,
    );

    await writeApiArtifacts(targets);
    await writeFile(targets.openApiPath, "{}\n", "utf8");
    await assert.rejects(
      checkApiArtifacts(targets),
      /OpenAPI contract drift:[\s\S]*openapi\.json is out of date/u,
    );

    await writeApiArtifacts(targets);
    await rm(targets.openApiPath);
    await assert.rejects(
      checkApiArtifacts(targets),
      /OpenAPI contract drift:[\s\S]*openapi\.json is missing/u,
    );

    await writeApiArtifacts(targets);
    await writeFile(
      path.join(path.dirname(targets.openApiPath), "stale.json"),
      "{}\n",
      "utf8",
    );
    await assert.rejects(
      checkApiArtifacts(targets),
      /OpenAPI contract drift:[\s\S]*unexpected managed output .*stale\.json/u,
    );
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

function artifactPaths(rootDirectory) {
  return {
    openApiPath: path.join(rootDirectory, "openapi", "openapi.json"),
    generatedClientDirectory: path.join(rootDirectory, "generated"),
  };
}

function generatedClientPath(targets) {
  return path.join(targets.generatedClientDirectory, "page-api.ts");
}
