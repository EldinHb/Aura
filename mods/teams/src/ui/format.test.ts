import { describe, expect, it } from "vitest";
import { chat, ME_ID, msg } from "../test/ctx";
import { chatAvatar, dayLabel, initials, membersLine, previewOf, sentLength, startsGroup, toneOf } from "./format";

describe("format", () => {
  it("initials: at most two letters", () => {
    expect(initials("Alice Lee")).toBe("AL");
    expect(initials("bob")).toBe("B");
    expect(initials("Carol van der Berg")).toBe("CB");
    expect(initials("Dana Smith (Contractor)")).toBe("DS");
    expect(initials("  ")).toBe("?");
  });

  it("tones are stable per key", () => {
    expect(toneOf("user-alice")).toBe(toneOf("user-alice"));
    expect([0, 1, 2, 3]).toContain(toneOf("x"));
  });

  it("avatars: the other person, a group, or yourself", () => {
    expect(chatAvatar(chat())).toMatchObject({ kind: "person", name: "Alice Lee" });
    expect(chatAvatar(chat({ kind: "group" })).kind).toBe("group");
    expect(chatAvatar(chat({ members: [{ userId: ME_ID, displayName: "Me", me: true }] })).kind).toBe("self");
  });

  it("previews: You for your own, the sender in groups, placeholders", () => {
    expect(previewOf(chat(), ME_ID)).toEqual({ who: null, text: "Can you review the PR?", placeholder: false });
    const mine = chat({ lastMessage: { id: "m", from: "Me Myself", fromId: ME_ID, text: "ok,\nshipping it", at: "2026-11-30T09:00:00Z", system: false } });
    expect(previewOf(mine, ME_ID)).toMatchObject({ who: "You", text: "ok, shipping it" });
    const group = chat({ kind: "group", lastMessage: { id: "m", from: "Bob Example", fromId: "user-bob", text: "[image]", at: "2026-11-30T09:00:00Z", system: false } });
    expect(previewOf(group, ME_ID)).toEqual({ who: "Bob", text: "[image]", placeholder: true });
    expect(previewOf(chat({ lastMessage: null }), ME_ID).text).toBe("No messages yet");
    const deleted = chat({ lastMessage: { id: "m", from: "Bob", fromId: "b", text: "This message was deleted.", at: "2026-11-30T09:00:00Z", system: false } });
    expect(previewOf(deleted, ME_ID)).toMatchObject({ text: "[deleted]", placeholder: true });
  });

  it("members: others first, then you, folded after four", () => {
    const members = ["Alice", "Bob", "Carol", "Dan", "Eve"].map((n) => ({ userId: n, displayName: n, me: false }));
    expect(membersLine(chat({ members: [...members, { userId: ME_ID, displayName: "Me", me: true }] }))).toEqual({ short: "Alice, Bob, Carol, Dan +2", all: "Alice, Bob, Carol, Dan, Eve, You" });
  });

  it("day labels", () => {
    const now = new Date(2026, 10, 30, 12).getTime();
    expect(dayLabel(new Date(2026, 10, 30, 8).toISOString(), now)).toBe("Today");
    expect(dayLabel(new Date(2026, 10, 29, 23).toISOString(), now)).toBe("Yesterday");
    expect(dayLabel(new Date(2026, 10, 26, 9).toISOString(), now)).toBe(new Date(2026, 10, 26).toLocaleDateString(undefined, { weekday: "long" }));
    expect(dayLabel(new Date(2026, 10, 2, 9).toISOString(), now)).toContain("2");
    expect(dayLabel(new Date(2025, 10, 2, 9).toISOString(), now)).toContain("2025");
  });

  it("groups messages by sender within five minutes", () => {
    const a = msg({ id: "1", at: "2026-11-30T09:00:00Z" });
    expect(startsGroup(undefined, a)).toBe(true);
    expect(startsGroup(a, msg({ id: "2", at: "2026-11-30T09:04:00Z" }))).toBe(false);
    expect(startsGroup(a, msg({ id: "3", at: "2026-11-30T09:06:00Z" }))).toBe(true);
    expect(startsGroup(a, msg({ id: "4", at: "2026-11-30T09:01:00Z", mine: true }))).toBe(true);
  });

  it("counts the length the daemon half sends", () => {
    expect(sentLength("a<b\nc")).toBe("a&lt;b<br>c".length);
    expect(sentLength("  x  ")).toBe(1);
  });
});
