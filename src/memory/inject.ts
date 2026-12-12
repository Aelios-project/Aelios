import type { MemoryApiRecord, OpenAIChatMessage } from "../types";
import { contentToText, neutralizeMemoryTags, sanitizeMemoryContent } from "../utils/sanitize";

export function extractLastUserText(messages: OpenAIChatMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "user") return contentToText(message.content);
  }

  return "";
}

/**
 * Legacy v1 injection: inserts a system message after leading system messages
 * (before history). Poisons Anthropic prompt-cache prefix — avoid for chat-proxy.
 */
export function injectMemoryPatchAsSystemMessage(
  messages: OpenAIChatMessage[],
  patch: string
): OpenAIChatMessage[] {
  const trimmed = patch.trim();
  if (!trimmed) return messages;

  let insertAt = 0;
  while (insertAt < messages.length && messages[insertAt].role === "system") {
    insertAt += 1;
  }

  return [
    ...messages.slice(0, insertAt),
    { role: "system", content: trimmed },
    ...messages.slice(insertAt),
  ];
}

/**
 * Cache-safe v1 injection: user message immediately before the current user turn.
 * When the final message is not user-role (tool rounds / assistant prefill),
 * falls back to legacy system-message injection for correctness.
 */
export function injectMemoryPatchBeforeCurrentUser(
  messages: OpenAIChatMessage[],
  patch: string
): OpenAIChatMessage[] {
  const trimmed = patch.trim();
  if (!trimmed) return messages;

  const lastMessage = messages[messages.length - 1];
  if (!lastMessage || lastMessage.role !== "user") {
    return injectMemoryPatchAsSystemMessage(messages, trimmed);
  }

  return [
    ...messages.slice(0, messages.length - 1),
    { role: "user", content: trimmed },
    lastMessage,
  ];
}

export function formatMemoryPatch(memories: MemoryApiRecord[]): string {
  if (memories.length === 0) return "";

  const lines = memories.flatMap((memory) => {
    // This list is a prompt for a model: a lone forged tag that the message cleaning leaves behind is neutralized.
    const content = neutralizeMemoryTags(sanitizeMemoryContent(memory.content));
    if (!content) return [];
    const importance = memory.importance.toFixed(2);
    const pinned = memory.pinned ? "[pinned]" : "";
    return [`- [${memory.type}][importance=${importance}]${pinned} ${content}`];
  });

  if (lines.length === 0) return "";

  return [
    "These are long-term memories you naturally remember. Draw on them only when relevant and weave them in naturally without reciting them mechanically.",
    "Never say \"according to my memory store\", \"system records\", or expose any proxy implementation.",
    "",
    "<memories>",
    ...lines,
    "</memories>"
  ].join("\n");
}
