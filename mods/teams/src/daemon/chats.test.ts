import { describe, expect, it } from "vitest";
import { chatTitle, isUnread, joinNames, messageLine, previewOf, systemEventText, toMessage, toSummary, unreadMessages } from "./chats";
import { ANN, BOB, chat, ME, message, preview } from "../test/fixtures";

describe("chatTitle", () => {
  it("uses the topic when there is one", () => {
    expect(chatTitle({ topic: " Release ", chatType: "group", members: [] }, ME.id)).toBe("Release");
  });

  it("names the other member of a 1:1 chat", () => {
    expect(chatTitle(chat({ id: "c" }), ME.id)).toBe("Ann Example");
    expect(chatTitle({ chatType: "oneOnOne", members: [{ displayName: "Me Myself", userId: ME.id }] }, ME.id)).toBe("Just you");
  });

  it("lists the other members of an untitled group chat", () => {
    const members = [ME, ANN, BOB, { id: "c", displayName: "Cy" }, { id: "d", displayName: "Di" }].map((m) => ({ displayName: m.displayName, userId: m.id }));
    expect(chatTitle({ chatType: "group", members: members.slice(0, 3) }, ME.id)).toBe("Ann Example and Bob Example");
    expect(chatTitle({ chatType: "group", members }, ME.id)).toBe("Ann Example, Bob Example, Cy and 1 other");
    expect(chatTitle({ chatType: "group", members: [] }, ME.id)).toBe("Chat");
  });

  it("joins names", () => {
    expect(joinNames(["a"])).toBe("a");
    expect(joinNames(["a", "b", "c"])).toBe("a, b and c");
    expect(joinNames(["a", "b", "c", "d", "e"])).toBe("a, b, c and 2 others");
  });
});

describe("isUnread", () => {
  const at = "2026-11-30T10:00:00Z";
  it("is unread when someone else's last message is newer than the last read", () => {
    expect(isUnread(chat({ id: "c", lastMessagePreview: preview("1", ANN, at) }), ME.id)).toBe(true);
  });

  it("is read when the message is older, the user's own, a system line or deleted", () => {
    expect(isUnread(chat({ id: "c", lastMessagePreview: preview("1", ANN, "2026-11-30T08:00:00Z") }), ME.id)).toBe(false);
    expect(isUnread(chat({ id: "c", lastMessagePreview: preview("1", ME, at) }), ME.id)).toBe(false);
    expect(isUnread(chat({ id: "c", lastMessagePreview: { ...preview("1", ANN, at), messageType: "systemEventMessage" } }), ME.id)).toBe(false);
    expect(isUnread(chat({ id: "c", lastMessagePreview: { ...preview("1", ANN, at), isDeleted: true } }), ME.id)).toBe(false);
    expect(isUnread(chat({ id: "c" }), ME.id)).toBe(false);
  });

  it("counts a chat never read as unread", () => {
    expect(isUnread(chat({ id: "c", lastMessagePreview: preview("1", ANN, at), viewpoint: { lastMessageReadDateTime: null } }), ME.id)).toBe(true);
  });
});

describe("toSummary", () => {
  it("maps kind, members, preview and unread", () => {
    const s = toSummary(chat({ id: "c", lastMessagePreview: preview("1", ANN, "2026-11-30T10:00:00Z", "  hello   there ") }), ME.id);
    expect(s).toEqual({
      id: "c",
      title: "Ann Example",
      kind: "oneOnOne",
      members: [
        { userId: ME.id, displayName: "Me Myself", me: true },
        { userId: ANN.id, displayName: "Ann Example", me: false },
      ],
      lastMessage: { id: "1", from: "Ann Example", fromId: ANN.id, text: "hello there", at: "2026-11-30T10:00:00Z", system: false },
      unread: true,
      unreadCount: null,
      webUrl: "https://teams.example.test/c",
    });
    expect(toSummary(chat({ id: "m", chatType: "meeting" }), ME.id).kind).toBe("meeting");
    expect(toSummary(chat({ id: "u", chatType: "unknownFutureValue" }), ME.id).kind).toBe("group");
  });

  it("describes system previews", () => {
    const p = previewOf({ id: "1", createdDateTime: "t", messageType: "systemEventMessage", eventDetail: { "@odata.type": "#microsoft.graph.membersAddedEventMessageDetail" } });
    expect(p?.text).toBe("Members added");
    expect(p?.system).toBe(true);
    expect(systemEventText(null)).toBe("Chat event");
  });
});

