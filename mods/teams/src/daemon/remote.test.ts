// Paired computers (docs/design/remote-mods.md §9): what mod.json offers them, the sign-in RPCs
// they never reach, and an agent's message approved on one.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { SendRequest, TeamsMessage } from "../shared/types";
import { RPC } from "../shared/types";
import { chat } from "../test/fixtures";
import { setup, until } from "../test/setup";

const PC = { deviceId: "device-0001", deviceName: "Windows PC" };
const remote = { kind: "remote" as const, ...PC };
const viaMod = { kind: "mod" as const, id: "other", via: PC };
const SIGN_IN = [RPC.signIn, RPC.completeSignIn, RPC.cancelSignIn, RPC.signOut];

describe("mod.json remote section", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../mod.json", import.meta.url), "utf8"));

  it("offers the chats, sending and approvals, never signing in or out", () => {
    const rpc: string[] = manifest.remote.rpc;
    for (const name of SIGN_IN) expect(rpc).not.toContain(name);
    for (const name of [RPC.status, RPC.chats, RPC.messages, RPC.send, RPC.approveSend, RPC.rejectSend, RPC.pendingSends, RPC.viewing])
      expect(rpc).toContain(name);
    // Every name is one the daemon half handles.
    const handled = new Set(Object.values(RPC));
    for (const name of rpc) expect(handled.has(name as never), name).toBe(true);
    expect(manifest.remote.settings).toEqual(["pollSeconds"]);
    expect(manifest.remote.inbox).toBe(true);
    expect(manifest.remote.notify).toBe(true);
  });
});

describe("a paired computer", () => {
  it("cannot sign in or out, directly or through another mod", async () => {
    const t = await setup({ stored: "r" });
    for (const caller of [remote, viaMod]) {
      for (const name of SIGN_IN) {
        await expect(t.host.call(name, { redirectUrl: "http://localhost:1/?code=x&state=y" }, caller)).rejects.toMatchObject({
          code: "local_only",
          message: expect.stringMatching(/only on the computer it runs on/),
        });
      }
    }
    // Still signed in: nothing reached the sign-in.
    expect((await t.host.call<{ signedIn: boolean }>("status", {}, remote)).signedIn).toBe(true);
    // The user here still can.
    await t.host.call("signOut");
    expect((await t.host.call<{ signedIn: boolean }>("status")).signedIn).toBe(false);
  });

  it("approves an agent's message, recorded with the computer's id and name", async () => {
    const t = await setup({ stored: "r", teams: { approvalMs: 60_000 } });
    t.ms.chats = [chat({ id: "c1" })];
    await t.teams.sync();
    const call = t.host.tool("send_message", { chatId: "c1", text: "On my way" }, "session-1234567890").catch(() => {});
    await until(() => t.events<SendRequest>("sendRequest").length > 0);
    const req = t.events<SendRequest>("sendRequest").at(-1)!;
    const sent = await t.host.call<TeamsMessage>("approveSend", { id: req.id }, remote);
    await call;
    expect(await t.host.call("agentSends", { chatId: "c1" }, remote)).toEqual([
      expect.objectContaining({ messageId: sent.id, approval: "remote", approvedBy: PC }),
    ]);
    const audit = [...(t.host.collections.get("agentSendAudit")?.values() ?? [])] as Array<Record<string, unknown>>;
    expect(audit).toEqual([expect.objectContaining({ status: "sent", approval: "remote", approvedBy: PC })]);
  });

  it("an approval here stays the user's", async () => {
    const t = await setup({ stored: "r", teams: { approvalMs: 60_000 } });
    t.ms.chats = [chat({ id: "c1" })];
    await t.teams.sync();
    const call = t.host.tool("send_message", { chatId: "c1", text: "Hi" }, "session-1234567890").catch(() => {});
    await until(() => t.events<SendRequest>("sendRequest").length > 0);
    const req = t.events<SendRequest>("sendRequest").at(-1)!;
    await t.host.call("approveSend", { id: req.id });
    await call;
    const [send] = await t.host.call<Array<Record<string, unknown>>>("agentSends", { chatId: "c1" });
    expect(send.approval).toBe("user");
    expect(send.approvedBy).toBeUndefined();
  });
});
