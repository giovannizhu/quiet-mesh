// The Docker deployment's request pipeline (ADR-0003): the Cloudflare Pages routing model,
// rebuilt over the same Function modules. `_routes.json` excludes go straight to the static
// export; everything else runs the root middleware, then the matching Function, else assets.
import type { PagesEnv } from "../pages/types";
import { DOCKER_MIDDLEWARE, matchRoute, type PagesHandler } from "./routes";
import { createStaticAssets } from "./static-assets";

export interface DockerAppOptions {
  env: PagesEnv;
  /** The Next.js static export (`out/`), including `_headers` and `_routes.json`. */
  assetsDir: string;
}

export interface DockerApp {
  fetch(request: Request): Promise<Response>;
}

function internalError(): Response {
  return new Response(JSON.stringify({ error: { code: "internal_error", message: "服务器内部错误" } }), {
    status: 500,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export function createDockerApp({ env: baseEnv, assetsDir }: DockerAppOptions): DockerApp {
  const assets = createStaticAssets(assetsDir);
  const env: PagesEnv = { ...baseEnv, ASSETS: assets as unknown as Fetcher };

  function context(
    request: Request,
    handler: PagesHandler,
    params: Record<string, string | string[]>,
    functionPath: string,
    next: (input?: Request | string, init?: RequestInit) => Promise<Response>,
  ): Promise<Response> {
    const data: Record<string, unknown> = {};
    return Promise.resolve(handler({
      request: request as Parameters<PagesHandler>[0]["request"],
      env,
      params,
      data,
      functionPath,
      next,
      waitUntil: () => undefined,
      passThroughOnException: () => undefined,
    } as unknown as Parameters<PagesHandler>[0]));
  }

  async function dispatch(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    const matched = matchRoute(pathname);
    if (!matched) return assets.fetch(request);
    return context(request, matched.route.handle, matched.params, matched.route.route, () => assets.fetch(request));
  }

  return {
    async fetch(request) {
      try {
        const pathname = new URL(request.url).pathname;
        if (!assets.routesToFunctions(pathname)) return await assets.fetch(request);
        return await context(request, DOCKER_MIDDLEWARE, {}, "/", (input, init) => (
          dispatch(input === undefined ? request : new Request(input, init))
        ));
      } catch (error) {
        console.error("request failed", error instanceof Error ? error.message : "unknown error");
        return internalError();
      }
    },
  };
}
