import { fileURLToPath } from "node:url";

import {
  createApplicationResources,
  type ApplicationPaths,
} from "../apps/server/dist/app.js";
import { loadConfig } from "../apps/server/dist/config.js";
import { ensureDemoSite } from "./demo-seed.ts";

const workspaceDirectory = fileURLToPath(new URL("../", import.meta.url));
const paths: ApplicationPaths = {
  migrationsDirectory: fileURLToPath(new URL("../migrations", import.meta.url)),
  webDistributionDirectory: fileURLToPath(new URL("../apps/web/dist", import.meta.url)),
};
const demoArtifactPath = fileURLToPath(
  new URL("../examples/demos/demo-site.zip", import.meta.url),
);

async function seedDemo(): Promise<void> {
  const config = loadConfig(process.env, workspaceDirectory);
  const resources = await createApplicationResources(config, paths);
  try {
    const demo = await ensureDemoSite(resources, demoArtifactPath);
    console.log(`Demo site ${demo.action}: ${demo.artifactUrl}`);
  } finally {
    resources.database.close();
  }
}

seedDemo().catch((error: unknown) => {
  console.error("Demo seed failed", error);
  process.exitCode = 1;
});
