export interface SseParseResult {
  events: string[];
  rest: string;
}

// Each separator's next position is searched once and kept until `start` passes it. Searching both from every
// event start was quadratic on a large input: with no CRLF separator at all, every event scanned to the end for
// one. The record reads a reply in 64 KiB blocks of a few hundred events, so that cost now matters. A position
// kept from an earlier search is still the first one at or after `start` whenever it is >= start (nothing lay in
// between), and -1 stays -1, so the events and the rest are exactly those of searching every time.
export function splitSseEvents(input: string): SseParseResult {
  const events: string[] = [];
  let start = 0;
  let nextLf = input.indexOf("\n\n");
  let nextCrLf = input.indexOf("\r\n\r\n");

  for (;;) {
    if (nextLf !== -1 && nextLf < start) nextLf = input.indexOf("\n\n", start);
    if (nextCrLf !== -1 && nextCrLf < start) nextCrLf = input.indexOf("\r\n\r\n", start);

    let next = -1;
    let separatorLength = 0;

    if (nextLf !== -1 && (nextCrLf === -1 || nextLf < nextCrLf)) {
      next = nextLf;
      separatorLength = 2;
    } else if (nextCrLf !== -1) {
      next = nextCrLf;
      separatorLength = 4;
    }

    if (next === -1) break;

    events.push(input.slice(start, next));
    start = next + separatorLength;
  }

  return {
    events,
    rest: input.slice(start)
  };
}

export function getSseData(event: string): string | null {
  const dataLines = event
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trimStart());

  if (dataLines.length === 0) return null;
  return dataLines.join("\n");
}
