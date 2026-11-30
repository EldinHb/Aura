// Agents' messages: approval ("ask"), the audit trail, the old setting's migration; and edits
// and deletions in the chat on screen (messagesChanged).
import { describe, expect, it } from "vitest";
import { createTestHost } from "@aura/mod-sdk/testing";
import { migrateSettings } from "../daemon";
import type { InboxData, MessagesChangedEvent, SendRequest, SendRequestResolved, TeamsMessage } from "../shared/types";
import { ANN, chat, message } from "../test/fixtures";
import { setup, until } from "../test/setup";
import { APPROVAL_MS, TOOL_WAIT_MS } from "./teams";
import { DECLINED, SENDING_OFF, UNANSWERED } from "./tools";

async function asking(o: { approvalMs?: number; toolWaitMs?: number } = {}) {
  const t = await setup({ stored: "r", teams: { approvalMs: o.approvalMs ?? 60_000, toolWaitMs: o.toolWaitMs } });
  t.ms.chats = [chat({ id: "c1" })];
  await t.teams.sync();
  const posts = () => t.ms.graphCalls.filter((c) => c.method === "POST" && c.url.endsWith("/messages"));
  /** The agent's call, settled to its text or its error. */
  const ask = (text = "Running late, 10 min", chatId = "c1") =>
    t.host.tool("send_message", { chatId, text }, "session-1234567890").then(
      (ok) => ({ ok: String(ok) }),
      (e: Error) => ({ error: e.message }),
    );
  const nextRequest = async () => {
    await until(() => t.events<SendRequest>("sendRequest").length > 0);
    return t.events<SendRequest>("sendRequest").at(-1)!;
  };
  return { t, posts, ask, nextRequest };
}

