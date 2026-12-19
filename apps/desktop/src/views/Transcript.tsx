import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import type { Item, Turn } from "../gen";
import { useStore } from "../state/store";
import { sessionProviderLabel } from "../lib/acp";
import { clearTranscriptHandle, registerTranscriptCommands, setTranscriptHandle, type TranscriptHandle } from "../commands/transcript";
import { useTabActive } from "../components/tabActive";
import { ItemRow } from "./transcript/ItemRow";
import { ApprovalCard } from "./transcript/ApprovalCard";
import { UserInputCard } from "./transcript/UserInputCard";
import { StepsButton, openSteps } from "./transcript/Steps";
import { replySteps, transcriptTree, type StepGroup } from "./transcript/replySteps";
import { auraMessage } from "../lib/auraMessage";
import { orchestratorMessages, sentTexts } from "../lib/orchestration";
import { durationMs, fmtDuration, isCardKind, lastBoundaryIndex } from "./transcript/format";
import { TurnUsageLine, useSessionTurnUsage } from "../features/usage/TurnUsageLine";
import { ResultCard } from "./work/ResultCard";
import { BlockerBanner } from "./work/BlockerBanner";

let commandsRegistered: (() => void) | null = null;
let mounted = 0;

type Row =
  | { kind: "turn"; turn: Turn; key: string }
  /** What a finished turn spent, under its last reply. */
  | { kind: "turn-usage"; turn: Turn; key: string }
  | { kind: "item"; item: Item; key: string; nested: boolean; stale: boolean }
  | { kind: "steps"; group: StepGroup; key: string; stale: boolean }
  | { kind: "approval"; id: string; key: string }
  | { kind: "input"; id: string; key: string }
  | { kind: "notice"; key: string; level: string; message: string }
  /** The Result card, under the turn that set the session's latest result. */
  | { kind: "result"; key: string }
  /** What stopped the agent and needs the user. */
  | { kind: "blocker"; key: string }
  /** "Iteration 2 · 3h after the last result": the user followed up on a result. */
  | { kind: "iteration"; key: string; n: number; after: string }
  | { kind: "notices-clear"; key: string };

function TurnDivider({ turn }: { turn: Turn }) {
  const running = turn.status === "running";
  const dur = fmtDuration(durationMs(turn.started_at, turn.ended_at));
  return (
    <div className={clsx("turn-divider", turn.status)}>
      <span className={clsx("dot", running ? "info pulse" : turn.status === "completed" ? "ok" : turn.status === "failed" ? "err" : "warn")} />
      <span>{running ? "working…" : turn.status === "interrupted" ? "Stopped by you" : turn.status}</span>
      {dur && <span className="dim">{dur}</span>}
      {turn.error && <span className="err-text">{turn.error}</span>}
    </div>
  );
}

