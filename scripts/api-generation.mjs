import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { generate } from "orval";

import {
  buildOpenApiDocument,
  serializeOpenApiDocument,
} from "../apps/server/dist/openapi/openapi-document.js";

const workspaceDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
export const committedOpenApiPath = path.join(
  workspaceDirectory,
  "openapi",
  "openapi.json",
);
export const committedGeneratedClientDirectory = path.join(
  workspaceDirectory,
  "packages",
  "api-client",
  "src",
  "generated",
);
const generatedClientFilename = "page-api.ts";

export async function generateOpenApiBytes() {
  return serializeOpenApiDocument(await buildOpenApiDocument());
}

export async function writeOpenApi(targetPath = committedOpenApiPath) {
  const bytes = await generateOpenApiBytes();
  await mkdir(path.dirname(targetPath), { recursive: true });
  await writeFile(targetPath, bytes, "utf8");
}

export async function generateApiClient(openApiPath, outputDirectory) {
  await mkdir(outputDirectory, { recursive: true });
  await generate(
    {
      input: { target: openApiPath },
      output: {
        target: path.join(outputDirectory, generatedClientFilename),
        mode: "single",
        client: "fetch",
        formatter: "prettier",
        baseUrl: "",
        override: {
          fetch: {
            includeHttpResponseReturnType: true,
            useRuntimeFetcher: true,
          },
        },
      },
    },
    workspaceDirectory,
    { throwOnError: true },
  );
}

export async function writeApiArtifacts({
  openApiPath = committedOpenApiPath,
  generatedClientDirectory = committedGeneratedClientDirectory,
} = {}) {
  await writeOpenApi(openApiPath);
  await rm(generatedClientDirectory, { recursive: true, force: true });
  await generateApiClient(openApiPath, generatedClientDirectory);
}

