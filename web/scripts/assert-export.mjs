import { access, readFile, readdir } from "node:fs/promises";
import path from "node:path";

const root = process.cwd();
const required = ["out/index.html", "out/login/index.html", "out/_routes.json"];

await Promise.all(required.map((file) => access(path.join(root, file))));

const routes = JSON.parse(await readFile(path.join(root, "out/_routes.json"), "utf8"));
if (!routes.include?.includes("/*") || !routes.exclude?.includes("/_next/*")) {
  throw new Error("out/_routes.json does not preserve the fail-closed routing contract");
}

const sourceRoots = ["app", "src", "functions", "server", "scripts"];
const sourceFiles = (
  await Promise.all(
    sourceRoots.map(async (directory) => {
      try {
        return (await readdir(path.join(root, directory), { recursive: true })).map(
          (file) => `${directory}/${file}`,
        );
      } catch {
        return [];
      }
    }),
  )
).flat();

if (sourceFiles.some((file) => file.startsWith("app/api/") || file === "src/middleware.ts")) {
  throw new Error("Forbidden Next.js server route or middleware detected");
}

try {
  await access(path.join(root, "middleware.ts"));
  throw new Error("Forbidden root Next.js middleware detected");
} catch (error) {
  if (error instanceof Error && !error.message.includes("ENOENT")) throw error;
}

const packageSource = await readFile(path.join(root, "package.json"), "utf8");
if (packageSource.includes("next-on-pages")) {
  throw new Error("Deprecated next-on-pages dependency detected");
}

console.log("Static export contract verified.");
