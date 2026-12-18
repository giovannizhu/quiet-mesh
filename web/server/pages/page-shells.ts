// The HTML shells for the console's dynamic routes: each serves one file of the static
// export (or redirects), so a route with a Network ID or a public ref in its path loads.
import type { PagesEnv } from "./types";

type PagesHandler = PagesFunction<PagesEnv>;

function trimmedPath(request: Request): string {
  return new URL(request.url).pathname.replace(/\/+$/u, "") || "/";
}

/** `/admin`, `/admin/login`, `/admin/audit` and `/admin/setup`; any other `/admin/*` is 404. */
export const adminShell: PagesHandler = ({ request, env }) => {
  if (!env.ASSETS) return new Response("Static assets unavailable", { status: 503 });
  const pathname = trimmedPath(request);
  if (pathname === "/admin/login") {
    return env.ASSETS.fetch(new URL("/admin/login/index.html", request.url));
  }
  if (pathname === "/admin/audit") {
    return env.ASSETS.fetch(new URL("/admin/audit/index.html", request.url));
  }
  if (pathname === "/admin/setup") {
    return env.ASSETS.fetch(new URL("/admin/setup/index.html", request.url));
  }
  if (pathname === "/admin") {
    return env.ASSETS.fetch(new URL("/admin/index.html", request.url));
  }
  return new Response("Not found", { status: 404 });
};

/** The old `/login/*` address: a permanent redirect to the Admin sign-in. */
export const legacyLoginRedirect: PagesHandler = ({ request }) => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" },
    });
  }
  return new Response(null, {
    status: 308,
    headers: {
      "Cache-Control": "no-store",
      Location: "/admin/login/",
    },
  });
};

/** `/setup` only; the Setup link's token travels in the fragment. */
export const setupShell: PagesHandler = ({ request, env }) => {
  if (!env.ASSETS) return new Response("Static assets unavailable", { status: 503 });
  if (trimmedPath(request) !== "/setup") return new Response("Not found", { status: 404 });
  return env.ASSETS.fetch(new URL("/setup/index.html", request.url));
};

/** `/network/<Network ID>`: the owner console. */
export const networkShell: PagesHandler = ({ request, env }) => {
  if (!env.ASSETS) return new Response("Static assets unavailable", { status: 503 });
  return env.ASSETS.fetch(new URL("/network/index.html", request.url));
};

/** `/access/<public ref>`: owner sign-in by the Network's public alias. */
export const accessShell: PagesHandler = ({ request, env }) => {
  if (!env.ASSETS) return new Response("Static assets unavailable", { status: 503 });
  return env.ASSETS.fetch(new URL("/access/index.html", request.url));
};
