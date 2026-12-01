// Teams message HTML ↔ plain text. Pure functions (no DOM in the daemon half).

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  copy: "©",
  reg: "®",
  trade: "™",
  euro: "€",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

const BLOCK = /^(p|div|br|li|tr|h[1-6]|blockquote|pre|ul|ol|table|hr)$/i;

/** Teams HTML as plain text: block elements become line breaks, emoji their character, images "[image]". */
export function htmlToText(html: string): string {
  let s = String(html ?? "");
  // Content that is never shown as text.
  s = s.replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  s = s.replace(/<!--[\s\S]*?-->/g, "");
  // Attachment placeholders; the attachments are listed separately.
  s = s.replace(/<attachment\b[^>]*>[\s\S]*?<\/attachment\s*>/gi, "");
  s = s.replace(/<attachment\b[^>]*\/?>/gi, "");
  // Teams emoji: <emoji id="smile" alt="🙂" title="Smile"></emoji>
  s = s.replace(/<emoji\b[^>]*?\balt="([^"]*)"[^>]*>(?:<\/emoji\s*>)?/gi, (_m, alt: string) => alt);
  // A team's custom emoji (a hosted image): its name.
  s = s.replace(/<customemoji\b[^>]*?\balt="([^"]*)"[^>]*>(?:<\/customemoji\s*>)?/gi, (_m, alt: string) => `:${alt}:`);
  s = s.replace(/<img\b[^>]*>/gi, (tag) => {
    const alt = /\balt="([^"]*)"/i.exec(tag)?.[1];
    return alt && !/^image$/i.test(alt) ? `[image: ${alt}]` : "[image]";
  });
  s = s.replace(/<li\b[^>]*>/gi, "\n• ").replace(/<\/li\s*>/gi, "");
  // A block ends a line (and <br>, <hr> are one); opening tags and inline tags vanish.
  s = s.replace(/<(\/?)([a-z][a-z0-9]*)\b[^>]*>/gi, (_m, close: string, name: string) =>
    BLOCK.test(name) && (close || /^(br|hr)$/i.test(name)) ? "\n" : "",
  );
  s = decodeEntities(s);
  return s
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Plain text as Teams HTML: everything escaped, line breaks kept. */
export function textToHtml(text: string): string {
  return escapeHtml(text.replace(/\r\n?/g, "\n")).replace(/\n/g, "<br>");
}

/** At most `max` characters, cut at a word when one is near, with "…". */
export function truncate(text: string, max: number): string {
  const s = text.replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${space > max * 0.6 ? cut.slice(0, space) : cut}…`;
}
