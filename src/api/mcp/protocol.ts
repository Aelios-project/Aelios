import type { KeyProfile, Scope } from "../../types";
import { json } from "../../utils/json";
import { neutralizeMemoryTagsDeep, neutralizeMemoryTags } from "../../utils/sanitize";

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc?: "2.0";
  id?: JsonRpcId;
  method?: string;
  params?: unknown;
}

export interface ToolCallParams {
  name?: unknown;
  arguments?: unknown;
}


export function withTokenQuery(request: Request): Request {
  const url = new URL(request.url);
  const token = url.searchParams.get("token");
  if (!token || request.headers.has("authorization")) return request;

  const headers = new Headers(request.headers);
  headers.set("authorization", `Bearer ${token}`);
  return new Request(request.url, { headers });
}

export function hasScope(profile: KeyProfile, scope: Scope): boolean {
  return profile.scopes.includes(scope);
}

export function rpcResult(id: JsonRpcId | undefined, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

export function rpcError(id: JsonRpcId | undefined, code: number, message: string): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message }
  };
}

// Every tool result goes back into a model's context, and stored text from before the memory gate was never
// neutralized: forged system tags are turned harmless here (wake_up, recall, notebook, handoff, read_diary, lists…).
// Text is otherwise returned word for word; a notebook page read and written back unchanged stays the same.
export function textToolResult(raw: unknown): Record<string, unknown> {
  const data = neutralizeMemoryTagsDeep(raw);
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2)
      }
    ],
    structuredContent: data
  };
}

export function toolError(message: string): Record<string, unknown> {
  return {
    content: [{ type: "text", text: neutralizeMemoryTags(message) }],
    isError: true
  };
}


export function rpcErrorResponse(id: JsonRpcId | undefined, code: number, message: string, status: number): Response {
  return json(rpcError(id, code, message), { status });
}
