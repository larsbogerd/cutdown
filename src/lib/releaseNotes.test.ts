import { describe, expect, it } from "vitest";
import { parseReleaseNotes } from "./releaseNotes";

const parse = (notes: string) => parseReleaseNotes(notes, "0.2.1");
const text = (text: string) => ({ type: "text", text });
const bold = (text: string) => ({ type: "bold", text });
const code = (text: string) => ({ type: "code", text });

describe("parseReleaseNotes", () => {
  it("renders v0.2.1 release bullets without repeating the version", () => {
    const notes = [
      "## What's new in v0.2.1",
      "",
      "- **WebM export (#22):** Export `.webm` with VP9 or AV1 video and constrained-VBR Opus audio, plus a one-click **Web — Compact WebM** preset.",
      "- **Preview audio controls (#30):** Preview-only mute toggle (`M`) and volume slider in the timeline bar (never changes exported audio).",
    ].join("\r\n");
    expect(parse(notes)).toEqual([
      {
        type: "list",
        items: [
          [
            bold("WebM export (#22):"),
            text(" Export "),
            code(".webm"),
            text(" with VP9 or AV1 video and constrained-VBR Opus audio, plus a one-click "),
            bold("Web — Compact WebM"),
            text(" preset."),
          ],
          [
            bold("Preview audio controls (#30):"),
            text(" Preview-only mute toggle ("),
            code("M"),
            text(") and volume slider in the timeline bar (never changes exported audio)."),
          ],
        ],
      },
    ]);
  });

  it.each(["# Cutdown v0.2.1", "## 0.2.1", "### What’s new in v0.2.1"])(
    "removes a leading %s",
    (title) => expect(parseReleaseNotes("\n" + title, "v0.2.1")).toEqual([]),
  );

  it("keeps other versions, descriptive titles and later version headings", () => {
    expect(parse("# v0.2.0\n## 0.2.1 highlights\n## 0.2.1")).toEqual([
      { type: "heading", spans: [text("v0.2.0")] },
      { type: "heading", spans: [text("0.2.1 highlights")] },
      { type: "heading", spans: [text("0.2.1")] },
    ]);
  });

  it("groups bullets and wrapped paragraphs across sections", () => {
    expect(parse("### Added\n* One\n• Two\n### Fixed\nTry **this**\nwith `M`.\n\nDone.")).toEqual([
      { type: "heading", spans: [text("Added")] },
      { type: "list", items: [[text("One")], [text("Two")]] },
      { type: "heading", spans: [text("Fixed")] },
      { type: "paragraph", spans: [text("Try "), bold("this"), text(" with "), code("M"), text(".")] },
      { type: "paragraph", spans: [text("Done.")] },
    ]);
  });

  it("parses heading spans and keeps code contents literal", () => {
    expect(parse("# **Try** `**this**`")).toEqual([
      { type: "heading", spans: [bold("Try"), text(" "), code("**this**")] },
    ]);
  });

  it.each(["unfinished **bold", "open `code", "<img src=x>", "#### Deep"])(
    "preserves literal text in %s",
    (line) => expect(parse(line)).toEqual([{ type: "paragraph", spans: [text(line)] }]),
  );

  it.each(["", "  \r\n \t"])("ignores empty notes %j", (notes) => {
    expect(parse(notes)).toEqual([]);
  });
});
