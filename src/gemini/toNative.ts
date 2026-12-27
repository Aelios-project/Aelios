import { object } from "../gateway/config";
import {
  GEMINI_SAFETY_CATEGORIES, type GeminiContent, type GeminiFunctionCallingConfig, type GeminiFunctionDeclaration,
  type GeminiGenerateContentRequest, type GeminiGenerationConfig, type GeminiInlineData, type GeminiPart,
  type GeminiRequestExtras, type GeminiSafetyMode, type GeminiThinkingConfig
} from "./types";

function asObject(value: unknown): Record<string, unknown> | undefined {
  return object(value) ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value.length ? value : undefined;
}

const SCHEMA_TYPES = new Set(["STRING", "NUMBER", "INTEGER", "BOOLEAN", "ARRAY", "OBJECT", "NULL"]);
const SCHEMA_FIELDS = ["format", "title", "description", "nullable", "maxItems", "minItems", "minProperties",
  "maxProperties", "minLength", "maxLength", "pattern", "example", "propertyOrdering", "default", "minimum", "maximum"];

function schemaType(value: unknown): string | undefined {
  const type = typeof value === "string" ? value.toUpperCase() : "";
  return SCHEMA_TYPES.has(type) ? type : undefined;
}

/** Only schema nodes are rewritten. Property names, defaults and examples are application data. */
export function sanitizeGeminiSchema(value: unknown): Record<string, unknown> | undefined {
  const schema = asObject(value);
  if (!schema) return undefined;
  const result: Record<string, unknown> = {};
  for (const field of SCHEMA_FIELDS) if (Object.hasOwn(schema, field)) result[field] = schema[field];

  const types = Array.isArray(schema.type) ? [...new Set(schema.type.map(schemaType).filter(type => type !== undefined))] : [];
  const nonNull = types.filter(type => type !== "NULL");
  const type = schemaType(schema.type) ?? (types.length === 1 ? types[0] : undefined);
  if (type) result.type = type;
  else if (nonNull.length === 1 && types.includes("NULL")) {
    result.type = nonNull[0];
    result.nullable = true;
  } else if (types.length > 1) result.anyOf = types.map(type => ({ type }));

  if (typeof schema.const === "string" && (result.type === undefined || result.type === "STRING")) {
    result.type = "STRING";
    result.enum = [schema.const];
  } else if (Array.isArray(schema.enum) && schema.enum.length && schema.enum.every(value => typeof value === "string") &&
    (result.type === undefined || result.type === "STRING")) {
    result.type = "STRING";
    result.enum = schema.enum;
  }

  const properties = asObject(schema.properties);
  if (properties) {
    const entries: [string, Record<string, unknown>][] = [];
    for (const [name, property] of Object.entries(properties)) {
      const converted = sanitizeGeminiSchema(property);
      if (converted) entries.push([name, converted]);
    }
    result.properties = Object.fromEntries(entries);
  }
  if (Array.isArray(schema.required)) {
    const required = schema.required.filter(name => typeof name === "string" &&
      (!properties || Object.hasOwn(result.properties as object, name)));
    if (required.length) result.required = required;
  }
  const items = sanitizeGeminiSchema(schema.items);
  if (items) result.items = items;

  const union = Array.isArray(schema.anyOf) ? schema.anyOf : schema.oneOf;
  if (Array.isArray(union)) {
    const branches = union.map(sanitizeGeminiSchema).filter(branch => branch !== undefined);
    const nonNullBranches = branches.filter(branch => branch.type !== "NULL");
    if (branches.length === 2 && nonNullBranches.length === 1 && !result.anyOf) {
      return { ...nonNullBranches[0], ...result, nullable: true };
    }
    if (branches.length) result.anyOf = branches;
  }
  return result;
}

const THINKING_LEVELS = new Map<string, Extract<GeminiThinkingConfig, { thinkingLevel: string }>["thinkingLevel"]>([
  ["minimal", "MINIMAL"], ["low", "LOW"], ["medium", "MEDIUM"], ["high", "HIGH"], ["xhigh", "XHIGH"], ["max", "XHIGH"]
]);
const THINKING_BUDGETS = new Map([
  ["none", 0], ["off", 0], ["minimal", 512], ["low", 1024], ["medium", 8192],
  ["high", 24576], ["xhigh", 24576], ["max", 24576]
]);

