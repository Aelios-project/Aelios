import type { KeyProfile, OpenAIChatMessage } from "../types";
import { readStringArray as parseReadStringArray, readStringOrUndefined } from "./parse";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = (await request.json()) as unknown;
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

/** Kept as `undefined` return for backwards compatibility with existing callers. */
export function readString(value: unknown): string | undefined {
  return readStringOrUndefined(value);
}

export function readOptionalString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return readString(value);
}

export function readNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function readBoolean(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

export function readStringArray(value: unknown): string[] {
  return parseReadStringArray(value);
}

export function readPositiveInt(value: unknown, fallback: number, max: number): number {
  const parsed = typeof value === "string" ? Number(value) : readNumber(value, fallback);
  const numeric = Number.isFinite(parsed) ? parsed : fallback;
  return Math.min(Math.max(Math.floor(numeric), 1), max);
}

export function readNonNegativeInt(value: unknown, fallback: number, max: number): number {
  const parsed = typeof value === "string" ? Number(value) : readNumber(value, fallback);
  const numeric = Number.isFinite(parsed) ? parsed : fallback;
  return Math.min(Math.max(Math.floor(numeric), 0), max);
}

export function resolveNamespace(profile: KeyProfile, requested: unknown): string {
  const namespace = readString(requested);
  return profile.chooseNamespace && namespace ? namespace : profile.namespace;
}

/** 请求带上这个头，就表示"只在我点名的空间里做，做不到就报错"，不退回 key 绑定的空间。 */
export const REQUIRE_NAMESPACE_HEADER = "x-aelios-require-namespace";

/**
 * 请求要求必须落在它点名的空间 (REQUIRE_NAMESPACE_HEADER)，而实际会落到别处时，返回一句说明；否则 null。
 * 处理器在读写之前调用：空间不符的请求在落库前就被拒掉。没带这个头的请求照旧退回绑定空间。
 */
export function namespaceMismatch(request: Request, profile: KeyProfile, requested: unknown): string | null {
  const flag = request.headers.get(REQUIRE_NAMESPACE_HEADER)?.trim().toLowerCase();
  if (!flag || flag === "0" || flag === "false") return null;
  const wanted = readString(requested);
  if (!wanted) return `${REQUIRE_NAMESPACE_HEADER} needs an explicit namespace`;
  const actual = resolveNamespace(profile, wanted);
  return actual === wanted ? null : `this key cannot use namespace "${wanted}" (it is bound to "${actual}")`;
}

export function readMessages(value: unknown): OpenAIChatMessage[] {
  if (!Array.isArray(value)) return [];

  return value.flatMap((item): OpenAIChatMessage[] => {
    if (!isRecord(item)) return [];

    const { role, content } = item;
    if (role !== "system" && role !== "user" && role !== "assistant" && role !== "tool") return [];
    if (typeof content !== "string" && content !== null && !Array.isArray(content)) return [];

    return [{ role, content }];
  });
}
