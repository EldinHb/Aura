import { describe, expect, it } from "vitest";
import { createTestHost } from "@aura/mod-sdk/testing";
import { checkConfig, CLIENT_ID_VAR, readConfig, TENANT_ID_VAR } from "./env";
import { CLIENT_ID, routeEnv, TENANT_ID } from "../test/fixtures";

describe("checkConfig", () => {
  it("takes two GUIDs, trimmed and lower-cased", () => {
    expect(checkConfig(` ${CLIENT_ID.toUpperCase()}\n`, TENANT_ID)).toEqual({ ok: true, config: { clientId: CLIENT_ID, tenantId: TENANT_ID } });
  });

  it("names each missing or malformed variable", () => {
    const missing = checkConfig(null, "");
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error).toContain("AURA_TEAMS_CLIENT_ID is not set");
      expect(missing.error).toContain("AURA_TEAMS_TENANT_ID is not set");
    }
    const bad = checkConfig(CLIENT_ID, "contoso.onmicrosoft.com");
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error).toContain("AURA_TEAMS_TENANT_ID is not a GUID");
      expect(bad.error).not.toContain("AURA_TEAMS_CLIENT_ID");
    }
  });
});

describe("readConfig", () => {
  it("reads each variable with printenv NAME, and nothing else of the environment", async () => {
    const host = createTestHost({ id: "teams" });
    routeEnv(host, { [CLIENT_ID_VAR]: CLIENT_ID, [TENANT_ID_VAR]: TENANT_ID });
    expect(await readConfig(host.api)).toEqual({ ok: true, config: { clientId: CLIENT_ID, tenantId: TENANT_ID } });
    expect(host.record.processes.map((p) => [p.bin, ...p.args]).sort()).toEqual([
      ["printenv", CLIENT_ID_VAR],
      ["printenv", TENANT_ID_VAR],
    ]);
  });

  it("says which variable is unset", async () => {
    const host = createTestHost({ id: "teams" });
    routeEnv(host, { [CLIENT_ID_VAR]: CLIENT_ID });
    const r = await readConfig(host.api);
    expect(r).toEqual({ ok: false, error: expect.stringContaining("AURA_TEAMS_TENANT_ID is not set") });
  });

  it("reports a printenv that cannot run", async () => {
    const host = createTestHost({ id: "teams" });
    const r = await readConfig(host.api);
    expect(r).toEqual({ ok: false, error: expect.stringContaining("could not read its configuration") });
  });
});
