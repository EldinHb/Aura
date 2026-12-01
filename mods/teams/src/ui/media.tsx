// Images in Teams messages. A Teams-hosted image is fetched through the daemon half
// (`hostedContent`) when it scrolls into view, and shown only as a `data:image/…;base64,` URL
// rebuilt here from its answer: no remote URL ever reaches an <img>. A click opens it full size.
// Images from anywhere else stay a placeholder with an "Open" link (http/https only).
import { useEffect, useRef, useState } from "react";
import type { DialogProps } from "@aura/mod-sdk/ui";
import clsx from "clsx";
import { Modal, openExternal } from "@aura/host";
import { MAX_HOSTED_CONTENT_BYTES, RPC, type HostedContent, type HostedContentParams } from "../shared/types";
import { getCtx } from "./ctx";

const MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const DATA_URL = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/;
/** Base64 of the daemon's largest image, and a little. */
const MAX_BASE64 = Math.ceil((MAX_HOSTED_CONTENT_BYTES * 4) / 3) + 8;

/**
 * The `src` for an answer of `hostedContent`, built here: `data:<allowed image type>;base64,<only
 * base64 characters>`; null for anything else (another scheme, another type, a mismatch, too big).
 */
export function imageSrc(answer: unknown): string | null {
  if (!answer || typeof answer !== "object") return null;
  const { mime, dataUrl } = answer as Partial<HostedContent>;
  if (typeof mime !== "string" || !MIMES.has(mime) || typeof dataUrl !== "string" || dataUrl.length > MAX_BASE64 + 40) return null;
  const m = DATA_URL.exec(dataUrl);
  if (!m || m[1] !== mime) return null;
  return `data:${mime};base64,${m[2]}`;
}

const keyOf = (p: HostedContentParams) => `${p.chatId}\n${p.messageId}\n${p.contentId}`;
/** Images read this session (the daemon half caches too); the oldest go after 150. */
const cache = new Map<string, Promise<string>>();
const MAX_CACHED = 150;

/**
 * Rejects with the daemon half's reason and `code`: "unsupported" (an Aura without image support),
 * "not_found", "unsupported_media" (not PNG/JPEG/GIF/WebP, or over 5 MB) are final; others
 * ("rateLimited", "signed_out", network trouble) can be retried.
 */
export function loadHosted(p: HostedContentParams): Promise<string> {
  const key = keyOf(p);
  const known = cache.get(key);
  if (known) return known;
  const ctx = getCtx();
  if (!ctx) return Promise.reject(new Error("not connected"));
  const params: HostedContentParams = { chatId: p.chatId, messageId: p.messageId, contentId: p.contentId };
  const loading = ctx.rpc<HostedContent>(RPC.hostedContent, params).then((answer) => {
    const src = imageSrc(answer);
    if (!src) throw new Error("not an image Aura shows");
    return src;
  });
  // A failure is not kept: Retry asks again.
  loading.catch(() => cache.delete(key));
  cache.set(key, loading);
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
  return loading;
}

/** For tests. */
export const clearImageCache = () => cache.clear();

/** True once `el` is (near) the visible part of the page; at once where nothing can tell. */
function useVisible<T extends Element>(): [React.RefObject<T | null>, boolean] {
  const ref = useRef<T>(null);
  const [visible, setVisible] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const el = ref.current;
    if (visible || !el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setVisible(true);
    }, { rootMargin: "200px" });
    io.observe(el);
    return () => io.disconnect();
  }, [visible]);
  return [ref, visible];
}

/** Answers asking again cannot change: no Retry, just the placeholder. */
const FINAL: ReadonlyMap<string, string> = new Map([
  ["unsupported", "Images need a newer Aura"],
  ["not_found", "The image is no longer in Teams"],
  ["unsupported_media", "Aura does not show this kind of image"],
]);

type State = { kind: "waiting" } | { kind: "loading" } | { kind: "ready"; src: string } | { kind: "failed"; reason: string; final: string | null };

