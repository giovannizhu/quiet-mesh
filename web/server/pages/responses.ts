export function requestId(request: Request): string {
  const supplied = request.headers.get("X-Request-ID");
  return supplied && /^[A-Za-z0-9._-]{1,64}$/u.test(supplied) ? supplied : crypto.randomUUID();
}

export function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Type", "application/json; charset=utf-8");
  responseHeaders.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status, headers: responseHeaders });
}

export function apiError(
  request: Request,
  status: number,
  code: string,
  message: string,
  id = requestId(request),
  details: Record<string, unknown> = {},
): Response {
  return json({ error: { ...details, code, message }, requestId: id }, status, { "X-Request-ID": id });
}