export function buildGeminiThinkingConfig(model: string, value: unknown): GeminiThinkingConfig | undefined {
  if (typeof value !== "string") return undefined;
  const effort = value.trim().toLowerCase();
  const version = /^gemini-(\d+)(?:\.(\d+))?(?:-|$)/i.exec(model);
  if (!version || /-(?:tts|live)(?:-|$)/i.test(model)) return undefined;

  if (Number(version[1]) >= 3) {
    const thinkingLevel = THINKING_LEVELS.get(effort);
    if (!thinkingLevel) return undefined;
    // https://ai.google.dev/gemini-api/docs/thinking#thinking-levels
    if (/^gemini-3(?:\.0)?-pro(?:-|$)/i.test(model) && thinkingLevel !== "LOW" && thinkingLevel !== "HIGH") return undefined;
    if (thinkingLevel === "XHIGH" && !/^gemini-4-(?:neon|hydrogen)(?:-|$)/i.test(model)) return undefined;
    if (thinkingLevel === "MINIMAL" && /^gemini-(?:4-|3\.8-|3\.1-pro)/i.test(model)) return undefined;
    if (/^gemini-3\.1-flash-lite-image(?:-|$)/i.test(model) && thinkingLevel !== "MINIMAL" && thinkingLevel !== "HIGH") {
      return undefined;
    }
    return { thinkingLevel };
  }

  if (Number(version[1]) === 2 && Number(version[2]) >= 5 && !/-image(?:-|$)/i.test(model)) {
    const thinkingBudget = THINKING_BUDGETS.get(effort);
    if (thinkingBudget === undefined || thinkingBudget === 0 && /^gemini-2\.5-pro(?:-|$)/i.test(model)) return undefined;
    return { thinkingBudget };
  }
  return undefined;
}

/** A picture, video or recording carried in the message itself (a data URL). */
function mediaData(value: unknown): GeminiInlineData | undefined {
  const url = typeof value === "string" ? value : nonempty(asObject(value)?.url);
  if (!url) return undefined;
  const match = /^data:((?:image|video|audio)\/[\w.+-]+);base64,([\s\S]+)$/i.exec(url);
  if (!match) return undefined;
  const data = match[2].replace(/\s/g, "");
  return data ? { mimeType: match[1], data } : undefined;
}

/** An `input_audio` part: base64 and the name of its format (wav, mp3 and the like). */
function audioData(value: unknown): GeminiInlineData | undefined {
  const audio = asObject(value);
  const data = nonempty(audio?.data)?.replace(/\s/g, "");
  const format = nonempty(audio?.format)?.toLowerCase();
  if (!data || !format || !/^[a-z0-9.+-]+$/.test(format)) return undefined;
  return { mimeType: `audio/${format === "mp3" ? "mpeg" : format}`, data };
}

