import { createReadStream } from "node:fs";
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
const welcomePagePath = fileURLToPath(
  new URL("../examples/welcome/index.html", import.meta.url),
);
const demoArtifactPath = fileURLToPath(
  new URL("../examples/demos/demo-site.zip", import.meta.url),
);

async function seed(): Promise<void> {
  const config = loadConfig(process.env, workspaceDirectory);
  const resources = await createApplicationResources(config, paths);
  try {
    const existingWelcome = resources.queryService
      .listSites()
      .sites.find((site) => site.slug === "welcome");
    if (existingWelcome !== undefined) {
      console.log(`Welcome site already exists: ${existingWelcome.artifactUrl}`);
    } else {
      const created = await resources.publishingService.createSite({
        name: "Welcome",
        slug: "welcome",
        upload: {
          filename: "index.html",
          stream: createReadStream(welcomePagePath),
        },
      });
      console.log(`Welcome site created: ${created.artifactUrl}`);
    }

    const demo = await ensureDemoSite(resources, demoArtifactPath);
    console.log(`Demo site ${demo.action}: ${demo.artifactUrl}`);
  } finally {
    resources.database.close();
  }
}

seed().catch((error: unknown) => {
  console.error("Seed failed", error);
  process.exitCode = 1;
});