describe("agentSending: ask", () => {
  it("holds the message until the user approves, then sends exactly it", async () => {
    const { t, posts, ask, nextRequest } = await asking();
    const call = ask();
    const req = await nextRequest();
    expect(req).toEqual({
      id: expect.any(String),
      chatId: "c1",
      chatTitle: "Ann Example",
      text: "Running late, 10 min",
      sessionId: "session-1234567890",
      at: "2026-11-30T12:00:00.000Z",
      expiresAt: "2026-11-30T12:01:00.000Z",
    });
    expect(posts()).toEqual([]);
    expect(t.host.record.notifications.at(-1)).toEqual({ title: "Agent session session- wants to send to Ann Example", body: "Running late, 10 min", target: "c1" });
    expect(t.host.record.inbox.map((i) => i.data)).toEqual([{ kind: "sendRequest", requestId: req.id, chatId: "c1" } satisfies InboxData]);
    expect(await t.host.call<SendRequest[]>("pendingSends")).toEqual([req]);

    // approveSend's other params change nothing.
    const sent = await t.host.call<TeamsMessage>("approveSend", { id: req.id, chatId: "other", text: "something else" });
    expect(posts()).toHaveLength(1);
    expect(posts()[0].url).toBe("https://graph.microsoft.com/v1.0/chats/c1/messages");
    expect(JSON.parse(posts()[0].body!).body.content).toBe("Running late, 10 min");
    expect(await call).toEqual({ ok: `Sent to "Ann Example" as the user (message id ${sent.id}).` });
    expect(t.events<SendRequestResolved>("sendRequestResolved")).toEqual([{ id: req.id, outcome: "sent", messageId: sent.id }]);
    expect(await t.host.call("pendingSends")).toEqual([]);
    expect(t.host.record.inbox).toEqual([]);
    expect(await t.host.call("agentSends", { chatId: "c1" })).toEqual([expect.objectContaining({ messageId: sent.id, sessionId: "session-1234567890", approval: "user" })]);
    // Answered once only.
    await expect(t.host.call("approveSend", { id: req.id })).rejects.toThrow(/No agent message is waiting/);
    await expect(t.host.call("rejectSend", { id: req.id })).rejects.toThrow(/No agent message is waiting/);
    expect(posts()).toHaveLength(1);
  });

  it("tells the agent when the user declines, and sends nothing", async () => {
    const { t, posts, ask, nextRequest } = await asking();
    const call = ask();
    const req = await nextRequest();
    expect(await t.host.call("rejectSend", { id: req.id })).toBe(true);
    expect(await call).toEqual({ error: DECLINED });
    expect(t.events<SendRequestResolved>("sendRequestResolved")).toEqual([{ id: req.id, outcome: "rejected" }]);
    expect(posts()).toEqual([]);
  });

  it("expires unanswered", async () => {
    const { t, posts, ask } = await asking({ approvalMs: 30 });
    expect(await ask()).toEqual({ error: UNANSWERED });
    expect(t.events<SendRequestResolved>("sendRequestResolved")).toEqual([expect.objectContaining({ outcome: "expired" })]);
    expect(await t.host.call("pendingSends")).toEqual([]);
    expect(posts()).toEqual([]);
  });

  it("ends every open request on sign-out", async () => {
    const { t, posts, ask, nextRequest } = await asking();
    const call = ask();
    const req = await nextRequest();
    await t.host.call("signOut");
    expect(await call).toEqual({ error: UNANSWERED });
    expect(t.events<SendRequestResolved>("sendRequestResolved")).toEqual([{ id: req.id, outcome: "expired", error: "Teams was signed out before the user answered." }]);
    await expect(t.host.call("approveSend", { id: req.id })).rejects.toThrow(/No agent message is waiting/);
    expect(posts()).toEqual([]);
  });

  it("reports a send that fails after approval to the user and the agent", async () => {
    const { t, ask, nextRequest } = await asking();
    const call = ask();
    const req = await nextRequest();
    t.ms.graphOverride = (r) => (r.method === "POST" ? { status: 403, body: { error: { code: "Forbidden", message: "not a member" } } } : undefined);
    await expect(t.host.call("approveSend", { id: req.id })).rejects.toThrow(/403/);
    expect(await call).toEqual({ error: expect.stringMatching(/^Not sent: Microsoft Graph answered 403/) });
    expect(t.events<SendRequestResolved>("sendRequestResolved")).toEqual([{ id: req.id, outcome: "failed", error: expect.stringContaining("403") }]);
    const audit = [...(t.host.collections.get("agentSendAudit")?.values() ?? [])] as Array<{ status: string }>;
    expect(audit.map((a) => a.status)).toEqual(["failed"]);
  });
});