/** A Teams-hosted image: a box while it loads, the image (click: full size), or why not. */
export function HostedImage({ image, alt, emoji = false, size = "auto" }: {
  image: HostedContentParams; alt: string | null; emoji?: boolean;
  /** A card's size hint (Adaptive Cards' small / medium / large); "auto": the message's own limits. */
  size?: "small" | "medium" | "large" | "auto";
}) {
  const [ref, visible] = useVisible<HTMLSpanElement>();
  const [state, setState] = useState<State>({ kind: "waiting" });
  const [attempt, setAttempt] = useState(0);
  const label = alt?.trim() || (emoji ? "emoji" : "image");
  useEffect(() => {
    if (!visible) return;
    let live = true;
    setState({ kind: "loading" });
    loadHosted(image).then(
      (src) => live && setState({ kind: "ready", src }),
      (e: unknown) => {
        if (!live) return;
        const code = (e as { code?: unknown })?.code ?? (e as { data?: { code?: unknown } })?.data?.code;
        setState({ kind: "failed", reason: e instanceof Error ? e.message : String(e), final: typeof code === "string" ? (FINAL.get(code) ?? null) : null });
      },
    );
    return () => {
      live = false;
    };
  }, [visible, image.chatId, image.messageId, image.contentId, attempt]);

  if (state.kind === "ready") {
    if (emoji) return <img className="teams-emoji" src={state.src} alt={label} title={label} />;
    return (
      <button type="button" className={clsx("teams-image", size !== "auto" && `teams-image-${size}`)} title={`${label} — open full size`} aria-label={`${label}, open full size`}
        onClick={() => getCtx()?.openDialog(IMAGE_DIALOG, { src: state.src, alt: label })}>
        <img src={state.src} alt={label} />
      </button>
    );
  }
  if (state.kind === "failed") {
    if (emoji || state.final) return <span ref={ref} className="teams-placeholder" title={state.final ?? state.reason}>[{label}]</span>;
    return (
      <span ref={ref} className="teams-image-failed" role="status">
        <span className="teams-placeholder">[{label}]</span> couldn't load
        <button type="button" className="teams-link-btn" title={state.reason} onClick={() => setAttempt((n) => n + 1)}>Retry</button>
      </span>
    );
  }
  return <span ref={ref} className={clsx(emoji ? "teams-emoji-box" : "teams-image-box")} role="img" aria-label={`${label}, loading`} aria-busy={state.kind === "loading"} />;
}

export const IMAGE_DIALOG = "image";

/** The full-size viewer (Aura's dialog slot): it shows only a src that is still a data:image URL. */
export function ImageDialog({ props, close }: DialogProps<{ src?: unknown; alt?: unknown }>) {
  const src = typeof props?.src === "string" && DATA_URL.test(props.src) ? props.src : null;
  const alt = typeof props?.alt === "string" ? props.alt : "image";
  return (
    <Modal title={alt} width={960} onClose={close}>
      <div className="teams-viewer">{src ? <img src={src} alt={alt} /> : <span className="teams-placeholder">[{alt}]</span>}</div>
    </Modal>
  );
}

/** An image not hosted by Teams: never loaded; a placeholder and, for http(s), an "Open" link. */
export function ExternalImage({ src, alt }: { src: string | null; alt: string | null }) {
  const label = alt?.trim() || "image";
  let href: string | null = null;
  try {
    const url = new URL((src ?? "").replace(/[\u0000- \u007f-\u009f]/g, ""));
    if (url.protocol === "http:" || url.protocol === "https:") href = url.href;
  } catch {
    href = null;
  }
  return (
    <span className="teams-image-external">
      <span className="teams-placeholder">[{label}]</span>
      {href && (
        <a href={href} rel="noopener noreferrer" target="_blank" title={href} onClick={(e) => {
          e.preventDefault();
          void openExternal(href!);
        }}>Open</a>
      )}
    </span>
  );
}
