const url = new URL(window.location.href);
const startup = url.searchParams.get('token');
// `mg open <graph>` adds product and graph; read them once, like the token.
const startProduct = url.searchParams.get('product');
export const startGraph = startProduct ? url.searchParams.get('graph') : null;
if (startProduct) sessionStorage.setItem('mg-product', startProduct);
if (startup || startProduct) {
  if (startup) sessionStorage.setItem('mg-token', startup);
  for (const key of ['token', 'product', 'graph']) url.searchParams.delete(key);
  history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
}
export const token = sessionStorage.getItem('mg-token') ?? '';
export class RequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
export async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const value = await response.json();
  if (!response.ok)
    throw new RequestError(
      value.error ?? `Request failed (${response.status})`,
      response.status,
    );
  return value as T;
}
export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
export function slug(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