describe("an approval that takes longer than the agent's call", () => {
  it("answers 'waiting' with the request id after the tool wait; the agent then asks teams_send_status", async () => {
    const { t, posts, ask, nextRequest } = await asking({ toolWaitMs: 20 });
    const answer = await ask();
    const req = await nextRequest();
    expect(answer).toEqual({
      ok: `Waiting for the user's approval in Aura (request ${req.id}, expires ${req.expiresAt}). Call teams_send_status with this id to learn the outcome; do not send again.`,
    });
    const status = (session = "session-1234567890") =>
      t.host.tool("send_status", { requestId: req.id }, session).then(
        (ok) => String(ok),
        (e: Error) => `error: ${e.message}`,
      );
    expect(await status()).toBe(`pending: still waiting for the user's approval in Aura (request ${req.id}, expires ${req.expiresAt}). Do not send it again; check later.`);
    // Another session cannot look at it.
    expect(await status("session-other")).toMatch(/^error: No send request with that id from this session/);
    // The request is still open for the user.
    const sent = await t.host.call<TeamsMessage>("approveSend", { id: req.id });
    expect(posts()).toHaveLength(1);
    expect(await status()).toBe(`sent: Sent to "Ann Example" as the user (message id ${sent.id}).`);
    expect(await status("session-other")).toMatch(/^error: No send request/);
  });

  it("reports declined, expired and failed requests", async () => {
    const { t, ask, nextRequest } = await asking({ toolWaitMs: 10, approvalMs: 200 });
    const status = (id: string) => t.host.tool("send_status", { requestId: id }, "session-1234567890").then(String);

    await ask("one");
    const declined = await nextRequest();
    await t.host.call("rejectSend", { id: declined.id });
    expect(await status(declined.id)).toBe(`rejected: ${DECLINED}`);

    await ask("two");
    const failing = await nextRequest();
    t.ms.graphOverride = (r) => (r.method === "POST" ? { status: 403, body: { error: { code: "Forbidden", message: "no" } } } : undefined);
    await t.host.call("approveSend", { id: failing.id }).catch(() => {});
    expect(await status(failing.id)).toMatch(/^failed: Not sent: Microsoft Graph answered 403/);

    await ask("three");
    const late = await nextRequest();
    await until(() => t.events<SendRequestResolved>("sendRequestResolved").some((e) => e.id === late.id));
    expect(await status(late.id)).toBe(`expired: ${UNANSWERED}`);
    await expect(t.host.tool("send_status", { requestId: "nope" }, "session-1234567890")).rejects.toThrow(/No send request with that id/);
  });

  it("gives the user 15 minutes and the agent's call about 40 seconds by default", async () => {
    expect(APPROVAL_MS).toBe(15 * 60_000);
    expect(TOOL_WAIT_MS).toBe(40_000);
    const t = await setup({ stored: "r" });
    t.ms.chats = [chat({ id: "c1" })];
    await t.teams.sync();
    const { request } = await t.teams.requestAgentSend("s1", "c1", "hi");
    expect(Date.parse(request!.expiresAt) - Date.parse(request!.at)).toBe(15 * 60_000);
    expect(t.host.tools().find((d) => d.name === "send_message")?.description).toMatch(/about 40 seconds.*teams_send_status.*15 minutes/s);
    t.dispose();
  });
});

describe("agentSending: off and allow", () => {
  it("off refuses before anything is asked", async () => {
    const t = await setup({ stored: "r", settings: { agentSending: "off" } });
    await expect(t.host.tool("send_message", { chatId: "c1", text: "hi" })).rejects.toThrow(SENDING_OFF);
    expect(t.events("sendRequest")).toEqual([]);
  });

  it("an old agentsMaySend: false still means off, and is migrated", async () => {
    const host = createTestHost({ id: "teams", settings: { agentsMaySend: false } });
    await migrateSettings(host.api);
    expect(host.api.settings.get("agentSending")).toBe("off");
    expect(host.api.settings.get("agentsMaySend")).toBeNull();
    const kept = createTestHost({ id: "teams", settings: { agentsMaySend: true, agentSending: "allow" } });
    await migrateSettings(kept.api);
    expect(kept.api.settings.get("agentSending")).toBe("allow");
    // Before the migration ran, the old value is honoured.
    const t = await setup({ stored: "r", settings: { agentsMaySend: false } });
    expect(t.teams.agentSending()).toBe("off");
  });
});

