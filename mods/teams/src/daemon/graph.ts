// Talking to Microsoft: the token endpoint (code redemption, refresh) and Microsoft Graph.
// Tokens are passed in and out as values; nothing here logs or stores them.
import type { DaemonApi, HttpResponse } from "@aura/mod-sdk/daemon";
import type { AppConfig } from "./env";
import { authority, SCOPES } from "./pkce";

export const GRAPH = "https://graph.microsoft.com/v1.0";

/** Sign-in trouble. `kind: "auth"` means the sign-in is gone (sign in again). */
export class AuthError extends Error {
  constructor(
    public kind: "auth" | "network",
    message: string,
  ) {
    super(message);
  }
}

export class GraphError extends Error {
  constructor(
    public status: number,
    public code: string | null,
    message: string,
    /** From Retry-After on 429/503, else null. */
    public retryAfterMs: number | null = null,
  ) {
    super(message);
  }
}

export interface Tokens {
  accessToken: string;
  /** Epoch ms. */
  expiresAt: number;
  /** A new refresh token when Entra rotated it, else null. */
  refreshToken: string | null;
}

/** Errors that mean the refresh token (or the sign-in) is no longer any good. */
const SIGNED_OUT = new Set(["invalid_grant", "interaction_required", "consent_required", "login_required", "invalid_client", "unauthorized_client"]);

/** Entra's error_description without its trace lines: "AADSTS70008: The provided authorization code … expired." */
export function describeAadError(error: string, description: string | undefined): string {
  const first = (description ?? "").split(/\r?\n|\s+Trace ID:/)[0].trim();
  return first || error;
}

export class TokenClient {
  constructor(
    private aura: DaemonApi,
    private config: AppConfig,
    private now: () => number = Date.now,
  ) {}

  private async post(form: Record<string, string>): Promise<Tokens> {
    let res: HttpResponse;
    try {
      res = await this.aura.http.fetch(`${authority(this.config.tenantId)}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({ client_id: this.config.clientId, scope: SCOPES, ...form }).toString(),
      });
    } catch (e: any) {
      throw new AuthError("network", `Could not reach Microsoft's sign-in service (${e?.message ?? e}).`);
    }
    let body: any = null;
    try {
      body = res.json();
    } catch {
      body = null;
    }
    if (res.ok && typeof body?.access_token === "string") {
      const expiresIn = Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600;
      return {
        accessToken: body.access_token,
        expiresAt: this.now() + expiresIn * 1000,
        refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : null,
      };
    }
    const error = typeof body?.error === "string" ? body.error : `http_${res.status}`;
    const message = describeAadError(error, body?.error_description);
    if (SIGNED_OUT.has(error)) throw new AuthError("auth", message);
    throw new AuthError("network", `Microsoft's sign-in service answered ${res.status}: ${message}`);
  }

  redeem(code: string, redirectUri: string, verifier: string): Promise<Tokens> {
    return this.post({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier });
  }

  refresh(refreshToken: string): Promise<Tokens> {
    return this.post({ grant_type: "refresh_token", refresh_token: refreshToken });
  }
}

function retryAfter(res: HttpResponse): number | null {
  const raw = res.headers["retry-after"];
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

/** An access token; `force` asks for a fresh one (after a 401). */
export type TokenSource = (force?: boolean) => Promise<string>;

export class Graph {
  constructor(
    private aura: DaemonApi,
    private token: TokenSource,
  ) {}

  /**
   * `path` is relative to v1.0 (`/me`) or a full Graph URL (an @odata.nextLink). `guard` throws
   * to stop: it runs before a token is taken, after it arrives, and before every attempt (the 401
   * retry too), so a request never goes out for a session that ended meanwhile.
   */
  async request<T = any>(method: string, path: string, body?: unknown, guard?: () => void): Promise<T> {
    const res = await this.attempt(method, path, body, guard);
    if (!res.text) return null as T;
    return res.json<T>();
  }

  /**
   * A GET whose answer is binary (an image): its bytes base64-encoded, and Graph's content type.
   * `base64` is undefined on an Aura whose http.fetch cannot return bytes yet.
   */
  async bytes(path: string, guard?: () => void, maxBytes?: number): Promise<{ base64: string | undefined; contentType: string | null }> {
    const res = await this.attempt("GET", path, undefined, guard, maxBytes ?? true);
    return { base64: res.base64, contentType: res.headers["content-type"] ?? null };
  }

  /** One request with the token, the guard and the 401 retry; throws GraphError unless 2xx. */
  /** `binary`: true for a base64 answer, or the most bytes that answer may have. */
  private async attempt(method: string, path: string, body: unknown, guard?: () => void, binary: boolean | number = false): Promise<HttpResponse> {
    const url = path.startsWith("https://") ? path : `${GRAPH}${path}`;
    if (!url.startsWith(`${GRAPH}/`)) throw new GraphError(400, "invalid", "Not a Microsoft Graph URL.");
    const token = async (force?: boolean) => {
      guard?.();
      const t = await this.token(force);
      guard?.();
      return t;
    };
    let res = await this.send(method, url, body, await token(), binary);
    if (res.status === 401) res = await this.send(method, url, body, await token(true), binary);
    if (res.ok) return res;
    let code: string | null = null;
    let message = `Microsoft Graph answered ${res.status}`;
    try {
      const e = res.json<any>()?.error;
      if (e?.code) code = String(e.code);
      if (e?.message) message = `${message}: ${String(e.message)}`;
    } catch {
      // not JSON
    }
    const wait = res.status === 429 || res.status === 503 || res.status === 504 ? (retryAfter(res) ?? 30_000) : null;
    throw new GraphError(res.status, code, message, wait);
  }

  private async send(method: string, url: string, body: unknown, token: string, binary: boolean | number = false): Promise<HttpResponse> {
    try {
      return await this.aura.http.fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: binary ? "*/*" : "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        ...(binary ? { responseType: "base64" as const } : {}),
        // Enforced by aurad while the answer streams in (an older Aura ignores it).
        ...(typeof binary === "number" ? { maxBytes: binary } : {}),
      });
    } catch (e: any) {
      throw new GraphError(0, e?.code ?? "network", `Could not reach Microsoft Graph (${e?.message ?? e}).`);
    }
  }

  get<T = any>(path: string, guard?: () => void): Promise<T> {
    return this.request<T>("GET", path, undefined, guard);
  }

  post<T = any>(path: string, body: unknown, guard?: () => void): Promise<T> {
    return this.request<T>("POST", path, body, guard);
  }

  /** `value` of a collection, following @odata.nextLink up to `maxPages` pages. */
  async list<T>(path: string, maxPages: number, guard?: () => void): Promise<T[]> {
    const out: T[] = [];
    let next: string | null = path;
    for (let page = 0; next && page < maxPages; page++) {
      const r: { value?: T[]; "@odata.nextLink"?: string } = await this.get(next, guard);
      out.push(...(r?.value ?? []));
      next = r?.["@odata.nextLink"] ?? null;
    }
    return out;
  }
}
