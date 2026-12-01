// @vitest-environment jsdom
// Cards are other people's JSON: nothing in them may inject HTML, run, load, or link anywhere
// but http(s) and mailto; deep or huge cards are cut off; unknown content says so.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { opened } from "../test/host";
import { Card, MAX_CARD_DEPTH, MAX_CARD_ELEMENTS, MAX_TEXT_NODES, markdownLite, type CardContext } from "./cards";

const ADAPTIVE = "application/vnd.microsoft.card.adaptive";
const ctx: CardContext = {
  image: (url, alt) => <span className="test-image" data-url={url ?? ""}>{alt || "image"}</span>,
  teamsUrl: "https://teams.microsoft.com/l/chat/c1/0",
};

function card(body: unknown[], actions: unknown[] = [], contentType = ADAPTIVE) {
  const { container } = render(<Card contentType={contentType} content={JSON.stringify({ type: "AdaptiveCard", version: "1.5", body, actions })} ctx={ctx} />);
  return container.firstElementChild as HTMLElement;
}

describe("Card", () => {
  afterEach(() => {
    cleanup();
    opened.length = 0;
  });

  it("renders text blocks with size, weight, subtle and wrap, and markdown-lite", () => {
    const root = card([
      { type: "TextBlock", text: "Build **failed** on _main_", size: "Large", weight: "Bolder", isSubtle: true, wrap: true },
      { type: "TextBlock", text: "one line" },
    ]);
    const [first, second] = root.querySelectorAll(".teams-card-text");
    expect(first.className).toContain("teams-card-size-large");
    expect(first.className).toContain("teams-card-weight-bolder");
    expect(first.className).toContain("teams-card-subtle");
    expect(first.className).not.toContain("teams-card-nowrap");
    expect(first.querySelector("strong")?.textContent).toBe("failed");
    expect(first.querySelector("em")?.textContent).toBe("main");
    expect(second.className).toContain("teams-card-nowrap");
  });

  it("renders containers, columns, facts, rich text, images and image sets", () => {
    const root = card([
      { type: "Container", style: "emphasis", items: [{ type: "TextBlock", text: "in container" }] },
      { type: "ColumnSet", columns: [{ type: "Column", width: "auto", items: [{ type: "TextBlock", text: "left" }] }, { type: "Column", width: 2, items: [{ type: "TextBlock", text: "right" }] }] },
      { type: "FactSet", facts: [{ title: "Status", value: "**Done**" }, { title: "Owner", value: "Ann" }] },
      { type: "RichTextBlock", inlines: [{ type: "TextRun", text: "bold run", weight: "Bolder" }, " plain ", { type: "TextRun", text: "link run", selectAction: { type: "Action.OpenUrl", url: "https://example.com/x" } }] },
      { type: "Image", url: "https://example.com/a.png", altText: "logo" },
      { type: "ImageSet", images: [{ type: "Image", url: "https://example.com/1.png" }, { type: "Image", url: "https://example.com/2.png" }] },
    ]);
    expect(root.querySelector(".teams-card-style-emphasis")?.textContent).toBe("in container");
    expect([...root.querySelectorAll(".teams-card-column")].map((c) => c.textContent)).toEqual(["left", "right"]);
    expect([...root.querySelectorAll("dt")].map((d) => d.textContent)).toEqual(["Status", "Owner"]);
    expect(root.querySelector("dd strong")?.textContent).toBe("Done");
    expect(root.querySelector(".teams-card-weight-bolder")?.textContent).toBe("bold run");
    expect(root.querySelector("a")?.getAttribute("href")).toBe("https://example.com/x");
    expect([...root.querySelectorAll(".test-image")].map((i) => i.getAttribute("data-url"))).toEqual(["https://example.com/a.png", "https://example.com/1.png", "https://example.com/2.png"]);
  });

  it("Action.OpenUrl opens http(s)/mailto outside; Submit, ShowCard, Execute are disabled with Open in Teams", () => {
    const root = card([{ type: "ActionSet", actions: [{ type: "Action.OpenUrl", title: "Docs", url: "https://example.com/docs" }, { type: "Action.Submit", title: "Approve" }] }],
      [{ type: "Action.ShowCard", title: "More" }, { type: "Action.Execute", title: "Run" }, { type: "Action.OpenUrl", title: "Mail", url: "mailto:a@example.com" }]);
    fireEvent.click(screen.getByRole("button", { name: "Docs" }));
    fireEvent.click(screen.getByRole("button", { name: "Mail" }));
    expect(opened).toEqual(["https://example.com/docs", "mailto:a@example.com"]);
    for (const name of ["Approve", "More", "Run"]) expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByRole("link", { name: "Open in Teams" })[0].getAttribute("href")).toBe("https://teams.microsoft.com/l/chat/c1/0");
    expect(root.querySelectorAll(".teams-card-actions")).toHaveLength(2);
  });

  it("refuses javascript:, data: and other links everywhere", () => {
    const bad = ["javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "java\nscript:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:x", "file:///etc/passwd", "/relative"];
    const root = card(
      [
        { type: "TextBlock", text: bad.map((u, i) => `[t${i}](${u})`).join(" ") },
        { type: "RichTextBlock", inlines: bad.map((url) => ({ type: "TextRun", text: "run", selectAction: { type: "Action.OpenUrl", url } })) },
        { type: "ActionSet", actions: bad.map((url, i) => ({ type: "Action.OpenUrl", title: `a${i}`, url })) },
      ],
    );
    expect(root.querySelectorAll("a[href]").length).toBe(1); // only "Open in Teams"
    for (const b of screen.getAllByRole("button")) {
      expect((b as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(b);
    }
    expect(opened).toEqual([]);
  });

  it("never injects HTML from text", () => {
    const root = card([
      { type: "TextBlock", text: "<img src=x onerror=alert(1)><script>alert(2)</script><b>not bold</b>" },
      { type: "FactSet", facts: [{ title: "<iframe src=https://evil.example>", value: "<a href='javascript:x'>x</a>" }] },
    ]);
    expect(root.querySelectorAll("img, script, iframe, b, a")).toHaveLength(0);
    expect(root.textContent).toContain("<script>alert(2)</script>");
  });

  it("prototype keys find nothing of Object's", () => {
    const content = `{"type":"AdaptiveCard","body":[{"type":"constructor","text":"a"},{"type":"__proto__"},{"type":"toString"},{"type":"hasOwnProperty"},
      {"type":"TextBlock","text":"ok","size":"constructor","weight":"__proto__","color":"toString"},{"__proto__":{"type":"TextBlock","text":"polluted"}},
      {"type":"Container","items":{"length":2,"0":{"type":"TextBlock","text":"not an array"}}}],"__proto__":{"body":[{"type":"TextBlock","text":"x"}]}}`;
    render(<Card contentType={ADAPTIVE} content={content} ctx={ctx} />);
    expect(screen.getByText("ok").className).toContain("teams-card-size-default");
    expect(screen.queryByText("polluted")).toBeNull();
    expect(screen.queryByText("not an array")).toBeNull();
    expect(screen.getAllByText(/Unsupported card content/).length).toBeGreaterThanOrEqual(4);
    expect(({} as Record<string, unknown>).type).toBeUndefined();
  });

  it("cuts off deep nesting and huge cards", () => {
    // Built as text: JSON.stringify of a 5,000-level object runs out of stack on CI.
    const n = 5000;
    const deep = '{"type":"Container","items":['.repeat(n) + '{"type":"TextBlock","text":"bottom"}' + "]}".repeat(n);
    const { container } = render(
      <Card contentType={ADAPTIVE} content={`{"type":"AdaptiveCard","version":"1.5","body":[${deep}],"actions":[]}`} ctx={ctx} />,
    );
    const root = container.firstElementChild as HTMLElement;
    expect(root.textContent).not.toContain("bottom");
    expect(root.querySelectorAll(".teams-card-container").length).toBeLessThanOrEqual(MAX_CARD_DEPTH);
    expect(screen.getByText(/nested too deep/)).toBeTruthy();
    cleanup();
    const many = card(Array.from({ length: 5000 }, (_, i) => ({ type: "TextBlock", text: `t${i}` })));
    expect(many.querySelectorAll(".teams-card-text").length).toBeLessThanOrEqual(400);
    cleanup();
    render(<Card contentType={ADAPTIVE} content={`{"type":"AdaptiveCard","body":[{"type":"TextBlock","text":"${"x".repeat(300_000)}"}]}`} ctx={ctx} />);
    expect(screen.getByText(/unreadable card/)).toBeTruthy();
  });

  it("one budget for every entry visited, primitives included: nothing past it is visited", () => {
    let images = 0;
    const counting: CardContext = { ...ctx, image: () => { images++; return <span className="test-image" />; } };
    const primitives = Array.from({ length: 32_000 }, (_, i) => [null, 1, "x", true, [], 0][i % 6]);
    const { container } = render(<Card contentType={ADAPTIVE} ctx={counting}
      content={{ type: "AdaptiveCard", body: [...primitives, { type: "Image", url: "https://example.com/after.png" }, { type: "TextBlock", text: "after" }] }} />);
    expect(images).toBe(0);
    expect(container.textContent).not.toContain("after");
    expect(screen.getByText("The rest of this card is too large to show here")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Open in Teams" })).toHaveLength(1);
    cleanup();

    images = 0;
    render(<Card contentType={ADAPTIVE} ctx={counting}
      content={{ type: "AdaptiveCard", body: Array.from({ length: 32_000 }, () => ({ type: "Image", url: "https://example.com/i.png" })) }} />);
    expect(images).toBe(MAX_CARD_ELEMENTS);
    cleanup();

    const runs = render(<Card contentType={ADAPTIVE} ctx={ctx}
      content={{ type: "AdaptiveCard", body: [{ type: "RichTextBlock", inlines: Array.from({ length: 32_000 }, () => "y") },
        { type: "FactSet", facts: Array.from({ length: 32_000 }, () => ({ title: "t", value: "v" })) },
        { type: "ColumnSet", columns: Array.from({ length: 32_000 }, () => 7) }] }} />);
    expect((runs.container.textContent?.match(/y/g) ?? []).length).toBeLessThan(MAX_CARD_ELEMENTS);
    expect(runs.container.querySelectorAll("dt").length).toBe(0);
    cleanup();

    const hero = render(<Card contentType="application/vnd.microsoft.card.hero" ctx={counting}
      content={{ title: "h", images: Array.from({ length: 32_000 }, () => ({ url: "https://example.com/h.png" })), buttons: Array.from({ length: 32_000 }, () => null) }} />);
    expect(hero.container.querySelectorAll("button").length).toBe(0);
  });

  it("one text makes a bounded number of nodes", () => {
    const { container } = render(<p>{markdownLite(Array.from({ length: 3000 }, (_, i) => `**b${i}**`).join("\n"))}</p>);
    expect(container.querySelectorAll("strong, br").length).toBeLessThanOrEqual(MAX_TEXT_NODES);
    expect(container.textContent).toContain("**b2999**");
  });

  it("unknown elements: the spec's fallback, drop, or a line with Open in Teams", () => {
    const root = card([
      { type: "Input.Text", id: "x" },
      { type: "Media", fallback: { type: "TextBlock", text: "fallback text" } },
      { type: "Table", fallback: "drop" },
    ]);
    expect(root.textContent).toContain("Unsupported card content (Input.Text)");
    expect(root.textContent).toContain("fallback text");
    expect(root.textContent).not.toContain("Table");
  });

  it("says Open in Teams once per card, and not at all when everything works here", () => {
    card([{ type: "Input.Text" }, { type: "Input.Date" }], [{ type: "Action.Submit", title: "Send" }]);
    expect(screen.getAllByRole("link", { name: "Open in Teams" })).toHaveLength(1);
    cleanup();
    card([{ type: "TextBlock", text: "fine" }], [{ type: "Action.OpenUrl", title: "Go", url: "https://example.com" }]);
    expect(screen.queryByRole("link", { name: "Open in Teams" })).toBeNull();
  });

  it("hero and thumbnail cards", () => {
    render(<Card contentType="application/vnd.microsoft.card.hero" ctx={ctx}
      content={{ title: "Release 2.3", subtitle: "acc", text: "All **green**", images: [{ url: "https://example.com/h.png", alt: "hero" }],
        buttons: [{ type: "openUrl", title: "Open run", value: "https://ci.example/run/1" }, { type: "imBack", title: "Retry", value: "retry" }, { type: "openUrl", title: "Bad", value: "javascript:alert(1)" }] }} />);
    expect(screen.getByText("Release 2.3")).toBeTruthy();
    expect(screen.getByText("green").tagName).toBe("STRONG");
    expect(screen.getByText("hero").getAttribute("data-url")).toBe("https://example.com/h.png");
    fireEvent.click(screen.getByRole("button", { name: "Open run" }));
    expect(opened).toEqual(["https://ci.example/run/1"]);
    expect((screen.getByRole("button", { name: "Retry" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Bad" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("unreadable JSON and other card kinds say so", () => {
    render(<Card contentType={ADAPTIVE} content="{not json" ctx={ctx} />);
    expect(screen.getByText(/unreadable card/)).toBeTruthy();
    cleanup();
    render(<Card contentType="application/vnd.microsoft.card.receipt" content="{}" ctx={ctx} />);
    expect(screen.getByText(/Unsupported card content/)).toBeTruthy();
  });
});

describe("markdownLite", () => {
  it("bold, italic, safe links, line breaks; the rest is literal", () => {
    const { container } = render(<p>{markdownLite("**b** *i* _u_ [ok](https://a.example) [no](javascript:x) snake_case_name 2*3*4\nnext <b>x</b>")}</p>);
    expect(container.querySelector("strong")?.textContent).toBe("b");
    expect([...container.querySelectorAll("em")].map((e) => e.textContent)).toEqual(["i", "u"]);
    expect([...container.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["https://a.example/"]);
    expect(container.querySelector("br")).not.toBeNull();
    expect(container.textContent).toContain("snake_case_name");
    expect(container.textContent).toContain("<b>x</b>");
  });
});
