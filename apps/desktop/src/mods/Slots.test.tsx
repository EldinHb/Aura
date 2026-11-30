import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Session } from "../gen";
import { LOCAL, useStore } from "../state/store";
import { localName } from "../state/computers";
import { resetResolutionForTests, setInstanceLive, setShownComputer, slots } from "./registry";
import { InspectorModSections, ModView, SidebarModSections, StatusBarModItems } from "./Slots";

const offs: Array<() => void> = [];
const session = { id: "s1", title: "S" } as Session;

beforeEach(() => {
  useStore.setState({ computer: LOCAL });
});

afterEach(() => {
  cleanup();
  offs.splice(0).forEach((o) => o());
  resetResolutionForTests();
  useStore.setState({ computer: LOCAL });
});

function show(computer: string) {
  act(() => {
    useStore.setState({ computer });
    setShownComputer(computer);
  });
}

it("renders this computer's inspector sections only for this computer's sessions", () => {
  offs.push(slots.inspectorSection.register("pr-status", "pr", { component: () => <div>local pr</div> }));
  offs.push(slots.inspectorSection.register("pr-status", "pr", { component: () => <div>mac pr</div> }, "mac"));
  setInstanceLive(LOCAL, "pr-status", true);
  setInstanceLive("mac", "pr-status", true);
  render(<InspectorModSections session={session} />);
  expect(screen.queryByText("local pr")).not.toBeNull();
  expect(screen.queryByText("mac pr")).toBeNull();
  // A remote's session: only the remote's instance, never this computer's against the wrong daemon.
  show("mac");
  expect(screen.queryByText("local pr")).toBeNull();
  expect(screen.queryByText("mac pr")).not.toBeNull();
  show("pc");
  expect(screen.queryByText("local pr")).toBeNull();
});

it("shows the shown computer's sidebar section, and labels this computer's under a remote without one", () => {
  offs.push(slots.sidebarSection.register("teams", "chats", { title: "Teams", component: () => <div>local chats</div> }));
  offs.push(slots.sidebarSection.register("teams", "chats", { title: "Teams", component: () => <div>mac chats</div> }, "mac"));
  offs.push(slots.statusBarItem.register("teams", "unread", { component: () => <span>3 unread</span> }));
  setInstanceLive(LOCAL, "teams", true);
  setInstanceLive("mac", "teams", true);
  render(
    <>
      <SidebarModSections focused={false} />
      <StatusBarModItems />
    </>,
  );
  expect(screen.queryByText("local chats")).not.toBeNull();
  expect(document.querySelector(".mod-fallback-mark")).toBeNull();
  show("mac");
  expect(screen.queryByText("mac chats")).not.toBeNull();
  expect(screen.queryByText("local chats")).toBeNull();
  show("pc");
  expect(screen.queryByText("local chats")).not.toBeNull();
  expect(document.querySelector(".mod-section-title")?.textContent).toBe(`Teams · ${localName()}`);
  expect(document.querySelector(".mod-fallback-item")?.textContent).toBe(`${localName()}:3 unread`);
});

it("renders a view tab in the instance it was opened from, whatever is shown", () => {
  offs.push(slots.view.register("teams", "chat", { title: "Teams", component: () => <div>local view</div> }));
  offs.push(slots.view.register("teams", "chat", { title: "Teams", component: () => <div>mac view</div> }, "mac"));
  setInstanceLive(LOCAL, "teams", true);
  setInstanceLive("mac", "teams", true);
  show("mac");
  const { rerender } = render(<ModView modId="teams" viewId="chat" props={{}} close={() => {}} active computer="mac" />);
  expect(screen.queryByText("mac view")).not.toBeNull();
  expect(document.querySelector(".mod-fallback-banner")).toBeNull();
  // This computer's view under a remote that has its own twin: still this computer's, and labelled.
  rerender(<ModView modId="teams" viewId="chat" props={{}} close={() => {}} active />);
  expect(screen.queryByText("local view")).not.toBeNull();
  expect(document.querySelector(".mod-fallback-banner")?.textContent).toContain(localName());
  show(LOCAL);
  expect(document.querySelector(".mod-fallback-banner")).toBeNull();
});

it("labels this computer's untitled sidebar section under a remote too, with the mod's name", () => {
  offs.push(slots.sidebarSection.register("notes", "list", { component: () => <div>notes list</div> }));
  setInstanceLive(LOCAL, "notes", true);
  render(<SidebarModSections focused={false} />);
  expect(document.querySelector(".mod-section-title")).toBeNull();
  show("pc");
  expect(screen.queryByText("notes list")).not.toBeNull();
  expect(document.querySelector(".mod-section-title")?.textContent).toBe(`notes · ${localName()}`);
});
