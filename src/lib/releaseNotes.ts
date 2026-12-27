export type ReleaseSpan = { type: "text" | "bold" | "code"; text: string };

export type ReleaseBlock =
  | { type: "heading" | "paragraph"; spans: ReleaseSpan[] }
  | { type: "list"; items: ReleaseSpan[][] };

function inline(text: string): ReleaseSpan[] {
  const spans: ReleaseSpan[] = [];
  let start = 0;
  // Only consume paired delimiters. Everything between matches stays literal.
  for (const match of text.matchAll(/\*\*(.+?)\*\*|`([^`]+)`/g)) {
    if (match.index > start) {
      spans.push({ type: "text", text: text.slice(start, match.index) });
    }
    spans.push(
      match[1] !== undefined
        ? { type: "bold", text: match[1] }
        : { type: "code", text: match[2] },
    );
    start = match.index + match[0].length;
  }
  if (start < text.length) spans.push({ type: "text", text: text.slice(start) });
  return spans;
}

function repeatsVersion(title: string, version: string): boolean {
  const label = title.replace(/^(?:what['’]s new in\s+|cutdown\s+)?v?/i, "");
  return label === version.replace(/^v/i, "");
}

export function parseReleaseNotes(notes: string, version: string): ReleaseBlock[] {
  const blocks: ReleaseBlock[] = [];
  const lines = notes.trim().split(/\r?\n/).map((line) => line.trim());
  let paragraph: string[] = [];
  let list: ReleaseSpan[][] = [];

  function flush() {
    if (paragraph.length) {
      blocks.push({ type: "paragraph", spans: inline(paragraph.join(" ")) });
      paragraph = [];
    }
    if (list.length) {
      blocks.push({ type: "list", items: list });
      list = [];
    }
  }

  for (const [index, line] of lines.entries()) {
    const heading = /^#{1,3}\s+(.+)$/.exec(line);
    const bullet = /^[-*•]\s+(.+)$/.exec(line);
    if (!line || heading) {
      flush();
      if (heading && !(index === 0 && repeatsVersion(heading[1], version))) {
        blocks.push({ type: "heading", spans: inline(heading[1]) });
      }
    } else if (bullet) {
      if (paragraph.length) flush();
      list.push(inline(bullet[1]));
    } else {
      if (list.length) flush();
      paragraph.push(line);
    }
  }
  flush();
  return blocks;
}
