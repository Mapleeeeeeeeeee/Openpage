import { verifyArchive } from "./archive-policy.mjs";

const [archivePath, product] = process.argv.slice(2);
if (archivePath === undefined || !["cli", "skills"].includes(product))
  throw new Error("Usage: node archive-memory-probe.mjs ARCHIVE cli|skills");
await verifyArchive({ archivePath, product });
if (global.gc !== undefined) global.gc();
process.stdout.write(`${JSON.stringify(process.memoryUsage())}\n`);
