// One fake Network backend for every BFF test: it answers GET /v1/network with the
// Network's identity and the declared capabilities, answers other calls from per-route
// handlers, and records each call it receives.
import { examplePolicy } from "./registry-fixtures";

export interface BackendCall {
  method: string;
  /** Path and query string, as the BFF sent them. */
  path: string;
  url: string;
  headers: Headers;
  /** The JSON request body, parsed; undefined when there was none. */
  body: unknown;
  /** The abort signal the BFF sent the call with, if any. */
  signal: AbortSignal | undefined;
}

/** An answer to one backend call: a Response as-is, or a JSON body sent as a scoped 200. */
export type BackendAnswer = Response | object;

export type BackendRoute = (call: BackendCall) => BackendAnswer | Promise<BackendAnswer>;

export interface FakeBackendOptions {
  networkId: string;
  /** What GET /v1/network declares; omitted leaves the field out (no capabilities). */
  capabilities?: string[];
  /**
   * Handlers by `"METHOD /path"` or `"/path"` (path without the query string), tried in
   * that order. A call no route matches gets a bare 404.
   */
  routes?: Record<string, BackendRoute>;
  /** Answers every call no route matches, instead of the bare 404. */
  fallback?: BackendRoute;
  /** Runs before each call is answered, for tests that look at the world at that moment. */
  onCall?: (call: BackendCall) => void | Promise<void>;
}

/** The headers a backend scopes a Network's answer with. */
export function scopeHeaders(networkId: string): Record<string, string> {
  return { "X-ZT-Network-ID": networkId, "X-Request-ID": "upstream-req" };
}

/** A JSON answer scoped to the Network, as the backend sends it. */
export function scopedJson(networkId: string, body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: scopeHeaders(networkId) });
}

export function fakeBackend(options: FakeBackendOptions) {
  const calls: BackendCall[] = [];
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const call: BackendCall = {
      method: init?.method ?? "GET",
      path: `${url.pathname}${url.search}`,
      url: url.toString(),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined,
      signal: init?.signal ?? undefined,
    };
    calls.push(call);
    await options.onCall?.(call);
    if (url.pathname === "/v1/network" && call.method === "GET") {
      return scopedJson(options.networkId, {
        apiVersion: 1,
        networkId: options.networkId,
        ...examplePolicy(options.networkId),
        ...(options.capabilities ? { capabilities: options.capabilities } : {}),
      });
    }
    const route = options.routes?.[`${call.method} ${url.pathname}`]
      ?? options.routes?.[url.pathname]
      ?? options.fallback;
    if (!route) return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 });
    const answer = await route(call);
    return answer instanceof Response ? answer : scopedJson(options.networkId, answer);
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    calls,
    fetchMock,
    /** Calls other than discovery (GET /v1/network). */
    requests: () => calls.filter((call) => !(call.method === "GET" && call.path === "/v1/network")),
  };
}
