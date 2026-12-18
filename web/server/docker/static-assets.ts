// Serves the Next.js static export the way the Cloudflare Pages asset server does for this
// app (ADR-0003): `dir/` resolves to `dir/index.html`, unknown paths get `404.html` with a
// 404 status, `_headers` rules are applied to asset responses, and `_routes.json` decides
// which paths reach the Functions at all.
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

/** Files the Pages platform reads as configuration and never serves. */
const HIDDEN = new Set(["/_headers", "/_routes.json", "/_redirects"]);

interface HeaderRule {
  pattern: RegExp;
  headers: Array<[string, string]>;
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"));
  return new RegExp(`^${escaped.join(".*")}$`, "u");
}

export function parseHeadersFile(text: string): HeaderRule[] {
  const rules: HeaderRule[] = [];
  for (const raw of text.split(/\r?\n/u)) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    if (!/^\s/u.test(raw)) {
      rules.push({ pattern: globToRegExp(raw.trim()), headers: [] });
      continue;
    }
    const rule = rules.at(-1);
    const separator = raw.indexOf(":");
    if (!rule || separator < 0) continue;
    rules[rules.length - 1] = {
      ...rule,
      headers: [...rule.headers, [raw.slice(0, separator).trim(), raw.slice(separator + 1).trim()]],
    };
  }
  return rules;
}

export interface RoutesConfig {
  include: RegExp[];
  exclude: RegExp[];
}

export function parseRoutesFile(text: string): RoutesConfig {
  const parsed = JSON.parse(text) as { include?: unknown; exclude?: unknown };
  const list = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
  return { include: list(parsed.include).map(globToRegExp), exclude: list(parsed.exclude).map(globToRegExp) };
}

export function routesToFunctions(config: RoutesConfig, pathname: string): boolean {
  if (config.exclude.some((pattern) => pattern.test(pathname))) return false;
  return config.include.some((pattern) => pattern.test(pathname));
}

export interface StaticAssets {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  /** Whether `_routes.json` sends this path through the Functions (and the middleware). */
  routesToFunctions(pathname: string): boolean;
}

export function createStaticAssets(assetsDir: string): StaticAssets {
  const root = path.resolve(assetsDir);
  const headersFile = path.join(root, "_headers");
  const rules = existsSync(headersFile) ? parseHeadersFile(readFileSync(headersFile, "utf8")) : [];
  const routesFile = path.join(root, "_routes.json");
  const routes = existsSync(routesFile)
    ? parseRoutesFile(readFileSync(routesFile, "utf8"))
    : { include: [/^.*$/u], exclude: [] };

  function resolveFile(pathname: string): string | null {
    if (HIDDEN.has(pathname)) return null;
    const candidate = path.resolve(root, `.${pathname}`);
    if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) return null;
    const file = pathname.endsWith("/") ? path.join(candidate, "index.html") : candidate;
    try {
      return statSync(file).isFile() ? file : null;
    } catch {
      return null;
    }
  }

  function isDirectory(pathname: string): boolean {
    const candidate = path.resolve(root, `.${pathname}`);
    if (!candidate.startsWith(`${root}${path.sep}`)) return false;
    try {
      return statSync(path.join(candidate, "index.html")).isFile();
    } catch {
      return false;
    }
  }

  function respond(request: Request, status: number, file: string, pathname: string): Response {
    const headers = new Headers();
    for (const rule of rules) {
      if (rule.pattern.test(pathname)) for (const [name, value] of rule.headers) headers.set(name, value);
    }
    headers.set("Content-Type", CONTENT_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream");
    const body = readFileSync(file);
    headers.set("Content-Length", String(body.byteLength));
    return new Response(request.method === "HEAD" ? null : body, { status, headers });
  }

  return {
    routesToFunctions: (pathname) => routesToFunctions(routes, pathname),
    async fetch(input, init) {
      const request = new Request(input, init);
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
      }
      const url = new URL(request.url);
      let pathname: string;
      try {
        pathname = decodeURIComponent(url.pathname);
      } catch {
        pathname = "/\0";
      }
      if (pathname.includes("\0")) pathname = "/\0";
      const file = resolveFile(pathname);
      if (file) return respond(request, 200, file, pathname);
      if (!pathname.endsWith("/") && isDirectory(pathname)) {
        return new Response(null, { status: 308, headers: { Location: `${url.pathname}/${url.search}` } });
      }
      const notFound = resolveFile("/404.html");
      if (notFound) return respond(request, 404, notFound, pathname);
      return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    },
  };
}
