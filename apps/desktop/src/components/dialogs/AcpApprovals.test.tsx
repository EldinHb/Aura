import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AcpApprovals } from "./AcpApprovals";

afterEach(cleanup);

it("saves presets and custom overrides per agent and reloads them", async () => {
  const values = new Map<string, string>();
  const client = {
    getSetting: async (key: string) => values.get(key) ?? null,
    setSetting: vi.fn(async (key: string, value: string) => { values.set(key, value); return true; }),
  };
  const agents = ["antigravity", "other"].map((id) => ({ id, display_name: id, command: [id], binary: null, source: "builtin", available: true }));
  render(<AcpApprovals agents={agents} client={client} />);
  const field = (name: string) => (screen.getByLabelText(name) as HTMLSelectElement).value;
  fireEvent.click(await screen.findByText("Approve everything"));
  expect(field("Other")).toBe("allow");
  fireEvent.click(screen.getByText("Ask for everything"));
  expect(field("Read")).toBe("ask");
  fireEvent.click(screen.getByText("Auto-approve reads and edits, ask for shell"));
  expect(field("Execute / shell")).toBe("ask");
  fireEvent.change(screen.getByLabelText("Fetch / network"), { target: { value: "allow" } });
  fireEvent.click(screen.getByText("Save policy"));
  await screen.findByText("Policy saved");
  expect(JSON.parse(values.get("acp.approvals.antigravity")!)).toEqual({ read: "allow", edit: "allow", execute: "ask", fetch: "allow", other: "ask" });
  fireEvent.change(screen.getByLabelText("Approval policy for"), { target: { value: "other" } });
  await screen.findByLabelText("Read");
  expect(field("Edit")).toBe("ask");
  fireEvent.change(screen.getByLabelText("Approval policy for"), { target: { value: "antigravity" } });
  await screen.findByLabelText("Read");
  expect(field("Edit")).toBe("allow");
  expect(field("Fetch / network")).toBe("allow");
});
