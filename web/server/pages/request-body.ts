import { apiError } from "./responses";

export const MAX_JSON_BODY_BYTES = 8_192;

export async function parseJsonObject(
  request: Request,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown> | Response> {
  const contentType = request.headers.get("Content-Type")?.toLowerCase() ?? "";
  if (!contentType.startsWith("application/json")) {
    return apiError(request, 415, "unsupported_media_type", "请求正文必须使用 application/json");
  }

  const lengthHeader = request.headers.get("Content-Length");
  if (lengthHeader !== null) {
    const length = Number(lengthHeader);
    if (!Number.isInteger(length) || length < 0) {
      return apiError(request, 400, "invalid_content_length", "Content-Length 无效");
    }
    if (length > maxBytes) {
      return apiError(request, 413, "body_too_large", "请求正文过大");
    }
  }
  if (!request.body) return apiError(request, 400, "invalid_json", "请求正文必须是有效 JSON");

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return apiError(request, 413, "body_too_large", "请求正文过大");
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : apiError(request, 400, "invalid_body", "请求正文必须是 JSON 对象");
  } catch {
    return apiError(request, 400, "invalid_json", "请求正文必须是有效 JSON");
  } finally {
    reader.releaseLock();
  }
}

export async function parseMemberMutationBody(
  request: Request,
): Promise<Record<string, unknown> | Response> {
  const input = await parseJsonObject(request);
  if (input instanceof Response) return input;
  if (Object.keys(input).some((key) => key !== "name" && key !== "ip")) {
    return apiError(request, 400, "invalid_field", "请求包含不支持的字段");
  }
  if (Object.prototype.hasOwnProperty.call(input, "name") && typeof input.name !== "string") {
    return apiError(request, 400, "invalid_field", "成员名称必须是字符串");
  }
  if (Object.prototype.hasOwnProperty.call(input, "ip") && input.ip !== null && typeof input.ip !== "string") {
    return apiError(request, 400, "invalid_field", "固定 IP 必须是字符串或 null");
  }
  const sanitized: Record<string, unknown> = {};
  if (Object.prototype.hasOwnProperty.call(input, "name")) sanitized.name = input.name;
  if (Object.prototype.hasOwnProperty.call(input, "ip")) sanitized.ip = input.ip;
  return sanitized;
}
