// A message's attachments: quoted messages (a reply's quote, a forward) as a small quote block
// above the text, cards drawn by cards.tsx, and files as chips that open where they live.
import clsx from "clsx";
import { ExternalLink } from "@aura/host";
import type { CardAttachment, CardImage, MessageAttachment, MessageReferenceAttachment } from "../shared/types";
import { Card, type CardContext } from "./cards";
import { safeHref } from "./html";
import { ExternalImage, HostedImage } from "./media";
import { useTeams } from "./store";

const isQuote = (a: MessageAttachment): a is MessageReferenceAttachment => a.kind === "messageReference";

/** The chat's Teams link, for what only Teams can do. */
function useTeamsUrl(chatId: string): string | null {
  return useTeams((s) => s.chats.find((c) => c.id === chatId)?.webUrl ?? null);
}

/** Quoted messages, shown inside the bubble above the text. */
export function Quotes({ items }: { items: MessageAttachment[] }) {
  const quotes = items.filter(isQuote);
  if (quotes.length === 0) return null;
  return (
    <>
      {quotes.map((q) => (
        <blockquote key={q.id} className="teams-quote" aria-label={q.forwarded ? "Forwarded message" : "Quoted message"}>
          <span className="teams-quote-from">{q.forwarded ? `Forwarded${q.reference.from ? ` from ${q.reference.from}` : ""}` : (q.reference.from ?? "Quoted message")}</span>
          <span className="teams-quote-text">{q.reference.preview || "…"}</span>
        </blockquote>
      ))}
    </>
  );
}

/** Cards, files and the rest, under the bubble. */
export function Attachments({ chatId, items }: { chatId: string; items: MessageAttachment[] }) {
  const teamsUrl = useTeamsUrl(chatId);
  const cards = items.filter((a): a is CardAttachment => a.kind === "card");
  const files = items.filter((a) => a.kind === "file" || (a.kind === "unknown" && (a.name || a.url)));
  if (cards.length === 0 && files.length === 0) return null;
  return (
    <div className="teams-attachments">
      {cards.map((c) => <CardAttachmentView key={c.id} card={c} ctx={cardContext(c, teamsUrl)} />)}
      {files.length > 0 && (
        <div className="teams-files">
          {files.map((f) => <FileChip key={f.id} name={f.name} url={f.url} unknown={f.kind === "unknown"} />)}
        </div>
      )}
    </div>
  );
}

/**
 * How a card shows its images: one the daemon half lists as Teams-hosted (by the exact URL in the
 * card's JSON) through `hostedContent`, data:-only like any message image; any other is never
 * loaded (a placeholder and an "Open" link).
 */
export function cardContext(card: CardAttachment, teamsUrl: string | null): CardContext {
  const hosted = new Map<string, CardImage>();
  for (const i of Array.isArray(card.images) ? card.images : []) if (i && typeof i.url === "string") hosted.set(i.url, i);
  return {
    teamsUrl,
    image: (url, alt, size) => {
      const h = url === null ? undefined : hosted.get(url);
      if (!h) return <ExternalImage src={url} alt={alt} />;
      return <HostedImage image={{ chatId: h.chatId, messageId: h.messageId, contentId: h.contentId }} alt={alt || null} size={size} />;
    },
  };
}

const CARD_TYPES: Record<CardAttachment["cardType"], string> = {
  adaptive: "application/vnd.microsoft.card.adaptive",
  hero: "application/vnd.microsoft.card.hero",
  thumbnail: "application/vnd.microsoft.card.thumbnail",
};

function CardAttachmentView({ card, ctx }: { card: CardAttachment; ctx: CardContext }) {
  const type = Object.prototype.hasOwnProperty.call(CARD_TYPES, card.cardType) ? CARD_TYPES[card.cardType] : null;
  // Too big or not JSON (the daemon half passes none): its text, and Teams for the rest.
  if (card.content === null || !type) {
    const href = safeHref(ctx.teamsUrl);
    return (
      <div className="teams-card">
        {card.text && <div className="teams-card-text teams-text">{card.text}</div>}
        <p className="teams-card-unsupported">
          This card can't be shown here{href && <> — <ExternalLink href={href}>Open in Teams</ExternalLink></>}
        </p>
      </div>
    );
  }
  return <Card contentType={type} content={card.content} ctx={ctx} />;
}

/** "PDF", "DOCX" …: the file's extension, for the chip's icon. */
export function fileKind(name: string | null): string | null {
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(name ?? "");
  return m ? m[1].toUpperCase() : null;
}

const KIND_TONE: Record<string, string> = { PDF: "red", DOC: "blue", DOCX: "blue", XLS: "green", XLSX: "green", CSV: "green", PPT: "orange", PPTX: "orange" };

function FileChip({ name, url, unknown }: { name: string | null; url: string | null; unknown: boolean }) {
  const href = safeHref(url);
  const kind = fileKind(name);
  const tone = kind && Object.prototype.hasOwnProperty.call(KIND_TONE, kind) ? KIND_TONE[kind] : "plain";
  const label = (
    <>
      <span className={clsx("teams-file-icon", `teams-file-${tone}`)} aria-hidden>
        <svg width="14" height="16" viewBox="0 0 14 16" fill="currentColor"><path d="M2 0h6.5L13 4.5V15a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V1a1 1 0 0 1 1-1zm6 1v4h4z" /></svg>
        {kind && <span className="teams-file-ext">{kind.slice(0, 3)}</span>}
      </span>
      <span className="teams-file-name">{name ?? (unknown ? "Attachment" : "File")}</span>
    </>
  );
  return href ? (
    <ExternalLink href={href} className="teams-file" title={`Open ${name ?? "the file"}`}>{label}</ExternalLink>
  ) : (
    <span className="teams-file" title={unknown ? "Open it in Teams" : undefined}>{label}</span>
  );
}
