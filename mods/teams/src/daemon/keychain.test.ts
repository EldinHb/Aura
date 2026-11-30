import { describe, expect, it } from "vitest";
import { createTestHost } from "@aura/mod-sdk/testing";
import { CHUNK, chunks, decodeSecret, encodeSecret, Keychain, SERVICE } from "./keychain";

/**
 * /usr/bin/security over a Map: `-i` scripts on stdin, `find-generic-password -w`,
 * `delete-generic-password`. `stuck` accounts refuse deletion with `stuckCode` (0: claims success).
 */
function fakeSecurity(o: { stuck?: string[]; stuckCode?: number } = {}) {
  const host = createTestHost({ id: "teams" });
  const items = new Map<string, string>();
  const argvs: string[][] = [];
  const word = (line: string, flag: string) => new RegExp(`${flag} "([^"]*)"`).exec(line)?.[1];
  host.process.route((bin, args, opts) => {
    if (bin !== "security") return undefined;
    argvs.push(args);
    if (args[0] === "-i") {
      for (const line of (opts.stdin ?? "").split("\n").filter(Boolean)) {
        // security -i refuses lines over about 4 KB.
        if (line.length > 4000) continue;
        const key = `${word(line, "-s")}|${word(line, "-a")}`;
        if (line.startsWith("add-generic-password")) items.set(key, word(line, "-w")!);
        if (line.startsWith("delete-generic-password")) items.delete(key);
      }
      return { code: 0 };
    }
    if (args[0] === "delete-generic-password") {
      const account = args[args.indexOf("-a") + 1];
      const key = `${args[args.indexOf("-s") + 1]}|${account}`;
      if (o.stuck?.includes(account) && items.has(key)) return { code: o.stuckCode ?? 1, stderr: `SecKeychainItemDelete: secret-ish ${items.get(key)}` };
      if (!items.has(key)) return { code: 44 };
      items.delete(key);
      return { code: 0 };
    }
    if (args[0] === "find-generic-password") {
      const v = items.get(`${args[args.indexOf("-s") + 1]}|${args[args.indexOf("-a") + 1]}`);
      return v === undefined ? { code: 44, stderr: "The specified item could not be found in the keychain." } : { code: 0, stdout: `${v}\n` };
    }
    return { code: 1 };
  });
  return { host, items, argvs };
}

const ACCOUNT = "00000000-0000-0000-0000-000000000002/00000000-0000-0000-0000-000000000001";

describe("Keychain", () => {
  it("stores, reads back and clears a token, never on a command line", async () => {
    const { host, items, argvs } = fakeSecurity();
    const kc = new Keychain(host.api, ACCOUNT);
    expect(await kc.load()).toBeNull();
    const token = "0.AAAA-secret_token.value*!";
    await kc.save(token);
    expect(await kc.load()).toBe(token);
    expect(items.get(`${SERVICE}|${ACCOUNT}`)).toBe("v1:1");
    expect(argvs.flat().join(" ")).not.toContain("secret_token");
    await kc.clear();
    expect(items.size).toBe(0);
    expect(await kc.load()).toBeNull();
  });

  it("splits a long token into chunks under security -i's line limit, and drops stale chunks", async () => {
    const { host, items } = fakeSecurity();
    const kc = new Keychain(host.api, ACCOUNT);
    const long = "x".repeat(CHUNK * 2 + 10);
    await kc.save(long);
    expect(items.get(`${SERVICE}|${ACCOUNT}`)).toBe("v1:3");
    expect(await kc.load()).toBe(long);
    await kc.save("short");
    expect(await kc.load()).toBe("short");
    expect([...items.keys()].filter((k) => k.includes("#"))).toEqual([`${SERVICE}|${ACCOUNT}#0`]);
  });

  it("clear() reports a deletion that fails, without security's output", async () => {
    const { host, items } = fakeSecurity({ stuck: [`${ACCOUNT}#0`] });
    const kc = new Keychain(host.api, ACCOUNT);
    await kc.save("tok-secret");
    const err = await kc.clear().then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/1 Keychain item\(s\) could not be deleted \(security exit 1\)/);
    expect(err?.message).not.toContain("tok-secret");
    expect([...items.keys()]).toEqual([`${SERVICE}|${ACCOUNT}#0`]);
  });

  it("clear() checks that the items are gone even when security says it deleted them", async () => {
    const { host } = fakeSecurity({ stuck: [ACCOUNT], stuckCode: 0 });
    const kc = new Keychain(host.api, ACCOUNT);
    await kc.save("tok");
    await expect(kc.clear()).rejects.toThrow(/still there/);
  });

  it("fails loudly when the token did not stick", async () => {
    // Every write is a no-op: the read-back finds nothing.
    const host = createTestHost({ id: "teams" });
    host.process.route((_bin, args) => (args[0] === "-i" ? { code: 0 } : { code: 44 }));
    await expect(new Keychain(host.api, ACCOUNT).save("tok")).rejects.toThrow(/could not be saved/);
  });

  it("reports a Keychain that cannot be read", async () => {
    const host = createTestHost({ id: "teams" });
    host.process.route(() => ({ code: 51 }));
    await expect(new Keychain(host.api, ACCOUNT).load()).rejects.toThrow(/could not be read/);
  });

  it("encodes tokens with characters security -i would mangle", () => {
    expect(encodeSecret("plain-token.1")).toBe("plain-token.1");
    const odd = 'has "quotes" and \\ spaces é';
    expect(encodeSecret(odd)).toMatch(/^b64:/);
    expect(decodeSecret(encodeSecret(odd))).toBe(odd);
    expect(chunks("abcdef", 4)).toEqual(["abcd", "ef"]);
  });
});
