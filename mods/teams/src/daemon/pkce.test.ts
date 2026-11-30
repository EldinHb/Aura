/// <reference types="node" />
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { authorizeUrl, base64url, challengeFor, newPkce, parseRedirectUrl, randomPort, SCOPES, sha256 } from "./pkce";
import { CLIENT_ID, TENANT_ID } from "../test/fixtures";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

describe("sha256", () => {
  it("matches the standard vectors", () => {
    expect(hex(sha256(new Uint8Array()))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(hex(sha256(new TextEncoder().encode("abc")))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("matches node's for every length around the block edges and a long input", () => {
    for (const n of [1, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 100_000]) {
      const data = new Uint8Array(n).map((_, i) => (i * 31 + 7) & 0xff);
      expect(hex(sha256(data)), `length ${n}`).toBe(createHash("sha256").update(data).digest("hex"));
    }
  });
});

describe("PKCE", () => {
  it("gives RFC 7636's example challenge", () => {
    expect(challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("base64url has no padding and the URL-safe alphabet", () => {
    expect(base64url(new Uint8Array([0xfb, 0xff, 0xfe]))).toBe("-__-");
    expect(base64url(new Uint8Array([1]))).toBe("AQ");
  });

  it("makes a 96-character unreserved verifier, its challenge and a state from fresh randomness", () => {
    const a = newPkce();
    const b = newPkce();
    expect(a.verifier).toMatch(/^[0-9a-f]{96}$/);
    expect(a.challenge).toBe(challengeFor(a.verifier));
    expect(a.state).toMatch(/^[0-9a-f]{32}$/);
    expect(a.verifier).not.toBe(b.verifier);
    expect(a.state).not.toBe(b.state);
  });

  it("picks ports in the dynamic range", () => {
    for (let i = 0; i < 200; i++) {
      const p = randomPort();
      expect(p).toBeGreaterThanOrEqual(49152);
      expect(p).toBeLessThanOrEqual(65535);
    }
    expect(randomPort(() => "ffffffff-0000-4000-8000-000000000000")).toBe(49152 + (0xffffffff % 16384));
  });
});

describe("authorizeUrl", () => {
  it("asks the tenant's v2 endpoint for a code with S256 PKCE and only the chat scopes", () => {
    const pkce = { verifier: "v", challenge: "c", state: "s" };
    const url = new URL(authorizeUrl({ tenantId: TENANT_ID, clientId: CLIENT_ID, redirectUri: "http://localhost:50000", pkce }));
    expect(`${url.origin}${url.pathname}`).toBe(`https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/authorize`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: CLIENT_ID,
      response_type: "code",
      redirect_uri: "http://localhost:50000",
      response_mode: "query",
      scope: "offline_access User.Read Chat.ReadWrite",
      state: "s",
      code_challenge: "c",
      code_challenge_method: "S256",
      prompt: "select_account",
    });
    expect(SCOPES).not.toMatch(/Mail|Channel|ReadBasic/);
  });
});

describe("parseRedirectUrl", () => {
  it("reads code and state from a pasted localhost URL", () => {
    expect(parseRedirectUrl(" http://localhost:50000/?code=abc&state=s&session_state=x ", 50000)).toEqual({ code: "abc", state: "s" });
    expect(parseRedirectUrl("http://127.0.0.1:50000/?error=access_denied&error_description=No&state=s", 50000)).toEqual({
      error: "access_denied",
      error_description: "No",
      state: "s",
    });
  });

  it("refuses what is not this sign-in's redirect", () => {
    expect(() => parseRedirectUrl("not a url", 50000)).toThrow(/not a URL/);
    expect(() => parseRedirectUrl("https://evil.example/?code=a&state=s", 50000)).toThrow(/http:\/\/localhost/);
    expect(() => parseRedirectUrl("http://localhost:50001/?code=a&state=s", 50000)).toThrow(/another sign-in/);
    expect(() => parseRedirectUrl("http://localhost:50000/", 50000)).toThrow(/no sign-in code/);
  });
});
