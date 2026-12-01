import { object } from "./config";
import type { Body } from "./protocol";

export const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

export function isThoughtSignatureError(detail: string): boolean {
  return /INVALID_THOUGHT_SIGNATURE|thought[_ ]signature|thoughtSignature/i.test(detail);
}

export interface LearnedThoughtSignatures {
  signatures: Set<string>;
  fillMissing: boolean;
}

// Learn per destination so another upstream can still accept a signature this one rejected.
export const rejectedThoughtSignatures = new Map<string, LearnedThoughtSignatures>();
export function forgetRejectedThoughtSignatures(): void { rejectedThoughtSignatures.clear(); }

function signatures(node: unknown): string[] {
  if (!object(node)) return [];
  return [node.thought_signature, node.extra_content?.google?.thought_signature]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
}

function messageSignatures(message: Body): string[] {
  const parts: unknown[] = Array.isArray(message.content) ? message.content : [];
  const calls: unknown[] = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  return [message, ...parts, ...calls].flatMap(signatures);
}

function unsignedCalls(message: Body): [Body, ...unknown[]] | undefined {
  const calls: unknown[] = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const [first, ...rest] = calls;
  if (message.role === "assistant" && object(first) && !calls.some(call => signatures(call).length)) {
    return [first, ...rest];
  }
}

function withSignature(node: Body, placeholder: boolean): Body {
  const extra = object(node.extra_content) ? node.extra_content : undefined;
  const google = object(extra?.google) ? extra.google : undefined;
  const nestedSignature = google && Object.hasOwn(google, "thought_signature");
  if (!Object.hasOwn(node, "thought_signature") &&
    (placeholder ? google?.thought_signature === SKIP_THOUGHT_SIGNATURE : !nestedSignature)) return node;

  const next = { ...node };
  delete next.thought_signature;
  if (placeholder) {
    next.extra_content = { ...extra, google: { ...google, thought_signature: SKIP_THOUGHT_SIGNATURE } };
  } else if (nestedSignature) {
    const cleanGoogle = { ...google };
    delete cleanGoogle.thought_signature;
    const cleanExtra = { ...extra };
    if (Object.keys(cleanGoogle).length) cleanExtra.google = cleanGoogle;
    else delete cleanExtra.google;
    if (Object.keys(cleanExtra).length) next.extra_content = cleanExtra;
    else delete next.extra_content;
  }
  return next;
}

function stripSignatures(parts: unknown, signFirst = false): unknown {
  if (!Array.isArray(parts)) return parts;
  const next = parts.map((part: unknown, index: number) => object(part) ? withSignature(part, signFirst && index === 0) : part);
  return next.some((part, index) => part !== parts[index]) ? next : parts;
}

const REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_details"];

function stripMessage(message: Body): Body {
  const assistant = message.role === "assistant";
  const clean = withSignature(message, false);
  const content = stripSignatures(message.content);
  const calls = stripSignatures(message.tool_calls, assistant);
  const reasoning = assistant && REASONING_FIELDS.some(key => Object.hasOwn(message, key));
  if (clean === message && content === message.content && calls === message.tool_calls && !reasoning) return message;

  const next = { ...clean };
  if (content !== message.content) next.content = content;
  if (calls !== message.tool_calls) next.tool_calls = calls;
  if (reasoning) for (const key of REASONING_FIELDS) delete next[key];
  return next;
}

function rewriteMessages(body: Body, rewrite: (message: Body) => Body): boolean {
  const { messages } = body;
  if (!Array.isArray(messages)) return false;
  const next = messages.map((message: unknown) => object(message) ? rewrite(message) : message);
  if (!next.some((message, index) => message !== messages[index])) return false;
  body.messages = next;
  return true;
}

export function prepareThoughtSignatures(key: string, body: Body): boolean {
  const known = rejectedThoughtSignatures.get(key);
  if (!known) return false;
  return rewriteMessages(body, message => {
    if (messageSignatures(message).some(signature => known.signatures.has(signature))) return stripMessage(message);
    const calls = known.fillMissing ? unsignedCalls(message) : undefined;
    if (!calls) return message;
    const [first, ...rest] = calls;
    return { ...message, tool_calls: [withSignature(first, true), ...rest] };
  });
}

function remember(key: string, rejected: Set<string>, fillMissing: boolean): void {
  if (!rejected.size && !fillMissing) return;
  const known = rejectedThoughtSignatures.get(key) ?? { signatures: new Set<string>(), fillMissing: false };
  for (const signature of rejected) {
    if (known.signatures.has(signature)) continue;
    if (known.signatures.size >= 256) {
      const oldest = known.signatures.values().next().value;
      if (oldest !== undefined) known.signatures.delete(oldest);
    }
    known.signatures.add(signature);
  }
  if (!rejectedThoughtSignatures.has(key) && rejectedThoughtSignatures.size >= 64) {
    const oldest = rejectedThoughtSignatures.keys().next().value;
    if (oldest !== undefined) rejectedThoughtSignatures.delete(oldest);
  }
  known.fillMissing ||= fillMissing;
  rejectedThoughtSignatures.set(key, known);
}

/** An error can name only the first failure. Clear all old reasoning and signatures for the retry. */
export function stripThoughtSignaturesOnError(key: string, body: Body, detail = ""): boolean {
  const rejected = new Set<string>();
  let fillMissing = /missing/i.test(detail);
  const changed = rewriteMessages(body, message => {
    for (const signature of messageSignatures(message)) {
      if (signature !== SKIP_THOUGHT_SIGNATURE) rejected.add(signature);
    }
    fillMissing ||= !!unsignedCalls(message);
    return stripMessage(message);
  });
  if (changed) remember(key, rejected, fillMissing);
  return changed;
}
