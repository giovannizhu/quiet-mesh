import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

const out = path.join(process.cwd(), "out");
const files = await readdir(out, { recursive: true });
const candidates = files.filter((file) => /\.(?:html|js|json|txt|css)$/u.test(file));
const secretMarkers = [
  /API_TOKEN\s*=/u,
  /PASSWORD_HASH\s*=/u,
  /SESSION_SECRET\s*=/u,
  /Authorization:\s*Bearer\s+[A-Za-z0-9._~-]/u,
  /deadbeef00c0ffee/u,
  /ExampleRef0123456789ab/u,
  /quiet-admin/u,
  /["']quiet-mesh["']/u,
];

for (const file of candidates) {
  const body = await readFile(path.join(out, file), "utf8");
  if (secretMarkers.some((pattern) => pattern.test(body))) {
    throw new Error(`Potential secret material found in client artifact: ${file}`);
  }
}

console.log(`Client secret scan passed (${candidates.length} files).`);