describe("audit of agents' messages", () => {
  /** Makes puts to the audit collection fail when `when(doc)` says so. */
  function failAudit(t: Awaited<ReturnType<typeof setup>>, when: (doc: any) => boolean) {
    const real = t.host.api.storage.collection.bind(t.host.api.storage);
    t.host.api.storage.collection = ((name: string) => {
      const col = real(name);
      if (name !== "agentSendAudit") return col;
      return { ...col, put: async (id: string, doc: any) => (when(doc) ? Promise.reject(new Error("disk full")) : col.put(id, doc)) };
    }) as typeof t.host.api.storage.collection;
  }

  it("records the message as pending before it goes out, then sent", async () => {
    const t = await setup({ stored: "r", settings: { agentSending: "allow" } });
    const seen: string[] = [];
    const real = t.host.api.storage.collection.bind(t.host.api.storage);
    t.host.api.storage.collection = ((name: string) => {
      const col = real(name);
      return name === "agentSendAudit" ? { ...col, put: async (id: string, doc: any) => (seen.push(`${doc.status}@${t.ms.graphCalls.filter((c) => c.method === "POST").length}`), col.put(id, doc)) } : col;
    }) as typeof t.host.api.storage.collection;
    await t.host.tool("send_message", { chatId: "c1", text: "hi" }, "s1");
    expect(seen).toEqual(["pending@0", "sent@1"]);
  });

  it("does not send when the pending record cannot be written", async () => {
    const t = await setup({ stored: "r", settings: { agentSending: "allow" } });
    failAudit(t, (doc) => doc.status === "pending");
    await expect(t.host.tool("send_message", { chatId: "c1", text: "hi" }, "s1")).rejects.toThrow(/^Not sent: Aura could not record the message in its audit log \(disk full\)/);
    expect(t.ms.graphCalls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("says sent, not failed, when only the final audit update fails", async () => {
    const t = await setup({ stored: "r", settings: { agentSending: "allow" } });
    failAudit(t, (doc) => doc.status === "sent");
    const answer = await t.host.tool("send_message", { chatId: "c1", text: "hi" }, "s1");
    expect(answer).toMatch(/^Sent to chat c1 as the user \(message id sent-\d+\)\. Aura could not finish recording it in its audit log \(disk full\); do not send it again\.$/);
    expect(t.ms.graphCalls.filter((c) => c.method === "POST")).toHaveLength(1);
  });
});

describe("messagesChanged", () => {
  it("re-reads the shown chat each poll and reports edited and deleted messages", async () => {
    const t = await setup({ stored: "r" });
    t.ms.chats = [chat({ id: "c1" })];
    await t.teams.sync();
    const m = (id: string, over: Record<string, unknown> = {}) => message(id, ANN, `2026-11-30T10:0${id}:00Z`, `<p>m${id}</p>`, { lastModifiedDateTime: `2026-11-30T10:0${id}:00Z`, ...over });
    t.ms.messages.c1 = [m("1"), m("2"), m("3")];
    await t.host.call("viewing", { chatId: "c1", focused: false });
    await t.host.call("messages", { chatId: "c1" }); // what the UI shows: the baseline
    expect(await t.teams.poll()).toBe(30_000);
    expect(t.events("messagesChanged")).toEqual([]);

    t.ms.messages.c1 = [
      m("1"),
      m("2", { body: { contentType: "html", content: "<p>m2, edited</p>" }, lastEditedDateTime: "2026-11-30T11:00:00Z", lastModifiedDateTime: "2026-11-30T11:00:00Z" }),
      m("3", { deletedDateTime: "2026-11-30T11:01:00Z", lastModifiedDateTime: "2026-11-30T11:01:00Z" }),
      m("4"),
    ];
    await t.teams.poll();
    const ev = t.events<MessagesChangedEvent>("messagesChanged");
    expect(ev).toHaveLength(1);
    expect(ev[0].chatId).toBe("c1");
    expect(ev[0].messages.map((x) => [x.id, x.text, x.editedAt, x.deleted])).toEqual([
      ["2", "m2, edited", "2026-11-30T11:00:00Z", false],
      ["3", "This message was deleted.", null, true],
    ]);
    await t.teams.poll();
    expect(t.events("messagesChanged")).toHaveLength(1);
  });

  it("reads nothing extra when no chat is shown or the report is stale", async () => {
    const t = await setup({ stored: "r" });
    t.ms.chats = [];
    const reads = () => t.ms.graphCalls.filter((c) => c.url.includes("/me/chats/c1/messages")).length;
    await t.teams.poll();
    expect(reads()).toBe(0);
    await t.host.call("viewing", { chatId: "c1", focused: true });
    await t.teams.poll();
    expect(reads()).toBe(1);
    t.advance(61_000);
    await t.teams.poll();
    expect(reads()).toBe(1);
  });
});