export async function checkApiArtifacts({
  openApiPath = committedOpenApiPath,
  generatedClientDirectory:
    committedClientDirectory = committedGeneratedClientDirectory,
} = {}) {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), "static-html-api-check-"),
  );
  try {
    const firstGeneratedOpenApiPath = path.join(
      temporaryDirectory,
      "first",
      "openapi",
      "openapi.json",
    );
    const firstGeneratedClientDirectory = path.join(
      temporaryDirectory,
      "first",
      "api-client",
    );
    const secondGeneratedOpenApiPath = path.join(
      temporaryDirectory,
      "second",
      "openapi",
      "openapi.json",
    );
    const secondGeneratedClientDirectory = path.join(
      temporaryDirectory,
      "second",
      "api-client",
    );
    await writeApiArtifacts({
      openApiPath: firstGeneratedOpenApiPath,
      generatedClientDirectory: firstGeneratedClientDirectory,
    });
    await writeApiArtifacts({
      openApiPath: secondGeneratedOpenApiPath,
      generatedClientDirectory: secondGeneratedClientDirectory,
    });
    await assertManagedTreesAreByteIdentical(
      path.dirname(firstGeneratedOpenApiPath),
      path.dirname(secondGeneratedOpenApiPath),
      "OpenAPI generation",
    );
    await assertManagedTreesAreByteIdentical(
      firstGeneratedClientDirectory,
      secondGeneratedClientDirectory,
      "API client generation",
    );
    await compareManagedTree(
      path.dirname(firstGeneratedOpenApiPath),
      path.dirname(openApiPath),
      "OpenAPI contract",
    );
    await compareManagedTree(
      firstGeneratedClientDirectory,
      committedClientDirectory,
      "Generated API client",
    );
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function assertManagedTreesAreByteIdentical(
  firstDirectory,
  secondDirectory,
  label,
) {
  const [firstFiles, secondFiles] = await Promise.all([
    listFiles(firstDirectory),
    listFiles(secondDirectory),
  ]);
  if (firstFiles.join("\n") !== secondFiles.join("\n")) {
    throw new Error(`${label} is not byte-stable: generated file sets differ`);
  }
  for (const relativePath of firstFiles) {
    const [firstBytes, secondBytes] = await Promise.all([
      readFile(path.join(firstDirectory, relativePath)),
      readFile(path.join(secondDirectory, relativePath)),
    ]);
    if (!firstBytes.equals(secondBytes)) {
      throw new Error(
        `${label} is not byte-stable: ${relativePath} differs between consecutive runs`,
      );
    }
  }
}

export async function checkOpenApi(targetPath = committedOpenApiPath) {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), "static-html-openapi-check-"),
  );
  try {
    const generatedPath = path.join(temporaryDirectory, "openapi.json");
    await writeOpenApi(generatedPath);
    const generatedBytes = await readFile(generatedPath);
    let committedBytes;
    try {
      committedBytes = await readFile(targetPath);
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) {
        throw new Error(
          `OpenAPI contract drift: ${relativeTarget(targetPath)} is missing`,
        );
      }
      throw error;
    }
    if (!generatedBytes.equals(committedBytes)) {
      throw new Error(
        `OpenAPI contract drift: ${relativeTarget(targetPath)} is out of date`,
      );
    }
    const entries = await readdir(path.dirname(targetPath));
    const unexpectedEntries = entries
      .filter((entry) => entry !== path.basename(targetPath))
      .sort();
    if (unexpectedEntries.length > 0) {
      throw new Error(
        `OpenAPI contract drift: unexpected managed output ${unexpectedEntries.join(", ")}`,
      );
    }
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function compareManagedTree(
  generatedDirectory,
  committedDirectory,
  label,
) {
  const generatedFiles = await listFiles(generatedDirectory);
  const committedFiles = await listFilesIfPresent(committedDirectory);
  const generatedSet = new Set(generatedFiles);
  const committedSet = new Set(committedFiles);
  const drift = [];

  for (const relativePath of generatedFiles) {
    const committedPath = path.join(committedDirectory, relativePath);
    if (!committedSet.has(relativePath)) {
      drift.push(`${relativeTarget(committedPath)} is missing`);
      continue;
    }
    const [generatedBytes, committedBytes] = await Promise.all([
      readFile(path.join(generatedDirectory, relativePath)),
      readFile(committedPath),
    ]);
    if (!generatedBytes.equals(committedBytes)) {
      drift.push(`${relativeTarget(committedPath)} is out of date`);
    }
  }
  for (const relativePath of committedFiles) {
    if (!generatedSet.has(relativePath)) {
      drift.push(
        `unexpected managed output ${relativeTarget(path.join(committedDirectory, relativePath))}`,
      );
    }
  }
  if (drift.length > 0) {
    throw new Error(
      `${label} drift:\n${drift.map((item) => `- ${item}`).join("\n")}`,
    );
  }
}

async function listFilesIfPresent(directory) {
  try {
    return await listFiles(directory);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return [];
    }
    throw error;
  }
}

async function listFiles(directory, relativeDirectory = "") {
  const absoluteDirectory = path.join(directory, relativeDirectory);
  const entries = await readdir(absoluteDirectory, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    const relativePath = path.join(relativeDirectory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFiles(directory, relativePath)));
    } else {
      files.push(relativePath);
    }
  }
  return files;
}

function relativeTarget(targetPath) {
  const relativePath = path.relative(workspaceDirectory, targetPath);
  return relativePath.startsWith("..") ? targetPath : relativePath;
}

function hasErrorCode(error, expectedCode) {
  return (
    error instanceof Error && "code" in error && error.code === expectedCode
  );
}

async function main() {
  const [mode, ...unexpectedArguments] = process.argv.slice(2);
  if (
    unexpectedArguments.length > 0 ||
    (mode !== "--write" && mode !== "--check")
  ) {
    throw new Error("Usage: node scripts/api-generation.mjs --write|--check");
  }
  if (mode === "--write") {
    await writeApiArtifacts();
    return;
  }
  await checkApiArtifacts();
}

const invokedPath =
  process.argv[1] === undefined
    ? undefined
    : pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
