import { chmod, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeSemver, resolveVersion } from "../src/version.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIST = join(ROOT, "dist");

const rawEnvVersion = process.env["REKIX_VERSION"];
if (rawEnvVersion !== undefined && rawEnvVersion.trim().length > 0) {
  if (!normalizeSemver(rawEnvVersion)) {
    console.error(`[rekix] invalid REKIX_VERSION env value: ${rawEnvVersion}`);
    process.exit(1);
  }
}

const version = resolveVersion({ buildVersion: undefined });

await rm(DIST, { recursive: true, force: true });
await mkdir(DIST, { recursive: true });

const result = await Bun.build({
  entrypoints: [join(ROOT, "src", "index.ts")],
  outdir: DIST,
  target: "bun",
  packages: "external",
  define: {
    __REKIX_BUILD_VERSION__: JSON.stringify(version),
  },
});

if (!result.success) {
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}

await Bun.write(join(DIST, "viewer.html"), Bun.file(join(ROOT, "src", "viewer.html")));

try {
  await chmod(join(DIST, "index.js"), 0o755);
} catch {
  // chmod may be a no-op on Windows
}

console.error(`[rekix] built dist/index.js (${version})`);
