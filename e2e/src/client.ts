/** Minimal JSON client for the walkthrough: one call per request, nothing cached. */

export interface ApiResponse<T = Record<string, unknown>> {
  status: number;
  body: T;
  text: string;
}

// The walkthrough reads many response shapes; `any` keeps the assertions short.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

export function apiClient(baseUrl: string) {
  async function call(method: string, path: string, token: string | null, body?: unknown): Promise<ApiResponse<Json>> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : {}, text };
  }

  return {
    get: (path: string, token: string | null) => call("GET", path, token),
    post: (path: string, token: string | null, body: unknown = {}) => call("POST", path, token, body),
    delete: (path: string, token: string | null) => call("DELETE", path, token),
  };
}

/** Fetches a server-rendered page and returns its HTML with React's text separators removed. */
export async function page(baseUrl: string, path: string): Promise<{ status: number; html: string }> {
  const response = await fetch(`${baseUrl}${path}`);
  const html = (await response.text()).replaceAll("<!-- -->", "");
  return { status: response.status, html };
}
