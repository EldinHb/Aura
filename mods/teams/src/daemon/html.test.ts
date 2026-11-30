import { describe, expect, it } from "vitest";
import { decodeEntities, escapeHtml, htmlToText, textToHtml, truncate } from "./html";

describe("htmlToText", () => {
  it("turns blocks into lines and drops tags", () => {
    expect(htmlToText("<p>Hello <b>there</b></p><p>Second&nbsp;line<br>third</p>")).toBe("Hello there\nSecond line\nthird");
  });

  it("keeps mentions' names, emoji and marks images; drops attachment placeholders", () => {
    const html = '<p><at id="0">Ann Example</at> look <emoji id="smile" alt="🙂" title="Smile"></emoji> <img src="x" alt="image"><attachment id="abc"></attachment></p>';
    expect(htmlToText(html)).toBe("Ann Example look 🙂 [image]");
  });

  it("lists items and decodes entities", () => {
    expect(htmlToText("<ul><li>a &amp; b</li><li>&lt;c&gt; &#39;d&#x27;</li></ul>")).toBe("• a & b\n• <c> 'd'");
  });

  it("ignores scripts, styles and comments", () => {
    expect(htmlToText("<style>p{}</style><!-- x --><script>alert(1)</script>ok")).toBe("ok");
  });

  it("leaves unknown entities alone", () => {
    expect(decodeEntities("&bogus; &#0; &amp;")).toBe("&bogus; &#0; &");
  });
});

describe("textToHtml", () => {
  it("escapes everything and keeps line breaks", () => {
    expect(textToHtml(`<script>"x" & 'y'</script>\r\nnext`)).toBe("&lt;script&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/script&gt;<br>next");
    expect(escapeHtml("a<b")).toBe("a&lt;b");
  });
});

describe("truncate", () => {
  it("cuts at a word with an ellipsis", () => {
    expect(truncate("short", 10)).toBe("short");
    expect(truncate("the quick brown fox jumps", 12)).toBe("the quick…");
    expect(truncate("abcdefghijklmnop", 5)).toBe("abcd…");
  });
});
