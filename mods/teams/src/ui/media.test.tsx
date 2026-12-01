// @vitest-environment jsdom
// Teams-hosted images: fetched through the daemon half only when in view, shown only from a
// data:image URL built here, with loading, failed and unsupported states and a full-size viewer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { RPC, type MessageImage } from "../shared/types";
import { fakeCtx } from "../test/ctx";
import { setCtx } from "./ctx";
import { renderBody } from "./html";
import { clearImageCache, HostedImage, IMAGE_DIALOG, ImageDialog, imageCacheSize, imageSrc, loadHosted, MAX_CACHE_CHARS, MAX_LOADING, watchImageAccount } from "./media";
import { useTeams } from "./store";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const ok = { mime: "image/png", dataUrl: `data:image/png;base64,${PNG}`, bytes: 70 };
const hosted = (over: Partial<MessageImage> = {}): MessageImage => ({ index: 0, element: "img", chatId: "c1", messageId: "m1", contentId: "h1", alt: "screenshot", ...over });

/** Every <img src> in the page: only ever data:image URLs. */
const srcs = () => [...document.querySelectorAll("img")].map((i) => i.getAttribute("src") ?? "");

describe("imageSrc", () => {
  it("builds data:image URLs from the allowed types only", () => {
    expect(imageSrc(ok)).toBe(`data:image/png;base64,${PNG}`);
    expect(imageSrc({ ...ok, mime: "image/webp", dataUrl: `data:image/webp;base64,${PNG}` })).toBe(`data:image/webp;base64,${PNG}`);
    for (const bad of [
      null, "x", { mime: "image/svg+xml", dataUrl: "data:image/svg+xml;base64,PHN2Zz4=" },
      { mime: "image/png", dataUrl: "data:image/jpeg;base64,AAAA" },
      { mime: "image/png", dataUrl: "https://graph.microsoft.com/v1.0/chats/c/messages/m/hostedContents/h/$value" },
      { mime: "image/png", dataUrl: "javascript:alert(1)" },
      { mime: "image/png", dataUrl: 'data:image/png;base64,AAAA" onerror="alert(1)' },
      { mime: "image/png", dataUrl: "data:image/png,rawdata" },
      { mime: "text/html", dataUrl: "data:text/html;base64,PHNjcmlwdD4=" },
      { mime: "image/png", dataUrl: `data:image/png;base64,${"A".repeat(8 * 1024 * 1024)}` },
    ]) expect(imageSrc(bad), JSON.stringify(bad)?.slice(0, 80)).toBeNull();
  });
});