function contentParts(content: unknown, allowMedia = false): GeminiPart[] {
  if (typeof content === "string") return content.length ? [{ text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts: GeminiPart[] = [];
  for (const value of content) {
    const part = asObject(value);
    if (!part) continue;
    if ((part.type === "text" || part.type === "input_text") && typeof part.text === "string" && part.text.length) {
      parts.push({ text: part.text });
    } else if (allowMedia) {
      const data = part.type === "input_audio" ? audioData(part.input_audio)
        : part.type === "image_url" || part.type === "input_image" ? mediaData(part.image_url)
        : part.type === "video_url" ? mediaData(part.video_url) : undefined;
      if (data) parts.push({ inlineData: data });
    }
  }
  return parts;
}

function toolArguments(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return asObject(value) ?? {};
  if (!value.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return asObject(parsed) ?? { value: parsed };
  } catch {
    return { raw: value };
  }
}

function toolResult(content: unknown): Record<string, unknown> {
  if (typeof content !== "string") return asObject(content) ?? { result: content ?? null };
  try {
    return asObject(JSON.parse(content)) ?? { result: content };
  } catch {
    return { result: content };
  }
}

function appendToolCalls(parts: GeminiPart[], calls: unknown, names: Map<string, string>): void {
  if (!Array.isArray(calls)) return;
  for (const value of calls) {
    const call = asObject(value);
    const fn = asObject(call?.function);
    const name = nonempty(fn?.name);
    if (!name) continue;
    const id = nonempty(call?.id);
    if (id) names.set(id, name);
    const google = asObject(asObject(call?.extra_content)?.google);
    const thoughtSignature = nonempty(google?.thought_signature);
    parts.push({
      functionCall: { ...(id ? { id } : {}), name, args: toolArguments(fn?.arguments) },
      ...(thoughtSignature ? { thoughtSignature } : {})
    });
  }
}

function translateMessages(messages: unknown): { system: GeminiPart[]; contents: GeminiContent[] } {
  const system: GeminiPart[] = [];
  const contents: GeminiContent[] = [];
  const names = new Map<string, string>();
  if (!Array.isArray(messages)) return { system, contents };
  for (const value of messages) {
    const message = asObject(value);
    if (!message) continue;
    const role = message.role;
    if (role === "system" || role === "developer") {
      system.push(...contentParts(message.content));
      continue;
    }
    if (role !== "user" && role !== "assistant" && role !== "tool") continue;
    const modelRole = role === "assistant" ? "model" : "user";
    const parts = contentParts(role === "tool" ? null : message.content, role === "user");
    if (role === "assistant") appendToolCalls(parts, message.tool_calls, names);
    if (role === "tool") {
      const id = nonempty(message.tool_call_id);
      const name = nonempty(message.name) ?? (id ? names.get(id) : undefined) ?? "tool";
      parts.push({ functionResponse: { ...(id ? { id } : {}), name, response: toolResult(message.content) } });
    }
    if (!parts.length) continue;
    const last = contents.at(-1);
    if (last?.role === modelRole) last.parts.push(...parts);
    else contents.push({ role: modelRole, parts });
  }
  return { system, contents };
}

function generationConfig(body: Record<string, unknown>, model: string, extras?: GeminiRequestExtras): GeminiGenerationConfig {
  const config: GeminiGenerationConfig = {};
  const numbers = {
    temperature: finiteNumber(body.temperature),
    topP: finiteNumber(body.top_p) ?? extras?.topP ?? finiteNumber(body.topP),
    topK: extras?.topK ?? finiteNumber(body.top_k) ?? finiteNumber(body.topK),
    maxOutputTokens: finiteNumber(body.max_completion_tokens) ?? finiteNumber(body.max_tokens)
  };
  for (const field of ["temperature", "topP", "topK", "maxOutputTokens"] as const) {
    if (numbers[field] !== undefined) config[field] = numbers[field];
  }
  if (typeof body.stop === "string") config.stopSequences = [body.stop];
  else if (Array.isArray(body.stop) && body.stop.every(value => typeof value === "string")) config.stopSequences = body.stop;
  const reasoning = extras?.reasoning ?? body.reasoning;
  const effort = body.reasoning_effort ?? (typeof reasoning === "string" ? reasoning : asObject(reasoning)?.effort);
  const thinking = buildGeminiThinkingConfig(model, effort);
  if (thinking) config.thinkingConfig = thinking;
  return config;
}

function functionDeclarations(tools: unknown): GeminiFunctionDeclaration[] {
  if (!Array.isArray(tools)) return [];
  const declarations: GeminiFunctionDeclaration[] = [];
  for (const value of tools) {
    const tool = asObject(value);
    if (tool?.type !== "function") continue;
    const fn = asObject(tool.function);
    const name = nonempty(fn?.name);
    if (!name) continue;
    const description = nonempty(fn?.description);
    const parameters = sanitizeGeminiSchema(fn?.parameters);
    declarations.push({ name, ...(description ? { description } : {}), ...(parameters ? { parameters } : {}) });
  }
  return declarations;
}

function toolChoice(value: unknown): GeminiFunctionCallingConfig | undefined {
  if (value === "auto") return { mode: "AUTO" };
  if (value === "none") return { mode: "NONE" };
  if (value === "required") return { mode: "ANY" };
  const choice = asObject(value);
  const name = choice?.type === "function" && nonempty(asObject(choice.function)?.name);
  return name ? { mode: "ANY", allowedFunctionNames: [name] } : undefined;
}

export function toGeminiNativeRequest(body: Record<string, unknown>, options: {
  nativeModel: string; safetyMode: GeminiSafetyMode; extras?: GeminiRequestExtras;
}): GeminiGenerateContentRequest {
  const { system, contents } = translateMessages(body.messages);
  const config = generationConfig(body, options.nativeModel, options.extras);
  const declarations = functionDeclarations(body.tools);
  const choice = declarations.length ? toolChoice(body.tool_choice) : undefined;
  return {
    contents,
    ...(system.length ? { systemInstruction: { parts: system } } : {}),
    ...(Object.keys(config).length ? { generationConfig: config } : {}),
    ...(declarations.length ? { tools: [{ functionDeclarations: declarations }] } : {}),
    ...(choice ? { toolConfig: { functionCallingConfig: choice } } : {}),
    ...(options.safetyMode === "off" ? {
      safetySettings: GEMINI_SAFETY_CATEGORIES.map(category => ({ category, threshold: "BLOCK_NONE" }))
    } : {})
  };
}
