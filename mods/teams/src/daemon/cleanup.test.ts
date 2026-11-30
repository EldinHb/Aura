// Every way a sign-in ends leaves no listener folder behind (`auth/<nonce>/` in the mod's data
// folder), and start-up sweeps what an earlier daemon left.
import { describe, expect, it } from "vitest";
import type { SignInStart } from "../shared/types";
import { setup, until } from "../test/setup";
import { NOT_SIGNED_IN } from "./teams";

const authFiles = (t: Awaited<ReturnType<typeof setup>>) => [...t.host.files.keys()].filter((k) => k.startsWith("auth/"));
const settle = () => new Promise((r) => setTimeout(r, 20));

describe("listener folders", () => {
  it("are gone after a sign-in the browser finished", async () => {
    const t = await setup();
    const start = await t.host.call<SignInStart>("signIn");
    t.py!.browser({ code: "c", state: new URL(start.authUrl).searchParams.get("state")! });
    await until(() => t.events("auth").length > 0);
    await settle();
    expect(authFiles(t)).toEqual([]);
  });

  it("are gone when the browser came back but its code was refused", async () => {
    const t = await setup();
    const start = await t.host.call<SignInStart>("signIn");
    t.ms.tokenAnswers.push({ status: 400, body: { error: "invalid_grant", error_description: "AADSTS70008: expired" } });
    t.py!.browser({ code: "x", state: new URL(start.authUrl).searchParams.get("state")! });
    await until(() => t.events("auth").length > 0);
    await settle();
    expect(authFiles(t)).toEqual([]);
  });

  it("are gone after a pasted address whose code is refused, and a cancel after it", async () => {
    const t = await setup();
    const start = await t.host.call<SignInStart>("signIn");
    t.ms.tokenAnswers.push({ status: 400, body: { error: "invalid_grant", error_description: "AADSTS70008: expired" } });
    const state = new URL(start.authUrl).searchParams.get("state");
    await expect(t.host.call("completeSignIn", { redirectUrl: `${start.redirectUri}/?code=x&state=${state}` })).rejects.toThrow(/AADSTS70008/);
    await t.host.call("cancelSignIn");
    await until(() => t.py!.last().finished);
    await settle();
    expect(authFiles(t)).toEqual([]);
  });

  it("are gone for a replaced sign-in, and for the replacement once cancelled", async () => {
    const t = await setup();
    await t.host.call<SignInStart>("signIn");
    await t.host.call<SignInStart>("signIn");
    await until(() => t.py!.runs[0].finished);
    await settle();
    // Only the running one's folder (its ready file).
    expect(authFiles(t)).toEqual([`${t.py!.runs[1].rel}/ready`]);
    await t.host.call("cancelSignIn");
    await until(() => t.py!.runs[1].finished);
    await settle();
    expect(authFiles(t)).toEqual([]);
  });

  it("left by an earlier daemon are swept at start-up", async () => {
    const t = await setup({ files: { "auth/0123/cancel": "1", "auth/4567/ready": "50000", "secrets/keep.dpapi": "x" } });
    expect(authFiles(t)).toEqual([]);
    expect(t.host.files.has("secrets/keep.dpapi")).toBe(true);
  });
});

describe("teams_send_status signed out", () => {
  it("answers with the sign-in error, like every Teams tool", async () => {
    const t = await setup();
    await expect(t.host.tool("send_status", { requestId: "anything" }, "s1")).rejects.toThrow(NOT_SIGNED_IN);
  });
});