describe("HostedImage", () => {
  beforeEach(() => clearImageCache());
  afterEach(() => {
    cleanup();
    setCtx(null);
    vi.unstubAllGlobals();
  });

  it("loads through hostedContent, shows a box meanwhile, then the image; a click opens it full size", async () => {
    let answer!: (v: unknown) => void;
    const { rpc, dialogs } = fakeCtx({ [RPC.hostedContent]: () => new Promise((r) => (answer = r)) });
    render(<HostedImage image={hosted()} alt="screenshot" />);
    await act(async () => {});
    expect(rpc).toHaveBeenCalledWith(RPC.hostedContent, { chatId: "c1", messageId: "m1", contentId: "h1" });
    expect(screen.getByRole("img", { name: "screenshot, loading" }).getAttribute("aria-busy")).toBe("true");
    await act(async () => answer(ok));
    expect(srcs()).toEqual([`data:image/png;base64,${PNG}`]);
    fireEvent.click(screen.getByRole("button", { name: "screenshot, open full size" }));
    expect(dialogs).toEqual([{ id: IMAGE_DIALOG, props: { src: `data:image/png;base64,${PNG}`, alt: "screenshot", account: useTeams.getState().account } }]);
    render(<ImageDialog props={dialogs[0].props} close={() => {}} />);
    expect(screen.getByRole("dialog", { name: "screenshot" }).querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${PNG}`);
  });

  it("the viewer shows nothing but a data:image URL", () => {
    for (const src of ["https://evil.example/x.png", "javascript:alert(1)", "data:image/svg+xml;base64,PHN2Zz4=", 42]) {
      render(<ImageDialog props={{ src, alt: "x" }} close={() => {}} />);
      expect(srcs()).toEqual([]);
      cleanup();
    }
  });

  it("an answer that is no data:image URL is a failure, never an <img>", async () => {
    fakeCtx({ [RPC.hostedContent]: { mime: "image/png", dataUrl: "https://evil.example/x.png", bytes: 1 } });
    render(<HostedImage image={hosted()} alt="x" />);
    await act(async () => {});
    expect(srcs()).toEqual([]);
    expect(screen.getByRole("status").textContent).toContain("couldn't load");
  });

  it("a failure offers Retry, which asks again", async () => {
    let fail = true;
    const { rpc } = fakeCtx({ [RPC.hostedContent]: () => (fail ? Promise.reject(new Error("503")) : ok) });
    render(<HostedImage image={hosted()} alt="pic" />);
    await act(async () => {});
    expect(screen.getByRole("status").textContent).toContain("couldn't load");
    fail = false;
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry" })));
    expect(rpc.mock.calls.filter(([n]) => n === RPC.hostedContent)).toHaveLength(2);
    expect(srcs()).toEqual([`data:image/png;base64,${PNG}`]);
  });

  it.each([
    ["unsupported", "Images need a newer Aura"],
    ["not_found", "The image is no longer in Teams"],
    ["unsupported_media", "Aura does not show this kind of image"],
  ])("%s: a plain placeholder, no Retry", async (code, why) => {
    fakeCtx({ [RPC.hostedContent]: () => Promise.reject(Object.assign(new Error("no"), { code })) });
    render(<HostedImage image={hosted()} alt="pic" />);
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.getByText("[pic]").getAttribute("title")).toBe(why);
  });

  it("rateLimited and signed_out can be retried", async () => {
    for (const code of ["rateLimited", "signed_out"]) {
      clearImageCache();
      fakeCtx({ [RPC.hostedContent]: () => Promise.reject(Object.assign(new Error("later"), { code })) });
      render(<HostedImage image={hosted()} alt="pic" />);
      await act(async () => {});
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
      cleanup();
    }
  });

  it("asks only once the image scrolls into view", async () => {
    const observers: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(fn: (e: Array<{ isIntersecting: boolean }>) => void) { observers.push(fn); }
      observe() {}
      disconnect() {}
    });
    const { rpc } = fakeCtx({ [RPC.hostedContent]: ok });
    render(<HostedImage image={hosted()} alt="later" />);
    await act(async () => {});
    expect(rpc).not.toHaveBeenCalled();
    await act(async () => observers[0]([{ isIntersecting: true }]));
    expect(rpc).toHaveBeenCalledWith(RPC.hostedContent, expect.anything());
    expect(srcs()).toHaveLength(1);
  });

  it("in a body: hosted images by their place, custom emoji inline, the HTML's URL never used", async () => {
    const { rpc } = fakeCtx({ [RPC.hostedContent]: ok });
    const body = `<p>see <img src="https://graph.microsoft.com/v1.0/chats/c1/messages/m1/hostedContents/h1/$value" alt="one">`
      + `<img src="https://example.com/ext.png" alt="ext"> <customemoji src="https://graph.microsoft.com/x" alt="party"></customemoji>`
      + `<img src="https://graph.microsoft.com/v1.0/chats/c1/messages/m1/hostedContents/h3/$value"></p>`;
    render(<div>{renderBody(body, true, [hosted(), hosted({ index: 2, element: "customemoji", contentId: "e1", alt: "party" }), hosted({ index: 3, contentId: "h3", alt: null }),
      hosted({ index: 1, element: "customemoji", contentId: "wrong-element" }), hosted({ index: 99, contentId: "nowhere" })])}</div>);
    await act(async () => {});
    expect(rpc.mock.calls.map(([, p]) => (p as { contentId: string }).contentId).sort()).toEqual(["e1", "h1", "h3"]);
    expect(srcs().every((s) => s.startsWith("data:image/png;base64,"))).toBe(true);
    expect(srcs()).toHaveLength(3);
    expect(document.querySelector("img.teams-emoji")?.getAttribute("alt")).toBe("party");
    expect(screen.getByText("[ext]")).toBeTruthy();
  });
});

describe("image cache", () => {
  beforeEach(() => clearImageCache());
  afterEach(() => {
    cleanup();
    setCtx(null);
  });

  const p = (contentId: string) => ({ chatId: "c1", messageId: "m1", contentId });
  /** A valid answer whose src is about `chars` long. */
  const big = (chars: number) => ({ mime: "image/png", dataUrl: `data:image/png;base64,${"A".repeat(chars - 22 - ((chars - 22) % 4))}`, bytes: 1 });

  it("sign-out (an account change) clears it, drops answers still on the way, and closes the viewer", async () => {
    const off = watchImageAccount();
    let late!: (v: unknown) => void;
    const { rpc } = fakeCtx({ [RPC.hostedContent]: (q: { contentId: string }) => (q.contentId === "late" ? new Promise((r) => (late = r)) : ok) });
    await loadHosted(p("a"));
    expect(imageCacheSize().images).toBe(1);
    const stale = loadHosted(p("late"));
    const close = vi.fn();
    render(<ImageDialog props={{ src: `data:image/png;base64,${PNG}`, alt: "x", account: useTeams.getState().account }} close={close} />);
    expect(srcs()).toHaveLength(1);
    act(() => useTeams.setState({ account: useTeams.getState().account + 1 }));
    expect(imageCacheSize()).toEqual({ images: 0, chars: 0, loading: 0, queued: 0 });
    expect(close).toHaveBeenCalled();
    expect(srcs()).toEqual([]);
    late(ok);
    await expect(stale).rejects.toThrow("signed out");
    expect(imageCacheSize().images).toBe(0);
    // Asked again under the new account: the daemon half is asked again.
    await loadHosted(p("a"));
    expect(rpc.mock.calls.filter(([, q]) => (q as { contentId: string }).contentId === "a")).toHaveLength(2);
    off();
  });

  it("a shown image loads again under the new account", async () => {
    const { rpc } = fakeCtx({ [RPC.hostedContent]: ok });
    render(<HostedImage image={hosted()} alt="pic" />);
    await act(async () => {});
    expect(srcs()).toHaveLength(1);
    await act(async () => useTeams.setState({ account: useTeams.getState().account + 1 }));
    expect(rpc.mock.calls.filter(([n]) => n === RPC.hostedContent)).toHaveLength(2);
  });

  it("is weighted by size: it stays under its budget, the least recently used go first", async () => {
    const each = 6_500_000; // about a 5 MB image
    const fits = Math.floor(MAX_CACHE_CHARS / each);
    fakeCtx({ [RPC.hostedContent]: () => big(each) });
    await loadHosted(p("first"));
    for (let i = 1; i < fits; i++) await loadHosted(p(`i${i}`));
    await loadHosted(p("first")); // used again: newest
    await loadHosted(p("one-more"));
    expect(imageCacheSize().images).toBe(fits);
    expect(imageCacheSize().chars).toBeLessThanOrEqual(MAX_CACHE_CHARS);
    const { rpc } = fakeCtx({ [RPC.hostedContent]: () => big(each) });
    await loadHosted(p("first"));
    expect(rpc).not.toHaveBeenCalled();
    await loadHosted(p("i1")); // the least recently used went
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("asks at most four images at a time; the rest wait their turn", async () => {
    const answers: Array<() => void> = [];
    const { rpc } = fakeCtx({ [RPC.hostedContent]: () => new Promise((r) => answers.push(() => r(ok))) });
    const all = Array.from({ length: 10 }, (_, i) => loadHosted(p(`i${i}`)));
    await act(async () => {});
    expect(rpc).toHaveBeenCalledTimes(MAX_LOADING);
    expect(imageCacheSize()).toMatchObject({ loading: 4, queued: 6 });
    await act(async () => answers.shift()!());
    expect(rpc).toHaveBeenCalledTimes(5);
    while (answers.length) await act(async () => answers.shift()!());
    await Promise.all(all);
    expect(rpc).toHaveBeenCalledTimes(10);
    expect(imageCacheSize()).toMatchObject({ loading: 0, queued: 0, images: 10 });
  });

  it("the same image asked twice is one request", async () => {
    const { rpc } = fakeCtx({ [RPC.hostedContent]: ok });
    await Promise.all([loadHosted(p("x")), loadHosted(p("x"))]);
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});