export function Transcript({ sessionId }: { sessionId: string }) {
  const t = useStore((s) => s.transcripts[sessionId]);
  // What each turn spent, with its cost, for the line under its reply.
  useSessionTurnUsage(sessionId);
  const session = useStore((s) => s.sessions[sessionId]);
  const providers = useStore((s) => s.providers);
  const cursorItemId = useStore((s) => s.cursorItemId);
  const setCursorItem = useStore((s) => s.setCursorItem);
  const showReasoning = useStore((s) => s.settings.showReasoning);
  const toast = useStore((s) => s.toast);
  const client = useStore((s) => s.client);
  const clearNotices = useCallback(async () => {
    try {
      await client?.clearNotices(sessionId);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    }
  }, [client, sessionId, toast]);
  // A worker tells its orchestrator's messages apart from the user's; old
  // transcripts need the orchestrator's history for that (see `orchestratorMessages`).
  const lead = session?.orchestrator_id ?? null;
  const leadTranscript = useStore((s) => (lead ? s.transcripts[lead] : undefined));
  const sent = useMemo(() => (leadTranscript?.loaded ? sentTexts(Object.values(leadTranscript.items)) : undefined), [leadTranscript]);
  const origins = useMemo(() => (t && lead ? orchestratorMessages({ orchestrator_id: lead }, transcriptTree(t.order, t.items).top, sent) : null), [t, lead, sent]);
  useEffect(() => {
    if (lead && origins?.needsSent) useStore.getState().loadTranscript(lead);
  }, [lead, origins?.needsSent]);
  // The latest result's card goes under its turn; the next user message after it starts an iteration.
  const resultTurn = session?.result?.turn_id ?? null;
  const resultEnded = session?.result?.ended_at ?? null;
  const iteration = session?.iteration ?? 0;
  const blocked = !!session?.blocker;
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [atBottom, setAtBottom] = useState(true);
  const rootRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);

  useEffect(() => {
    mounted++;
    if (!commandsRegistered) commandsRegistered = registerTranscriptCommands();
    return () => {
      mounted--;
      if (mounted === 0 && commandsRegistered) {
        commandsRegistered();
        commandsRegistered = null;
      }
    };
  }, []);

  // `stepOf` maps every item folded into a steps row, subagent children included, to that row's key.
  const { rows, stepOf } = useMemo(() => {
    const out: Row[] = [];
    const stepOf = new Map<string, string>();
    if (!t) return { rows: out, stepOf };
    const { top, byParent, groups } = replySteps(t.order, t.items, showReasoning);
    const turnsById = new Map(t.turns.map((x) => [x.id, x]));
    let lastTurn: string | null | undefined;
    const approvalsByItem = new Map<string, string[]>();
    const inputsByItem = new Map<string, string[]>();
    const pendingApprovals = Object.values(t.approvals).sort((a, b) => a.created_at.localeCompare(b.created_at));
    const pendingInputs = Object.values(t.inputs).sort((a, b) => a.created_at.localeCompare(b.created_at));
    const looseApprovals: string[] = [];
    const looseInputs: string[] = [];
    for (const a of pendingApprovals) {
      if (a.item_id && t.items[a.item_id]) (approvalsByItem.get(a.item_id) ?? approvalsByItem.set(a.item_id, []).get(a.item_id)!).push(a.id);
      else looseApprovals.push(a.id);
    }
    for (const r of pendingInputs) {
      if (r.item_id && t.items[r.item_id]) (inputsByItem.get(r.item_id) ?? inputsByItem.set(r.item_id, []).get(r.item_id)!).push(r.id);
      else looseInputs.push(r.id);
    }
    const pushPending = (it: Item) => {
      for (const id of approvalsByItem.get(it.id) ?? []) out.push({ kind: "approval", id, key: `approval:${id}` });
      for (const id of inputsByItem.get(it.id) ?? []) out.push({ kind: "input", id, key: `input:${id}` });
    };
    const pushItem = (it: Item, nested: boolean, stale: boolean) => {
      if (it.kind === "reasoning" && !showReasoning) return;
      out.push({ kind: "item", item: it, key: it.id, nested, stale });
      pushPending(it);
    };
    // Items above the latest clear or compaction are no longer in the agent's context.
    const boundary = lastBoundaryIndex(top);
    // Under a finished turn's last reply, what it spent.
    const pushUsage = (turnId: string | null | undefined) => {
      const turn = turnId ? turnsById.get(turnId) : undefined;
      if (turn && turn.status !== "running") out.push({ kind: "turn-usage", turn, key: `turn-usage:${turn.id}` });
      if (turnId && turnId === resultTurn) out.push({ kind: "result", key: `result:${turnId}` });
    };
    // Each turn that starts a new iteration gets a divider, with how long after the last one
    // it came. A daemon without `Turn.iteration`: only the user's first message after the latest
    // result, with the session's iteration.
    const numbered = t.turns.some((x) => x.iteration !== undefined);
    let lastIteration: number | null = null;
    let lastEnded: string | null = null;
    let afterResult = false;
    let iterated = false;
    for (const [i, it] of top.entries()) {
      if (it.turn_id !== lastTurn) {
        pushUsage(lastTurn);
        if (lastTurn && lastTurn === resultTurn) afterResult = true;
        const before = lastTurn ? turnsById.get(lastTurn) : undefined;
        if (before?.ended_at) lastEnded = before.ended_at;
        lastTurn = it.turn_id;
        const turn = it.turn_id ? turnsById.get(it.turn_id) : undefined;
        if (numbered) {
          const n = turn?.iteration;
          if (n !== undefined && lastIteration !== null && n > lastIteration && n > 0) {
            out.push({ kind: "iteration", key: `iteration:${turn!.id}`, n, after: lastEnded ? fmtDuration(durationMs(lastEnded, turn!.started_at)) : "" });
          }
          if (n !== undefined) lastIteration = n;
        } else if (afterResult && !iterated && iteration > 0 && it.kind === "user_message" && !auraMessage(it)) {
          iterated = true;
          out.push({ kind: "iteration", key: `iteration:${it.id}`, n: iteration, after: resultEnded && it.started_at ? fmtDuration(durationMs(resultEnded, it.started_at)) : "" });
        }
        // A turn on a message from Aura shows in its group's row, unless it went wrong.
        const byAura = !!groups.get(it.id)?.aura || (i > 0 && !!auraMessage(top[i - 1]));
        if (turn && turn.status !== "running" && !(byAura && turn.status === "completed")) out.push({ kind: "turn", turn, key: `turn:${turn.id}` });
      }
      const group = groups.get(it.id);
      if (group) {
        // The whole group sits where its first step was; approvals and questions
        // for any of its steps stay in the chat right below it.
        const key = `steps:${group.id}`;
        if (group.id === it.id) out.push({ kind: "steps", group, key, stale: i < boundary });
        stepOf.set(it.id, key);
        pushPending(it);
        for (const child of byParent.get(it.id) ?? []) {
          stepOf.set(child.id, key);
          pushPending(child);
        }
        continue;
      }
      pushItem(it, false, i < boundary);
      for (const child of byParent.get(it.id) ?? []) pushItem(child, true, i < boundary);
    }
    pushUsage(lastTurn);
    for (const id of looseApprovals) out.push({ kind: "approval", id, key: `approval:${id}` });
    for (const id of looseInputs) out.push({ kind: "input", id, key: `input:${id}` });
    const running = t.turns.find((x) => x.status === "running");
    if (running) out.push({ kind: "turn", turn: running, key: `turn:${running.id}` });
    if (blocked) out.push({ kind: "blocker", key: "blocker" });
    for (const n of t.notices.slice(-5)) out.push({ kind: "notice", key: `notice:${n.id}`, level: n.level, message: n.message });
    if (t.notices.length > 0) out.push({ kind: "notices-clear", key: "notices-clear" });
    return { rows: out, stepOf };
  }, [t, showReasoning, resultTurn, resultEnded, iteration, blocked]);

  const navigable = useMemo(() => rows.filter((r) => r.kind === "item" || r.kind === "steps" || r.kind === "approval" || r.kind === "input").map((r) => r.key), [rows]);

  const toggle = useCallback(
    (id: string) => {
      if (id.startsWith("steps:")) {
        openSteps(sessionId, id.slice(6));
        return;
      }
      const it = t?.items[id];
      const def = it ? (it.kind === "reasoning" ? false : isCardKind(it.kind) ? it.status !== "completed" : false) : false;
      setExpanded((e) => ({ ...e, [id]: !(e[id] ?? def) }));
    },
    [t, sessionId],
  );

  const scrollToBottom = useCallback(() => {
    const el = rootRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    stickRef.current = true;
    setAtBottom(true);
  }, []);

  // The keyboard drives the transcript of the tab shown; the others stay mounted, hidden.
  const active = useTabActive();
  useEffect(() => {
    if (!active) return;
    const h: TranscriptHandle = {
      visibleIds: () => navigable,
      toggle,
      expand: (id) => setExpanded((e) => ({ ...e, [id]: true })),
      scrollBy: (frac) => {
        const el = rootRef.current;
        if (el) el.scrollBy({ top: el.clientHeight * frac, behavior: "smooth" });
      },
      scrollToBottom,
      copyCursor: async () => {
        const id = useStore.getState().cursorItemId;
        const group = id?.startsWith("steps:") ? rows.find((r) => r.key === id) : undefined;
        const its = group?.kind === "steps" ? group.group.items : id && t?.items[id] ? [t.items[id]] : [];
        if (its.length === 0) return;
        const text = its.map((it) => (it.kind === "command_exec" ? `$ ${it.data.command ?? ""}\n${it.data.output ?? ""}` : it.text || JSON.stringify(it.data, null, 2))).join("\n\n");
        await navigator.clipboard.writeText(text);
        toast("Copied");
      },
    };
    setTranscriptHandle(h);
    return () => clearTranscriptHandle(h);
  }, [active, navigable, toggle, scrollToBottom, t, toast, rows]);

  // sticky bottom
  const count = rows.length;
  const lastText = t ? t.items[t.order[t.order.length - 1] ?? ""]?.text.length : 0;
  useLayoutEffect(() => {
    if (stickRef.current && rootRef.current) rootRef.current.scrollTop = rootRef.current.scrollHeight;
  }, [count, lastText, t?.turnDiff]);

  const onScroll = () => {
    const el = rootRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    stickRef.current = near;
    setAtBottom(near);
  };

  // A jump to a step (search, inspector) lands on the row that holds it.
  const cursorKey = cursorItemId ? (stepOf.get(cursorItemId) ?? cursorItemId) : null;

  // scroll cursor into view
  useEffect(() => {
    if (!cursorKey || !active) return;
    // Move the cursor itself onto the row, so j/k continue from there.
    if (cursorKey !== useStore.getState().cursorItemId) setCursorItem(cursorKey);
    const sel = cursorKey.startsWith("approval:")
      ? `[data-approval-id="${cursorKey.slice(9)}"]`
      : cursorKey.startsWith("input:")
        ? `[data-input-id="${cursorKey.slice(6)}"]`
        : cursorKey.startsWith("steps:")
          ? `[data-steps-id="${cursorKey.slice(6)}"]`
          : `[data-item-id="${cursorKey}"]`;
    const el = rootRef.current?.querySelector<HTMLElement>(sel);
    if (el) {
      el.scrollIntoView({ block: "nearest" });
      if (cursorKey.startsWith("input:")) el.focus();
    }
  }, [cursorKey, setCursorItem, active]);

  const onCursor = useCallback((id: string) => setCursorItem(id), [setCursorItem]);

  return (
    <div className="transcript-wrap">
      {/* Only mark the region: focus events bubble up from every control inside, and moving focus here would pull it off the field just clicked. */}
      <div className="transcript" ref={rootRef} data-autofocus tabIndex={0} onFocus={() => useStore.getState().setFocus("main")} onScroll={onScroll}>
        {t?.loading && <div className="dim transcript-loading">Loading history…</div>}
        {!t?.loading && rows.length === 0 && session && (
          <div className="empty">
            <h2>{sessionProviderLabel(session, providers)}</h2>
            {session.feature_owner ? (
              <span>Feature owner: tell it what you want and why; it staffs a team of specialists, asks you what is yours to decide and delivers a report.</span>
            ) : session.folderless ? (
              <span>Orchestrator: tell it what you want done; it starts workers in the folders the work is in.</span>
            ) : (
              <span className="mono">{session.cwd}</span>
            )}
            {session.status === "error" && session.last_error && <code className="err-text">{session.last_error}</code>}
            <div className="hint">
              <span><kbd>i</kbd> type a message</span>
              {session.provider !== "acp" && !session.orchestrator && <span><kbd>⌘T</kbd> terminal mode</span>}
              <span><kbd>⌘K</kbd> commands</span>
            </div>
          </div>
        )}
        {rows.map((r) => {
          switch (r.kind) {
            case "turn":
              return <TurnDivider key={r.key} turn={r.turn} />;
            case "turn-usage":
              return <div key={r.key} className="turn-usage-row"><TurnUsageLine sessionId={sessionId} turn={r.turn} /></div>;
            case "item":
              return (
                <ItemRow
                  key={r.key}
                  item={r.item}
                  nested={r.nested}
                  cursor={cursorItemId === r.item.id}
                  expanded={expanded[r.item.id]}
                  onToggle={toggle}
                  onCursor={onCursor}
                  showReasoning={showReasoning}
                  stale={r.stale}
                  fromOrchestrator={lead && origins?.senders.get(r.item.id) === "orchestrator" ? lead : undefined}
                />
              );
            case "steps":
              return <StepsButton key={r.key} group={r.group} sessionId={sessionId} cursor={cursorKey === r.key} stale={r.stale} onCursor={onCursor} />;
            case "approval": {
              const a = t!.approvals[r.id];
              return a ? <ApprovalCard key={r.key} approval={a} sessionId={sessionId} cursor={cursorItemId === r.key} /> : null;
            }
            case "input": {
              const q = t!.inputs[r.id];
              return q ? <UserInputCard key={r.key} request={q} sessionId={sessionId} cursor={cursorItemId === r.key} /> : null;
            }
            case "notice":
              return (
                <div key={r.key} className={clsx("notice", r.level)}>
                  <span className={clsx("dot", r.level === "error" ? "err" : r.level === "warn" ? "warn" : "info")} /> {r.message}
                </div>
              );
            case "result":
              return session ? <ResultCard key={r.key} session={session} place="transcript" /> : null;
            case "blocker":
              return session ? <BlockerBanner key={r.key} session={session} /> : null;
            case "iteration":
              return (
                <div key={r.key} className="turn-divider iteration">
                  <span>Iteration {r.n}</span>
                  {r.after && <span className="dim">{r.after} after the last result</span>}
                </div>
              );
            case "notices-clear":
              return (
                <div key={r.key} className="notice-actions">
                  <button type="button" className="btn small" data-command="session.clear-notices" onClick={() => void clearNotices()}>Clear warnings</button>
                </div>
              );
          }
        })}
      </div>
      {!atBottom && (
        <button className="btn small scroll-pill" data-command="transcript.scroll-bottom" onClick={scrollToBottom}>
          ↓ new output
        </button>
      )}
    </div>
  );
}
