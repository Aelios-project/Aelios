// Deterministic samples for the message-mode regression check (cleanMessageText must stay byte-for-byte as on main).
// Atoms cover every branch of cleanMessageText: transport envelopes with attributes and HTML entities, instruction
// blocks closed and unclosed, nested across lines, self-closing tags, sender headers, machine prose, delivery receipts,
// code fences, long text, CRLF and hidden characters.
export const MESSAGE_ATOMS = [
  "<system>", "</system>", "<system-reminder>", "</system-reminder>", "<task-list>", "</task-list>", "<time_reminder>",
  "<Hook_a/>", "<recap>", "</recap>", "<wecom from=1 msg_id=2>", "</wecom>", "\n", "\r\n", "  ", "a", "中",
  "👨\u200D👩\u200D👧", "\u200B", "\u202E", "已回她", "recap: <x>",
  "&lt;", "&gt;", "&amp;", "&quot;", "&#39;", "&lt;system&gt;", "&amp;lt;",
  "```", "```ts\n", "\n```\n",
  '<system a="<">', '<system-reminder kind="x">', '<wecom from="1" msg_id="2">', "<message sender=1 msg_id=2>",
  "<message>", "</message>", "<x a='>'>", "<weixin>", "</weixin>", "<local-command-stdout>", "</local-command-stdout>",
  "<command-name>/clear</command-name>", "<a/>", "<agent_x/>",
  "长".repeat(400), "word ".repeat(120),
  "<system>\n<system>\n", "\n</system>\n</system>", "<recap>\n<recap>\n</recap>", "<time_reminder>now|用户话题",
  "from=1 msg_id=2\n", "sender: a message_id: 3\n", "user stepped away; returning. recap: ", "recap: <",
  "today: 2026-01-01 current working directory /x", "已发送。", "\t", "   \n", "\n\n\n"
];

export function messageSamples(count: number, seed = 20261212, maxAtoms = 10): string[] {
  let state = seed;
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  return Array.from({ length: count }, () =>
    Array.from({ length: 1 + Math.floor(next() * maxAtoms) }, () => MESSAGE_ATOMS[Math.floor(next() * MESSAGE_ATOMS.length)]).join(""));
}
