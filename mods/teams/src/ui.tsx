// The teams mod's UI half: a "Teams" sidebar tab (sign-in, then the chats; the unread count as
// its badge), a chat in a main-area tab (`chat` view), the unread count in the status bar, the
// commands, and opening a chat from a notification or an inbox item. Desktop notifications come
// from the daemon half.
import { defineUi, type UiApi } from "@aura/mod-sdk/ui";
import { openExternal } from "@aura/host";
import "./ui.css";
import { setCtx } from "./ui/ctx";
import { ChatView } from "./ui/ChatView";
import { clearImageCache, IMAGE_DIALOG, ImageDialog, watchImageAccount } from "./ui/media";
import { ChatPicker, PICKER_DIALOG } from "./ui/ChatPicker";
import { openInboxItem, TeamsInboxItem } from "./ui/InboxItem";
import { openLatestUnread, showTab, StatusItem, TAB_ID } from "./ui/StatusItem";
import { CHAT_VIEW, connect, initialState, markRead, markUnread, message, openChat, refresh, signIn, signOut, unreadChats, useTeams } from "./ui/store";
import { TeamsTab } from "./ui/TeamsTab";
import { computerNow } from "./ui/computer";

const KEYWORDS = ["teams", "chat", "microsoft", "message"];

export function activate(ctx: UiApi) {
  setCtx(ctx);
  // Teams on a paired computer signs in and out there, never from here.
  ctx.context.set("remote", computerNow().remote);
  const onHost = () => {
    const c = computerNow();
    if (!c.remote) return false;
    ctx.toast(`Teams signs in and out on ${c.name}: do it in Aura there.`, "info");
    return true;
  };
  const report = (what: string) => (e: unknown) => ctx.toast(`${what}: ${message(e)}`, "error");
  const unreadKey = useTeams.subscribe((s) => ctx.context.set("hasUnread", unreadChats(s.chats).length > 0));
  const activeKey = useTeams.subscribe((s) => ctx.context.set("chatOpen", s.activeChatId !== null));
  let unread = -1;
  const badge = (n: number) => {
    if (n === unread) return;
    unread = n;
    ctx.ui.setSidebarTabBadge(TAB_ID, n, `${n} unread chat${n === 1 ? "" : "s"}`);
  };
  const unreadBadge = useTeams.subscribe((s) => badge(unreadChats(s.chats).length));
  const off = [
    connect(),
    unreadKey,
    activeKey,
    unreadBadge,
    ctx.ui.sidebarTab({ id: TAB_ID, title: "Teams", order: 50, component: TeamsTab }),
    ctx.ui.view({ id: CHAT_VIEW, title: "Teams", component: ChatView }),
    ctx.ui.dialog({ id: IMAGE_DIALOG, component: ImageDialog }),
    watchImageAccount(),
    ctx.ui.statusBarItem({ id: "unread", order: 50, component: StatusItem }),
    ctx.ui.dialog({ id: PICKER_DIALOG, component: ChatPicker }),
    ctx.ui.inboxRenderer({ component: TeamsInboxItem, open: openInboxItem }),
    // The daemon half's notifications carry the chat id.
    ctx.onNotificationClick((target) => {
      if (typeof target === "string" && target) openChat(target);
    }),
    ctx.commands.register({
      id: "open",
      title: "Teams: Open chat…",
      group: "Teams",
      keywords: KEYWORDS,
      when: "mod.teams.signedIn",
      run: () => ctx.openDialog(PICKER_DIALOG),
    }),
    ctx.commands.register({
      id: "signIn",
      title: "Teams: Sign in",
      group: "Teams",
      keywords: [...KEYWORDS, "login", "account"],
      when: "!mod.teams.signedIn, !mod.teams.remote",
      run: async () => {
        if (onHost()) return;
        showTab();
        await signIn().catch(report("Could not start the Teams sign-in"));
      },
    }),
    ctx.commands.register({
      id: "signOut",
      title: "Teams: Sign out",
      group: "Teams",
      keywords: [...KEYWORDS, "logout", "account"],
      when: "mod.teams.signedIn, !mod.teams.remote",
      run: async () => {
        if (onHost()) return;
        const ok = await ctx.confirm({ title: "Sign out of Teams?", message: "Your chats leave Aura and the saved sign-in is removed. Agents can no longer read or send Teams chats.", danger: true });
        if (ok) await signOut().catch(report("Could not sign out of Teams"));
      },
    }),
    ctx.commands.register({
      id: "refresh",
      title: "Teams: Refresh",
      group: "Teams",
      keywords: KEYWORDS,
      when: "mod.teams.signedIn",
      run: () => refresh(),
    }),
    ctx.commands.register({
      id: "latestUnread",
      title: "Teams: Open latest unread",
      group: "Teams",
      keywords: [...KEYWORDS, "unread"],
      when: "mod.teams.signedIn",
      run: () => {
        if (!openLatestUnread()) ctx.toast("No unread Teams chats", "info");
      },
    }),
    ctx.commands.register({
      id: "markAllRead",
      title: "Teams: Mark all as read",
      group: "Teams",
      keywords: [...KEYWORDS, "unread"],
      when: "mod.teams.signedIn, mod.teams.hasUnread",
      run: async () => {
        await Promise.all(unreadChats(useTeams.getState().chats).map((c) => markRead(c.id)));
      },
    }),
    ctx.commands.register({
      id: "markUnread",
      title: "Teams: Mark as unread",
      group: "Teams",
      keywords: [...KEYWORDS, "unread"],
      when: "mod.teams.chatOpen",
      run: () => {
        const id = useTeams.getState().activeChatId;
        if (id) void markUnread(id);
      },
    }),
    ctx.commands.register({
      id: "openInTeams",
      title: "Teams: Open in Teams",
      group: "Teams",
      keywords: [...KEYWORDS, "browser"],
      when: "mod.teams.chatOpen",
      run: () => {
        const { activeChatId, chats } = useTeams.getState();
        const url = chats.find((c) => c.id === activeChatId)?.webUrl;
        if (url) void openExternal(url);
        else ctx.toast("This chat has no Teams link", "info");
      },
    }),
  ];
  return () => {
    off.forEach((dispose) => dispose());
    useTeams.setState(initialState);
    clearImageCache();
    setCtx(null);
  };
}

export default defineUi(activate);