describe("toMessage", () => {
  it("maps a message with mentions and file attachments", () => {
    const m = toMessage(
      message("1", ANN, "2026-11-30T10:00:00Z", '<p><at id="0">Me Myself</at> see file<attachment id="a1"></attachment></p>', {
        importance: "high",
        mentions: [{ id: 0, mentionText: "Me Myself", mentioned: { user: { id: ME.id, displayName: "Me Myself" } } }],
        attachments: [{ id: "a1", name: "plan.docx", contentType: "reference", contentUrl: "https://files.example.test/plan.docx" }],
      }),
      "chat",
      ME.id,
    );
    expect(m).toMatchObject({
      id: "1",
      chatId: "chat",
      kind: "message",
      from: { id: ANN.id, name: "Ann Example", kind: "user" },
      mine: false,
      text: "Me Myself see file",
      importance: "high",
      attachments: [{ id: "a1", name: "plan.docx", contentType: "reference", url: "https://files.example.test/plan.docx" }],
      mentions: [{ id: 0, text: "Me Myself", userId: ME.id }],
      agentSend: null,
    });
    expect(messageLine(m!)).toBe("[2026-11-30 10:00 UTC] Ann Example: Me Myself see file [file: plan.docx]");
  });

  it("marks own, deleted and system messages, and skips other types", () => {
    const mine = toMessage(message("1", ME, "2026-11-30T10:00:00Z"), "c", ME.id, { messageId: "1", chatId: "c", sessionId: "s1", text: "hi", at: "t" });
    expect(mine?.mine).toBe(true);
    expect(messageLine(mine!)).toBe("[2026-11-30 10:00 UTC] Me Myself (you, sent by an agent from session s1): hi");
    const deleted = toMessage(message("2", ANN, "t", "<p>secret</p>", { deletedDateTime: "t2" }), "c", ME.id);
    expect(deleted).toMatchObject({ deleted: true, text: "This message was deleted.", body: { content: "" } });
    const sys = toMessage(message("3", null, "2026-11-30T10:00:00Z", "<systemEventMessage/>", { messageType: "systemEventMessage", eventDetail: { "@odata.type": "#microsoft.graph.callEndedEventMessageDetail" } }), "c", ME.id);
    expect(sys).toMatchObject({ kind: "system", from: null, text: "Call ended" });
    expect(messageLine(sys!)).toBe("[2026-11-30 10:00 UTC] (Call ended)");
    expect(toMessage(message("4", ANN, "t", "", { messageType: "typing" }), "c", ME.id)).toBeNull();
  });

  it("finds unread messages from others after the last read", () => {
    const list = [
      toMessage(message("1", ANN, "2026-11-30T09:00:00Z"), "c", ME.id)!,
      toMessage(message("2", ANN, "2026-11-30T10:00:00Z"), "c", ME.id)!,
      toMessage(message("3", ME, "2026-11-30T10:01:00Z"), "c", ME.id)!,
      toMessage(message("4", BOB, "2026-11-30T10:02:00Z"), "c", ME.id)!,
    ];
    expect(unreadMessages(list, "2026-11-30T09:30:00Z").map((m) => m.id)).toEqual(["2", "4"]);
    expect(unreadMessages(list, null).map((m) => m.id)).toEqual(["1", "2", "4"]);
  });
});
