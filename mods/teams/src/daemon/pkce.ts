// PKCE (RFC 7636, S256), the OAuth `state`, and the authorize URL. Pure functions: the daemon
// half's QuickJS has no WebCrypto, so SHA-256 is computed here; randomness comes from
// `crypto.randomUUID()` (UUID v4, 122 random bits each, from the OS's CSPRNG in aurad).

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** SHA-256 of `data`. */
export function sha256(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  const padded = new Uint8Array(((data.length + 9 + 63) >> 6) << 6);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  // Messages here are far below 2^32 bits; the high word stays 0.
  view.setUint32(padded.length - 4, bitLen >>> 0);
  view.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000));
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] += a;
    h[1] += b;
    h[2] += c;
    h[3] += d;
    h[4] += e;
    h[5] += f;
    h[6] += g;
    h[7] += hh;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) ov.setUint32(i * 4, h[i]);
  return out;
}

/** Base64url without padding (RFC 4648 §5). */
export function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** `code_challenge` for a `code_verifier` (S256). */
export function challengeFor(verifier: string): string {
  return base64url(sha256(new TextEncoder().encode(verifier)));
}

export type RandomUuid = () => string;
const defaultUuid: RandomUuid = () => crypto.randomUUID();

/** `n` UUIDs' hex digits, joined. */
function randomHex(n: number, uuid: RandomUuid): string {
  let s = "";
  for (let i = 0; i < n; i++) s += uuid().replace(/-/g, "");
  return s;
}

export interface Pkce {
  verifier: string;
  challenge: string;
  state: string;
}

/**
 * A fresh verifier (96 hex characters, 366 random bits: within RFC 7636's 43–128 unreserved
 * characters), its S256 challenge, and a `state` (122 random bits).
 */
export function newPkce(uuid: RandomUuid = defaultUuid): Pkce {
  const verifier = randomHex(3, uuid);
  return { verifier, challenge: challengeFor(verifier), state: randomHex(1, uuid) };
}

/** A port for the local redirect listener, from the dynamic range (49152–65535). */
export function randomPort(uuid: RandomUuid = defaultUuid): number {
  return 49152 + (parseInt(uuid().replace(/-/g, "").slice(0, 8), 16) % (65536 - 49152));
}

/** The delegated scopes this mod asks for: only what chats need. */
export const SCOPES = "offline_access User.Read Chat.ReadWrite";

export function authority(tenantId: string): string {
  return `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0`;
}

export function authorizeUrl(o: { tenantId: string; clientId: string; redirectUri: string; pkce: Pkce }): string {
  const q = new URLSearchParams({
    client_id: o.clientId,
    response_type: "code",
    redirect_uri: o.redirectUri,
    response_mode: "query",
    scope: SCOPES,
    state: o.pkce.state,
    code_challenge: o.pkce.challenge,
    code_challenge_method: "S256",
    prompt: "select_account",
  });
  return `${authority(o.tenantId)}/authorize?${q.toString()}`;
}

/** What came back on the redirect URL's query. */
export interface RedirectQuery {
  code?: string;
  state?: string;
  error?: string;
  error_description?: string;
}

/**
 * The query of a redirect URL the user pasted (`http://localhost:<port>/?code=…&state=…`).
 * Throws with a message for people when it is not one.
 */
export function parseRedirectUrl(raw: string, expectedPort: number | null): RedirectQuery {
  let url: URL;
  try {
    url = new URL(String(raw ?? "").trim());
  } catch {
    throw new Error("That is not a URL. Copy the whole address from the browser's address bar (it starts with http://localhost).");
  }
  if (url.protocol !== "http:" || (url.hostname !== "localhost" && url.hostname !== "127.0.0.1")) {
    throw new Error("That is not the sign-in's return address: it should start with http://localhost.");
  }
  if (expectedPort !== null && Number(url.port) !== expectedPort) {
    throw new Error("That address is from another sign-in attempt. Paste the address of the last one, or start the sign-in again.");
  }
  const q: RedirectQuery = {};
  for (const key of ["code", "state", "error", "error_description"] as const) {
    const v = url.searchParams.get(key);
    if (v !== null) q[key] = v;
  }
  if (!q.code && !q.error) throw new Error("That address has no sign-in code in it. Finish signing in first, then copy the address.");
  return q;
}
