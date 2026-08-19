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

export async function generateOpenApiBytes() {
  return serializeOpenApiDocument(await buildOpenApiDocument());
}

export async function writeOpenApi(targetPath = committedOpenApiPath) {
  const bytes = await generateOpenApiBytes();
  await mkdir(path.dirname(targetPath), { recursive: true });
  await writeFile(targetPath, bytes, "utf8");
}

export async function checkOpenApi(targetPath = committedOpenApiPath) {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), "static-html-openapi-check-"),
  );
  try {
    const generatedPath = path.join(temporaryDirectory, "openapi.json");
    await writeOpenApi(generatedPath);
    const generatedBytes = await readFile(generatedPath, "utf8");
    let committedBytes;
    try {
      committedBytes = await readFile(targetPath, "utf8");
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) {
        throw new Error(
          `OpenAPI contract drift: ${relativeTarget(targetPath)} is missing`,
        );
      }
      throw error;
    }
    if (generatedBytes !== committedBytes) {
      throw new Error(
        `OpenAPI contract drift: ${relativeTarget(targetPath)} is out of date`,
      );
    }
    await assertManagedDirectoryIsExact(targetPath);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function assertManagedDirectoryIsExact(targetPath) {
  const managedDirectory = path.dirname(targetPath);
  const expectedFilename = path.basename(targetPath);
  const entries = await readdir(managedDirectory, { withFileTypes: true });
  const unexpectedEntries = entries
    .map((entry) => entry.name)
    .filter((entryName) => entryName !== expectedFilename)
    .sort();
  if (unexpectedEntries.length > 0) {
    throw new Error(
      `OpenAPI contract drift: unexpected managed output ${unexpectedEntries.join(
        ", ",
      )}`,
    );
  }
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
    await writeOpenApi();
    return;
  }
  await checkOpenApi();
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
