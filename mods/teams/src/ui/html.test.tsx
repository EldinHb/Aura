// @vitest-environment jsdom
// Message bodies are other people's HTML: nothing in them may run, load, style the page or
// link anywhere but http(s) and mailto.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { opened } from "../test/host";
import { renderBody, safeHref } from "./html";

function html(content: string) {
  const { container } = render(<div data-testid="body">{renderBody(content, true)}</div>);
  return container.firstElementChild as HTMLElement;
}

/** Every attribute left on an element inside the rendered body. */
function attributes(root: HTMLElement): string[] {
  return [...root.querySelectorAll("*")].flatMap((el) => [...el.attributes].map((a) => `${el.localName}[${a.name}=${a.value}]`));
}

describe("renderBody", () => {
  afterEach(() => {
    cleanup();
    opened.length = 0;
  });

  it("keeps allowed formatting", () => {
    const root = html("<p>Hi <b>bold</b> <strong>strong</strong> <i>it</i> <em>em</em> <u>u</u> <s>s</s></p><ul><li>one</li></ul><ol><li>two</li></ol><pre><code>x = 1</code></pre><blockquote>quoted</blockquote>line<br>break");
    for (const tag of ["p", "b", "strong", "i", "em", "u", "s", "ul", "ol", "li", "pre", "code", "blockquote", "br"]) expect(root.querySelector(tag), tag).not.toBeNull();
    expect(root.textContent).toContain("Hi bold strong it em u s");
  });

  it("drops scripts, styles, frames, forms, svg and math with their content", () => {
    const root = html(`ok<script>window.pwned=1</script><style>body{display:none}</style><iframe src="https://evil.example"></iframe><object data="x.swf"></object><embed src="x"><svg onload="alert(1)"><script>alert(2)</script><a href="javascript:alert(3)">s</a></svg><math><mi>x</mi></math><form action="https://evil.example"><input value="v"><button>b</button></form><template><img src=x onerror=alert(4)></template><noscript>ns</noscript>`);
    expect(root.textContent).toBe("ok");
    expect(root.querySelectorAll("script, style, iframe, object, embed, svg, math, form, input, button, template, noscript")).toHaveLength(0);
    expect((window as unknown as { pwned?: number }).pwned).toBeUndefined();
  });

  it("leaves no attributes but a safe link's own", () => {
    const root = html(`<p style="color:red" class="x" id="y" onclick="alert(1)" data-x="1">p</p><span style="position:fixed;inset:0">overlay</span><div onmouseover="alert(1)">d</div><b title="t" aria-hidden="true">b</b>`);
    expect(attributes(root)).toEqual([]);
    expect(root.textContent).toBe("poverlaydb");
  });

  it("shows images not hosted by Teams as a placeholder, never loaded; http(s) ones get an Open link", () => {
    const root = html(`<img src="https://evil.example/track.gif" onerror="alert(1)" alt="chart"><img src="data:image/png;base64,AAAA"><img src="javascript:alert(1)"><img src="//evil.example/x.png">`);
    expect(root.querySelectorAll("img")).toHaveLength(0);
    expect(root.textContent).toBe("[chart]Open[image][image][image]");
    const links = [...root.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://evil.example/track.gif"]);
    fireEvent.click(links[0]);
    expect(opened).toEqual(["https://evil.example/track.gif"]);
  });

  it("allows http, https and mailto links only, opened outside Aura", () => {
    const root = html(`<a href="https://example.com/a" target="_self" onclick="x()">web</a> <a href="mailto:a@example.com">mail</a> <a href="javascript:alert(1)">js</a> <a href="JaVaScRiPt:alert(1)">js2</a> <a href="java&#10;script:alert(1)">js3</a> <a href=" javascript:alert(1)">js4</a> <a href="data:text/html,<script>alert(1)</script>">data</a> <a href="vbscript:x">vb</a> <a href="/relative">rel</a> <a href="file:///etc/passwd">file</a>`);
    const links = [...root.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://example.com/a", "mailto:a@example.com"]);
    for (const a of links) expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    expect(root.textContent).toContain("js js2 js3 js4 data vb rel file");
    fireEvent.click(links[0]);
    expect(opened).toEqual(["https://example.com/a"]);
  });

  it("renders Teams' own tags: mentions, emoji, attachments", () => {
    const root = html(`<p><at id="0">Bob Example</at> look <emoji id="1f600" alt="😀" title="Smile"></emoji><attachment id="abc"></attachment></p>`);
    expect(root.querySelector(".teams-mention")?.textContent).toBe("Bob Example");
    expect(root.textContent).toBe("Bob Example look 😀");
    expect(attributes(root)).toEqual(["span[class=teams-mention]"]);
  });

  it("keeps the text of unknown tags and bounds nesting", () => {
    expect(html("<font color=red>old</font><table><tr><td>a</td><td>b</td></tr></table><custom-el x=1>c</custom-el>").textContent).toBe("olda b c");
    const deep = `${"<span>".repeat(500)}deep${"</span>".repeat(500)}`;
    expect(html(deep).textContent).toBe("deep");
  });

  it("tags named after Object's own properties are plain text, not Object's", () => {
    const root = html("<constructor>a</constructor><__proto__>b</__proto__><toString>c</toString><hasOwnProperty>d</hasOwnProperty><valueOf>e</valueOf><p constructor=\"x\" __proto__=\"y\">f</p>");
    // "<__proto__>" is no tag to an HTML parser (a tag starts with a letter): it stays text.
    expect(root.textContent).toBe("a<__proto__>bcdef");
    expect(attributes(root)).toEqual([]);
  });

  it("renders text bodies as text, markup and all", () => {
    const { container } = render(<div>{renderBody("<b>not bold</b>\nline two", false)}</div>);
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toBe("<b>not bold</b>\nline two");
  });
});

describe("safeHref", () => {
  it("accepts http(s) and mailto, nothing else", () => {
    expect(safeHref("https://example.com")).toBe("https://example.com/");
    expect(safeHref("http://example.com/x?y=1")).toBe("http://example.com/x?y=1");
    expect(safeHref("mailto:a@example.com")).toBe("mailto:a@example.com");
    for (const bad of ["javascript:alert(1)", "\tjavascript:alert(1)", "java\u0000script:alert(1)", "data:text/html,x", "blob:https://x/y", "ftp://x", "/rel", "", null]) expect(safeHref(bad), String(bad)).toBeNull();
  });
});
