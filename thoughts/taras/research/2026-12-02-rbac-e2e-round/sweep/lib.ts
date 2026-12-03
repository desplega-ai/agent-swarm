export const BASE = process.env.BASE ?? "http://localhost:3413";
export const OP = "123123";
export async function call(method: string, path: string, token: string | null, body?: unknown, extraHeaders: Record<string,string> = {}) {
  const headers: Record<string, string> = { ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const text = await res.text();
  let json: any = undefined;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}
