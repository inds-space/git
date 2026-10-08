export function json(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
  return Response.json(body, { ...init, headers });
}

/** Build an error response. Handlers `throw fail(...)`; the router returns thrown Responses as-is. */
export function fail(status: number, error: string, extra: Record<string, unknown> = {}): Response {
  return json({ error, ...extra }, { status });
}

export function noContent(): Response {
  return new Response(null, { status: 204 });
}

export async function readJson<T extends object>(request: Request, maxBytes = 256 * 1024): Promise<Partial<T>> {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > maxBytes) throw fail(413, "Request body too large");
  const text = await request.text();
  if (text.length > maxBytes) throw fail(413, "Request body too large");
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as Partial<T>;
  } catch {
    throw fail(400, "Request body must be a JSON object");
  }
}

export function text(value: unknown, field: string, max: number, options: { required?: boolean } = {}): string {
  if (value == null || value === "") {
    if (options.required) throw fail(400, `${field} is required`);
    return "";
  }
  if (typeof value !== "string") throw fail(400, `${field} must be a string`);
  const trimmed = field === "body" || field === "content" ? value : value.trim();
  if (options.required && !trimmed.trim()) throw fail(400, `${field} is required`);
  if (trimmed.length > max) throw fail(400, `${field} must be at most ${max} characters`);
  return trimmed;
}

export function pageParams(url: URL, defaultSize = 30, maxSize = 100) {
  const page = Math.max(1, Math.floor(Number(url.searchParams.get("page")) || 1));
  const perPage = Math.min(maxSize, Math.max(1, Math.floor(Number(url.searchParams.get("per_page")) || defaultSize)));
  return { page, perPage, offset: (page - 1) * perPage };
}

export function positiveInt(value: string, field = "number"): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw fail(404, `Unknown ${field}`);
  return parsed;
}
