// Aura mod API (apiVersion 1), as one file for mods without a build step.
// Generated from Aura's packages/mod-sdk by gen-dts.mjs; do not edit.
//
// Use it from plain JavaScript with JSDoc:
//   /** @param {Aura.DaemonApi} aura */ export default function activate(aura) { ... }
//   /** @param {Aura.UiApi} ctx */      export default function activate(ctx) { ... }
// A jsconfig.json that includes this file gives editors completion and checks.

declare namespace Aura {
  /** React's component type, simplified: a function from props to an element. */
  export type ComponentType<P = {}> = (props: P) => any;

  // ---- Core types (sessions, events) ----
  export type Acceptance = { by: AcceptedBy, at: string, 
  /**
   * HEAD of the session's folder when accepted, if it is a git repository.
   */
  head: string | null, 
  /**
   * The turn whose result was accepted; `work.unaccept` puts it back.
   */
  turn_id: string | null, 
  /**
   * The `Gap` kinds the user accepted with (`work.accept {acknowledged_gaps}`).
   */
  acknowledged_gaps?: Array<string>, 
  /**
   * The criteria the user ticked, by index.
   */
  checked_criteria?: Array<number>, 
  /**
   * What `work.unaccept` puts back: the review pending before the
   * acceptance, and the review baseline it replaced.
   */
  previous_review?: ReviewPending | null, previous_review_base?: string | null, };

  export type AcceptedBy = "user" | "merge" | "auto";

  /**
   * An agent's external action, held for the user.
   */
  export type AirlockAction = { id: string, 
  /**
   * The session whose agent tried it.
   */
  session_id: string, 
  /**
   * The top of that session's tree.
   */
  leader_id: string, 
  /**
   * The main repository root, when `cwd` is in a git repository.
   */
  repo_root: string | null, cwd: string, kind: AirlockKind, source: AirlockSource, 
  /**
   * The exact command Aura runs on confirm (for `mcp_write`: empty).
   */
  argv: Array<string>, 
  /**
   * One line: "Push feat/x → origin".
   */
  summary: string, payload: AirlockPayload, warnings: Array<AirlockWarning>, 
  /**
   * sha256 of the canonical payload and the local shas it depends on.
   * `airlock.confirm` must name it: a change since staging makes it stale.
   */
  fingerprint: string, status: AirlockStatus, staged_at: string, decided_at: string | null, decline_note: string | null, receipt: AirlockReceipt | null, };

  /**
   * What a gated action does.
   */
  export type AirlockKind = "push" | "pr_create" | "pr_edit" | "pr_merge" | "comment" | "issue_write" | "api_write" | "mcp_write";

  /**
   * The exact thing Aura runs when the user confirms, resolved at staging.
   */
  export type AirlockPayload = { "kind": "push", 
  /**
   * The remote's name as given (`origin`), or the URL.
   */
  remote: string, remote_url: string, refs: Array<PushRef>, } | { "kind": "pr_create", 
  /**
   * `owner/name`; empty when gh resolves it from the folder.
   */
  repo: string, base: string, head: string, title: string, body: string, draft: boolean, reviewers: Array<string>, labels: Array<string>, } | { "kind": "pr_edit", repo: string, number: number, changes: Record<string, unknown>, } | { "kind": "pr_merge", repo: string, number: number, 
  /**
   * `merge`, `squash` or `rebase`; empty: gh's default.
   */
  method: string, delete_branch: boolean, 
  /**
   * The pull request as pr-status last saw it.
   */
  pr: PrFact | null, } | { "kind": "comment", repo: string, 
  /**
   * `pr` or `issue`.
   */
  target: string, number: number, body: string, path: string | null, line: number | null, 
  /**
   * For `gh pr review`: `approve`, `request_changes` or `comment`.
   */
  review_event: string | null, } | { "kind": "api_write", method: string, endpoint: string, fields: Record<string, unknown>, } | { "kind": "mcp_write", server: string, tool: string, arguments: unknown, } | { "kind": "issue_write", argv_summary: string, fields: Record<string, unknown>, };

  /**
   * What happened when Aura ran a confirmed action.
   */
  export type AirlockReceipt = { exit_code: number | null, 
  /**
   * At most 4 KB each, the end of the output.
   */
  stdout_tail: string, stderr_tail: string, 
  /**
   * The pull request, comment or merge URL, when the output has one.
   */
  url: string | null, 
  /**
   * For a push: the remote ref's sha afterwards.
   */
  remote_sha: string | null, confirmed_at: string, finished_at: string, duration_ms: number, };

  /**
   * Which layer caught the action.
   */
  export type AirlockSource = "remote_helper" | "shim" | "claude_hook" | "codex_approval" | "acp_permission" | "output_marker";

  export type AirlockStatus = "staged" | "running" | "done" | "failed" | "declined" | "stale" | "expired";

  /**
   * Something the user should notice before confirming.
   */
  export type AirlockWarning = "force_push" | "default_branch" | "failing_checks" | "sensitive_path" | "old_sha_unknown" | "collision";

  export type Approval = { id: string, session_id: string, turn_id: string | null, item_id: string | null, kind: ApprovalKind, title: string, description: string | null, 
  /**
   * Kind specific payload: `{ command, cwd }`, `{ changes: [...] }`, `{ tool_name, input }`.
   */
  payload: Record<string, unknown>, options: Array<ApprovalOption>, created_at: string, };

  export type ApprovalDecision = { option: ApprovalOption, 
  /**
   * For `EditInput`: the modified tool input / command.
   */
  updated_input: Record<string, unknown> | null, 
  /**
   * Optional message to the agent (e.g. why declined).
   */
  message: string | null, };

  export type ApprovalKind = "command" | "file_change" | "permission" | "tool" | "generic";

  export type ApprovalOption = "accept" | "accept_for_session" | "decline" | "cancel" | "edit_input";

  export type AttendeeStatus = "invited" | "asked" | "answered" | "missing" | "late";

  /**
   * Why a session wants the user to look at it. Set when the agent stops and
   * kept until the user opens the session (see [`Session::attention`]).
   */
  export type Attention = "done" | "failed" | "waiting";

  /**
   * An autonomy level with the checkpoints it stops at. The checkpoints only
   * apply at [`AutonomyLevel::Checkpoints`].
   */
  export type Autonomy = { level: AutonomyLevel, checkpoints: Array<Checkpoint>, };

  export type AutonomyLevel = "autonomous" | "blocking_decisions" | "checkpoints";

  export type Blocker = { "kind": "failed", message: string, } | { "kind": "crashed", message: string, } | { "kind": "usage_limit", provider: string, resets_at: string | null, } | { "kind": "agent_stopped", stop_reason: string, } | { "kind": "stopped_on_restart" } | { "kind": "envelope", envelope_id: string, measure: EnvelopeMeasure, used: number, cap: number, };

  export type BranchStatus = { 
  /**
   * Checked-out branch; None on a detached HEAD.
   */
  branch: string | null, 
  /**
   * Commit HEAD points at; None before the first commit.
   */
  head: string | null, 
  /**
   * Tracked branch as git shows it, e.g. `origin/feature`.
   */
  upstream: string | null, 
  /**
   * Name of the tracked branch on its remote, e.g. `feature`.
   */
  upstream_branch: string | null, 
  /**
   * `owner/repo` of the GitHub remote the tracked branch lives on.
   */
  upstream_repo: string | null, 
  /**
   * Commits not yet pushed to the tracked branch.
   */
  ahead: number, 
  /**
   * Commits on the tracked branch not yet pulled.
   */
  behind: number, 
  /**
   * Files with uncommitted changes, untracked ones included.
   */
  changed: number, };

  /**
   * A point in a feature's life where the user can ask to review the work.
   */
  export type Checkpoint = "after_design" | "before_implementation" | "before_delivery";

  /**
   * A checkpoint the owner reached.
   */
  export type CheckpointRecord = { checkpoint: Checkpoint, summary: string, at: string, 
  /**
   * The review question, when the user's autonomy setting stops here.
   */
  question_id: string | null, 
  /**
   * The user's verdict on the review: approved, or changes asked for.
   * None while the review is open, and when no review was needed.
   */
  approved: boolean | null, };

  export type ChecksState = "none" | "pending" | "passing" | "failing";

  /**
   * Two sessions whose worktrees change the same files.
   */
  export type Collision = { 
  /**
   * The main repository root both worktrees belong to.
   */
  repo_root: string, a: string, b: string, files: Array<CollisionFile>, worst: CollisionSeverity, 
  /**
   * A git call timed out; the files are from the last good computation.
   */
  stale: boolean, computed_at: string, };

  export type CollisionFile = { path: string, severity: CollisionSeverity, a_lines: Array<LineRange>, b_lines: Array<LineRange>, };

  /**
   * How badly two worktrees overlap in a file, worst last.
   */
  export type CollisionSeverity = "same_file" | "overlapping_hunks" | "conflict";

  /**
   * One commit in a push.
   */
  export type CommitLine = { sha: string, subject: string, };

  export type CreateSessionOpts = { provider: ProviderKind, 
  /**
   * ACP agent id, required when `provider` is `Acp`.
   */
  agent: string | null, 
  /**
   * Where the session works. Empty for an orchestrator gives it no folder
   * (see [`Session::folderless`]); for other sessions it means the daemon's
   * own directory.
   */
  cwd: string, title: string | null, group: string | null, 
  /**
   * The workspace to create the session in. None (or empty) puts it in the
   * workspace the user was last active in. A worker always goes into its
   * orchestrator's workspace, whatever this says.
   */
  workspace: string | null, 
  /**
   * Structured (default for AI providers) or Terminal.
   */
  mode: SessionMode | null, 
  /**
   * argv for terminal sessions. Defaults to the user's shell.
   */
  command: Array<string> | null, model: string | null, effort: string | null, permission_mode: string | null, sandbox_mode: string | null, worktree: WorktreeOpts | null, 
  /**
   * Sent as the first message once the session is up.
   */
  initial_prompt: string | null, 
  /**
   * Resume this native session instead of starting a new one.
   */
  resume_native_id: string | null, 
  /**
   * When resuming, fork into a new native session.
   */
  fork: boolean, 
  /**
   * This session's own system prompt (see [`Session::system_prompt`]).
   */
  system_prompt: string | null, 
  /**
   * See [`Session::orchestrator`].
   */
  orchestrator: boolean, 
  /**
   * See [`Session::orchestrator_id`].
   */
  orchestrator_id: string | null, 
  /**
   * See [`Session::feature_owner`]. Makes the session an orchestrator too.
   */
  feature_owner: boolean, 
  /**
   * For a feature owner: what the feature is for.
   */
  feature_goal: string | null, 
  /**
   * For a feature owner: the feature's own autonomy. None follows the
   * setting for every feature owner.
   */
  autonomy: Autonomy | null, 
  /**
   * The session this one fixes or follows up (see [`Session::follows`]).
   */
  follows: string | null, 
  /**
   * With `follows` and no `cwd` / `worktree` of its own: where the new
   * session works. None: in the followed session's folder.
   */
  follow_mode: FollowMode | null, };

  /**
   * A session's critic (`work.set_critic`).
   */
  export type CriticConfig = { enabled: boolean, provider: ProviderKind | null, 
  /**
   * None: the setting `proof.critic_model`.
   */
  model: string | null, };

  export type DecidedBy = "owner" | "user";

  export type Decision = { id: string, decision: string, rationale: string, decided_by: DecidedBy, 
  /**
   * The question it answered, for the user's decisions.
   */
  question_id: string | null, 
  /**
   * The meeting it came out of.
   */
  meeting_id: string | null, at: string, };

  export type DecisionOption = { label: string, description: string | null, };

  /**
   * What the user gets when the feature is done.
   */
  export type DeliveryReport = { 
  /**
   * What was done.
   */
  what: string, 
  /**
   * Why it was done this way: the decisions that shaped it.
   */
  why: string, 
  /**
   * Steps for the user to try it.
   */
  how_to_test: string, 
  /**
   * Where to test: branch, worktree, URL, screen.
   */
  where_to_test: string, 
  /**
   * Anything else: known limits, follow-ups the user may want.
   */
  notes: string, 
  /**
   * What the feature cost, as Markdown Aura wrote when delivering: the
   * total, then a line per session. Kept apart from `notes`, so what the
   * owner wrote is never touched. Empty when it could not be worked out.
   */
  cost: string, delivered_at: string, };

  export type DiffTotals = { files: number, added: number, deleted: number, };

  export type Envelope = { id: string, scope: EnvelopeScope, cap_usd: number | null, cap_minutes: number | null, 
  /**
   * None when a price in scope is unknown.
   */
  used_usd: number | null, 
  /**
   * Active minutes: finished turns plus the running ones.
   */
  used_minutes: number, cost_known: boolean, state: EnvelopeState, wrap_up_sent_at: string | null, reached_at: string | null, updated_at: string, };

  export type EnvelopeMeasure = "usd" | "minutes";

  /**
   * What an envelope caps.
   */
  export type EnvelopeScope = { "kind": "session", session_id: string, } | { "kind": "feature", owner_id: string, };

  export type EnvelopeState = "ok" | "wrap_up" | "reached" | "paused";

  /**
   * Normalized event stream. Every event carries `session_id` so clients can
   * route without inspecting the payload.
   */
  export type Event = { "type": "session_created", session: Session, } | { "type": "session_updated", session: Session, } | { "type": "session_removed", session_id: string, } | { "type": "turn_started", session_id: string, turn: Turn, } | { "type": "turn_completed", session_id: string, turn: Turn, } | { "type": "item_started", session_id: string, item: Item, } | { "type": "item_delta", session_id: string, item_id: string, delta: ItemDelta, } | { "type": "item_completed", session_id: string, item: Item, } | { "type": "approval_requested", session_id: string, approval: Approval, } | { "type": "approval_resolved", session_id: string, approval_id: string, decision: ApprovalDecision, } | { "type": "user_input_requested", session_id: string, request: UserInputRequest, } | { "type": "user_input_resolved", session_id: string, request_id: string, response: UserInputResponse, } | { "type": "notice", session_id: string, level: NoticeLevel, message: string, } | { "type": "usage_limit_reached", session_id: string, provider: ProviderKind, account_key: string, resets_at: string | null, raw_message: string, } | { "type": "resume_plans_changed", } | { "type": "provider_info", session_id: string, info: Record<string, unknown>, } | { "type": "native_id", session_id: string, native_id: string, } | { "type": "usage", session_id: string, usage: Usage, } | { "type": "process_exited", session_id: string, exit_code: number | null, message: string | null, } | { "type": "setting_changed", session_id: string, setting: Setting, } | { "type": "notices_cleared", session_id: string, } | { "type": "feature_updated", session_id: string, feature: Feature, } | { "type": "specialist_suggestions_updated", suggestions: Array<SpecialistSuggestion>, } | { "type": "workspaces_changed", workspaces: Array<Workspace>, } | { "type": "usage_report", report: UsageReport, } | { "type": "templates_changed", templates: Array<SessionTemplate>, } | { "type": "work_changed", session_id: string, 
  /**
   * The top of the session's tree: itself for a leader.
   */
  leader_id: string, from: WorkState, to: WorkState, reason: WorkReason, at: string, 
  /**
   * The desktop shows an OS notification for it (subject to the
   * user's `notify.*` settings).
   */
  notify: boolean, 
  /**
   * What clicking the notification opens; set when `notify` is.
   */
  target?: WorkTarget, } | { "type": "airlock_changed", action: AirlockAction, } | { "type": "envelope_changed", envelope: Envelope, } | { "type": "collisions_changed", repo_root: string, collisions: Array<Collision>, } | { "type": "result_updated", session_id: string, turn_id: string, };

  export type Feature = { 
  /**
   * The feature owner's session id, which is also the record's id.
   */
  owner_id: string, goal: string, status: FeatureStatus, 
  /**
   * This feature's own autonomy; none follows the setting for all feature owners.
   */
  autonomy: Autonomy | null, 
  /**
   * This feature's own meeting mode; none follows the setting for all feature owners.
   */
  meeting_mode: MeetingMode | null, team: Array<TeamMember>, decisions: Array<Decision>, questions: Array<UserQuestion>, checkpoints: Array<CheckpointRecord>, suggestions: Array<SpecialistSuggestion>, meetings: Array<Meeting>, one_on_ones: Array<OneOnOne>, report: DeliveryReport | null, created_at: string, updated_at: string, 
  /**
   * The last number handed out per id prefix (`q` questions, `d`
   * decisions, `s` suggestions), so an id is never handed out twice, also
   * when a fork leaves out the questions still open.
   */
  counters: Record<string, number>, };

  export type FeatureStatus = "planning" | "in_progress" | "waiting_on_user" | "delivered";

  /**
   * How a session that follows another (`session.create {follows}`) gets its folder.
   */
  export type FollowMode = "same_worktree" | "new_branch";

  /**
   * A unit of work inside a turn. `text` accumulates streamed text (message,
   * reasoning). Kind specific structured data lives in `data`:
   *
   * - `command_exec`: `{ command, cwd?, output, exit_code?, duration_ms? }`
   * - `file_change`: `{ changes: [{ path, kind, diff? }] }`
   * - `tool_call`: `{ tool_name, input, result?, is_error? }`
   * - `plan`: `{ steps: [{ step, status }] }` or `{ text }`
   * - `subagent`: `{ description, agent_type? }`
   * - `web_search`: `{ query, results? }`
   * - `mcp_call`: `{ server, tool, input, result?, is_error? }`
   * - `error` / `system`: `{ message, level? }`
   */
  export type Item = { id: string, session_id: string, turn_id: string | null, kind: ItemKind, status: ItemStatus, title: string | null, text: string, data: Record<string, unknown>, 
  /**
   * For items produced by a subagent: the id of the parent `subagent` item.
   */
  parent_id: string | null, started_at: string, ended_at: string | null, };

  export type ItemDelta = { "kind": "text", text: string, } | { "kind": "output", text: string, } | { "kind": "data", data: Record<string, unknown>, };

  export type ItemKind = "user_message" | "agent_message" | "reasoning" | "tool_call" | "command_exec" | "file_change" | "plan" | "subagent" | "web_search" | "mcp_call" | "error" | "system";

  export type ItemStatus = "in_progress" | "completed" | "failed";

  export type Later = { 
  /**
   * None: until the user brings it back.
   */
  until: string | null, set_at: string, };

  /**
   * Lines of the base version a side changes, 1-based and inclusive.
   */
  export type LineRange = { start: number, end: number, };

  /**
   * A meeting the owner held with `hold_meeting`. Written: every attendee is
   * sent the agenda and answers in writing, and the owner gets all answers in
   * one message from Aura. Live: a thread in rounds the owner chairs, in
   * which the attendees speak in turn (see [`crate::meetings`]).
   */
  export type Meeting = { id: string, topic: string, 
  /**
   * The question the attendees answer.
   */
  agenda: string, context: string, attendees: Array<MeetingAttendee>, status: MeetingStatus, 
  /**
   * The decisions the owner recorded from it: its outcome.
   */
  decision_ids: Array<string>, started_at: string, 
  /**
   * Answers not in by then are missing.
   */
  deadline: string, ended_at: string | null, 
  /**
   * The owner was sent the answers: for a live meeting, those of its
   * latest round.
   */
  delivered: boolean, mode: MeetingMode, 
  /**
   * For a live meeting: the round under way or last held, from 1.
   */
  round: number, 
  /**
   * For a live meeting: the most rounds it may have.
   */
  max_rounds: number, 
  /**
   * For a live meeting: about how many words each turn keeps to.
   */
  turn_words: number, 
  /**
   * For a live meeting: the thread, in order.
   */
  turns: Array<MeetingTurn>, 
  /**
   * What the chair closed the meeting with.
   */
  outcome: string | null, 
  /**
   * For a live meeting: the minutes each round waits for its turns.
   */
  timeout_minutes: number, 
  /**
   * For a live meeting: attendees gone for good (deleted, archived or
   * stopped by the user), who get no more turns.
   */
  left: Array<string>, };

  export type MeetingAttendee = { worker_id: string, 
  /**
   * The team member's name.
   */
  name: string, role: string, 
  /**
   * Hired just for this meeting.
   */
  guest: boolean, status: AttendeeStatus, 
  /**
   * What the attendee wrote: its final reply of the turn that answered.
   */
  answer: string | null, 
  /**
   * Why there is no answer.
   */
  missing: string | null, answered_at: string | null, };

  export type MeetingMode = "written" | "live";

  export type MeetingStatus = "collecting" | "complete" | "incomplete" | "waiting_on_chair";

  /**
   * One entry in a live meeting's thread: an attendee's turn, or the steer
   * with which the chair opens a round after the first.
   */
  export type MeetingTurn = { 
  /**
   * The round, from 1.
   */
  round: number, 
  /**
   * The attendee, or the owner for the chair's steer.
   */
  worker_id: string, name: string, role: string, 
  /**
   * The chair's steer, not an attendee's turn.
   */
  chair: boolean, 
  /**
   * Invited until it is this attendee's turn and it is free; asked once sent.
   */
  status: AttendeeStatus, text: string | null, 
  /**
   * Why there is no turn.
   */
  missing: string | null, at: string | null, };

  export type ModelInfo = { id: string, display_name: string, description: string | null, efforts: Array<string>, default_effort: string | null, is_default: boolean, };

  export type NoticeLevel = "info" | "warn" | "error";

  /**
   * A question one team member put to another, or to the owner, with
   * `ask_teammate` or `ask_owner`.
   */
  export type OneOnOne = { id: string, 
  /**
   * The worker that asked.
   */
  from_id: string, from_name: string, 
  /**
   * The teammate asked, or the owner's id when the owner was asked.
   */
  to_id: string, to_name: string, 
  /**
   * The owner was asked, not a teammate.
   */
  to_owner: boolean, question: string, answer: string | null, 
  /**
   * Why no answer will come.
   */
  error: string | null, status: OneOnOneStatus, asked_at: string, answered_at: string | null, 
  /**
   * The one asked was sent the question.
   */
  sent: boolean, 
  /**
   * The asker was sent the answer, or told none will come.
   */
  delivered: boolean, };

  export type OneOnOneStatus = "open" | "answered" | "failed";

  /**
   * A pull request's state as a mod (pr-status) last saw it.
   */
  export type PrFact = { url: string, 
  /**
   * `owner/name`.
   */
  repo: string, number: number, title: string, state: PrState, checks: ChecksState, checks_passed: number, checks_total: number, review: ReviewState, 
  /**
   * None while GitHub has not worked it out.
   */
  mergeable: boolean | null, merge_queued: boolean, head_sha: string | null, 
  /**
   * The pull request's head branch: with the repository, whether it is
   * a session's own.
   */
  head_ref?: string | null, 
  /**
   * The branch it merges into.
   */
  base_ref?: string | null, merge_commit: string | null, 
  /**
   * The id of the mod that reported it, e.g. `pr-status`. Set by the host.
   */
  source: string, checked_at: string, };

  export type PrState = "draft" | "open" | "merged" | "closed";

  export type ProviderKind = "claude" | "codex" | "acp" | "terminal";

  /**
   * One ref a push updates.
   */
  export type PushRef = { 
  /**
   * The local ref (`refs/heads/x`), or empty for a delete.
   */
  local_ref: string, remote_ref: string, 
  /**
   * The remote's sha now; None when `git ls-remote` could not tell (then
   * the card warns `old_sha_unknown`), or when the ref is new.
   */
  old_sha: string | null, 
  /**
   * The sha the remote ref becomes; all zeros for a delete.
   */
  new_sha: string, force: boolean, 
  /**
   * `old..new`, newest first, at most 50.
   */
  commits: Array<CommitLine>, 
  /**
   * What the push changes; None when it is not known (the remote's
   * state could not be read, so there is no base to diff against, or
   * the diff could not be read), never a guess.
   */
  diff: DiffTotals | null, };

  export type Question = { id: string, header: string | null, question: string, options: Array<QuestionOption>, multi_select: boolean, allow_free_text: boolean, 
  /**
   * The answer is a secret (a password, a token): typed hidden, and kept
   * out of the stored event log.
   */
  secret: boolean, };

  export type QuestionAnswer = { 
  /**
   * The option the user picked, if any.
   */
  option: string | null, 
  /**
   * What the user wrote, besides or instead of an option.
   */
  text: string, at: string, 
  /**
   * The owner was sent the answer.
   */
  delivered: boolean, };

  export type QuestionKind = "decision" | "irreversible" | "checkpoint";

  export type QuestionOption = { label: string, description: string | null, };

  /**
   * A turn's result, small enough to keep on every session for its row.
   */
  export type ResultSummary = { turn_id: string, iteration: number, ended_at: string, 
  /**
   * The first line of the final agent message, at most 140 characters.
   */
  outcome_line: string, files: number, added: number, deleted: number, files_truncated: boolean, 
  /**
   * Test commands that ran (each counted once, by its last run); 0: none.
   */
  tests_run: number, 
  /**
   * Of those, the ones whose last run failed.
   */
  tests_failed: number, 
  /**
   * Of those, the ones whose outcome is unknown (no exit code, or a test
   * inside a compound line its runner did not report on): not passing.
   */
  tests_unknown?: number, pr: PrFact | null, 
  /**
   * The kinds of the result's Proof gaps (`no_tests_ran`, …), for the row.
   */
  gaps?: Array<string>, };

  export type ReviewPending = { 
  /**
   * The turn whose result waits; for a feature owner, the turn it delivered in.
   */
  turn_id: string, since: string, };

  export type ReviewState = "none" | "required" | "approved" | "changes_requested";

  export type Session = { id: string, provider: ProviderKind, 
  /**
   * For `ProviderKind::Acp`: the id of the ACP agent (see [`AgentInfo`]).
   */
  agent: string | null, 
  /**
   * The provider's own identifier (Claude session id, Codex thread id). None until known.
   */
  native_id: string | null, cwd: string, worktree: WorktreeInfo | null, title: string, group: string | null, 
  /**
   * The id of the [`Workspace`] the session is in; every session is in
   * exactly one. Sessions stored before workspaces read as empty and are
   * put in the default workspace when the daemon loads them.
   */
  workspace: string, status: SessionStatus, mode: SessionMode, model: string | null, effort: string | null, permission_mode: string | null, sandbox_mode: string | null, 
  /**
   * Command for terminal sessions (argv). For structured sessions this is the
   * command used when switching to terminal mode.
   */
  command: Array<string> | null, created_at: string, last_activity: string, archived: boolean, pinned: boolean, usage: Usage, 
  /**
   * Last error message when status == Error.
   */
  last_error: string | null, 
  /**
   * Number of approvals / inputs currently waiting for the user.
   */
  pending_count: number, 
  /**
   * Exit code for exited terminal sessions.
   */
  exit_code: number | null, 
  /**
   * The user's system prompt for this session, added after the global and
   * per-agent prompts. Takes effect the next time the agent starts.
   */
  system_prompt: string | null, 
  /**
   * This session orchestrates other sessions: it gets Aura's orchestration
   * tools and receives a report whenever one of its workers stops.
   */
  orchestrator: boolean, 
  /**
   * The orchestrator that started this session, if any.
   */
  orchestrator_id: string | null, 
  /**
   * An orchestrator that owns one feature end to end (see
   * [`crate::features`]): it gets the feature owner's prompt and tools on
   * top of an orchestrator's. Always an orchestrator too.
   */
  feature_owner: boolean, 
  /**
   * For a worker a feature owner hired as a specialist: the specialist's
   * id, whose instructions the worker's system prompt gets.
   */
  specialist_id: string | null, 
  /**
   * The specialist's name as it was when hired, for labels.
   */
  specialist_name: string | null, 
  /**
   * An orchestrator that belongs to no folder of the user's. It runs in a
   * directory Aura made for it (`cwd`) and names a folder for each worker.
   */
  folderless: boolean, 
  /**
   * What happened since the user last opened the session, if anything.
   * Cleared by [`crate::Manager::mark_seen`]. A `Waiting` one also ends
   * once nothing waits any more, e.g. after an answer from the inbox.
   */
  attention: Attention | null, 
  /**
   * The scheduled task that started this session, if one did. Set by the
   * scheduler (see [`crate::schedules`]); kept after the task is deleted.
   */
  scheduled_task_id: string | null, 
  /**
   * That task's name when it started the session, for labels.
   */
  scheduled_task_name: string | null, 
  /**
   * The scheduled task whose run this session is part of: set on the run
   * itself (with `scheduled_task_id`) and on every worker under it, at any
   * depth, when they start. Kept when the run's orchestrator is deleted,
   * so a surviving worker is still known as part of a scheduled run.
   * Unlike `scheduled_task_id`, it does not make the session one of the
   * task's runs (its history, its overlap check).
   */
  scheduled_run?: string, 
  /**
   * Whose move it is; drives the sidebar section. Derived by the daemon
   * from the facts below; viewing a session never changes it.
   */
  work_state?: WorkState, 
  /**
   * Why the session is in `work_state`, for the row's reason text.
   */
  work_reason?: WorkReason, 
  /**
   * When the session entered `work_state` (or, within `needs_you`, its
   * current reason kind).
   */
  work_since?: string | null, 
  /**
   * A finished result the user has not accepted.
   */
  review?: ReviewPending | null, 
  /**
   * The user (or a merge, or Aura for a scheduled run that changed
   * nothing) accepted the work.
   */
  acceptance?: Acceptance | null, 
  /**
   * HEAD at the last Accept: the "since your last review" baseline.
   */
  review_base?: string | null, 
  /**
   * What stopped the agent and needs the user.
   */
  blocker?: Blocker | null, 
  /**
   * Parked by the user, optionally until a time.
   */
  later?: Later | null, 
  /**
   * Pull requests mods reported for this session (see `work.report_pr`),
   * at most one per URL.
   */
  prs?: Array<PrFact>, 
  /**
   * When the session last entered `done`; None while it is not done.
   */
  done_at?: string | null, 
  /**
   * The session this one fixes or follows up (`session.create {follows}`).
   */
  follows?: string | null, 
  /**
   * Iteration of the task: 0 until the first user turn after a review or
   * an Accept, then one more for each such turn.
   */
  iteration?: number, 
  /**
   * When the user last opened the session (`session.mark_seen`).
   */
  seen_at?: string | null, 
  /**
   * The latest qualifying turn's result, small enough for the row.
   */
  result?: ResultSummary | null, 
  /**
   * The optional critic that reviews this session's results (Proof v1);
   * None: off, unless `proof.critic_default` says otherwise.
   */
  critic?: CriticConfig | null, };

  export type SessionMode = "structured" | "terminal";

  export type SessionStatus = "idle" | "running" | "waiting_approval" | "waiting_input" | "error" | "exited";

  export type SessionTemplate = { id: string, created_at: string, updated_at: string, name: string, kind: TemplateKind, provider: ProviderKind, 
  /**
   * The ACP agent, for `acp`.
   */
  agent: string | null, 
  /**
   * The folder. None: the dialog's (the selected session's, the default
   * one); for an orchestrator or feature owner, no folder of its own.
   */
  cwd: string | null, 
  /**
   * Start in a new git worktree, on a branch named after `branch_pattern`.
   */
  worktree: boolean, 
  /**
   * The branch name, with `{slug}` (the title, or the template's name, in
   * lower case with hyphens), `{date}` (YYYYMMDD) and `{time}` (HHMM)
   * filled in by the client. Default `aura/{slug}-{date}`.
   */
  branch_pattern: string | null, 
  /**
   * The workspace id. None: the one the user is in.
   */
  workspace: string | null, group: string | null, mode: SessionMode | null, 
  /**
   * Command (argv) of a terminal session.
   */
  command: Array<string> | null, model: string | null, effort: string | null, permission_mode: string | null, sandbox_mode: string | null, 
  /**
   * A feature owner's own autonomy. None follows the setting for all.
   */
  autonomy: Autonomy | null, system_prompt: string | null, 
  /**
   * The first message (a feature owner's goal), which the user can still
   * change before starting.
   */
  prompt: string | null, };

  export type Setting = { "kind": "model", "value": string } | { "kind": "effort", "value": string } | { "kind": "permission_mode", "value": string } | { "kind": "sandbox_mode", "value": string };

  /**
   * A specialist as the user (or an accepted suggestion) saves it. An empty
   * `id` is made from the name.
   */
  export type SpecialistInput = { id: string, name: string, role: string, description: string, instructions: string, agent: string | null, model: string | null, effort: string | null, scope: SpecialistScope, project: string | null, };

  export type SpecialistScope = "global" | "project";

  /**
   * A specialist the owner proposed with `propose_specialist`.
   */
  export type SpecialistSuggestion = { id: string, specialist: SpecialistInput, 
  /**
   * Why the team needs it.
   */
  reason: string, status: SuggestionStatus, 
  /**
   * The id of the specialist created when the user accepted it.
   */
  accepted_id: string | null, created_at: string, resolved_at: string | null, 
  /**
   * The owner was told what became of it.
   */
  delivered: boolean, 
  /**
   * For a suggestion Aura found in repeated ad-hoc work rather than one
   * the owner proposed: the briefs it found the role in.
   */
  evidence: Array<SuggestionEvidence>, 
  /**
   * For a suggestion Aura found: the feature owner whose chat shows it,
   * when it was found for one.
   */
  owner_id: string | null, };

  /**
   * One of the briefs a suggestion was found in.
   */
  export type SuggestionEvidence = { owner_id: string, worker_id: string, 
  /**
   * The feature's goal, shortened.
   */
  feature: string, title: string, summary: string, project: string, };

  export type SuggestionStatus = "pending" | "accepted" | "dismissed";

  /**
   * A worker on the feature's team.
   */
  export type TeamMember = { worker_id: string, 
  /**
   * The specialist it was hired as; none for an ad-hoc worker.
   */
  specialist_id: string | null, 
  /**
   * The specialist's name, or the worker's title for an ad-hoc worker.
   */
  name: string, role: string, 
  /**
   * The specialist's instructions as they were when it was hired, used
   * when the specialist is deleted later.
   */
  instructions: string, hired_at: string, 
  /**
   * Hired as a guest of this meeting, for its input only.
   */
  meeting: string | null, };

  export type TemplateKind = "agent" | "orchestrator" | "feature_owner";

  export type Turn = { id: string, session_id: string, status: TurnStatus, started_at: string, ended_at: string | null, usage: Usage | null, error: string | null, 
  /**
   * Why the agent stopped, when the provider says and it is not a plain
   * end of turn: `max_tokens`, `refusal` or `max_turn_requests` (ACP).
   */
  stop_reason?: string, 
  /**
   * The session's iteration this turn belongs to (`Session::iteration`
   * when it started). Set by the daemon; None in turns from before.
   */
  iteration?: number, };

  export type TurnStatus = "running" | "completed" | "interrupted" | "failed";

  export type Usage = { input_tokens: number, output_tokens: number, 
  /**
   * Cached input: cache reads plus, where the agent reports them
   * (Claude), cache writes.
   */
  cached_input_tokens: number, 
  /**
   * The part of `cached_input_tokens` that was written to the cache. Zero
   * when the agent does not report it, and in usage stored before Aura
   * kept it.
   */
  cache_write_tokens: number, total_cost_usd: number | null, context_window: number | null, context_used: number | null, 
  /**
   * The token counts are the conversation's running totals as the agent
   * reports them, so a later report can be measured against them. Usage
   * stored before Aura kept totals, and a turn's own usage, lack it.
   */
  running_totals: boolean, };

  /**
   * A usage summary for a period, made from the records alone (no model
   * writes it): totals, the biggest sessions and features, what changed
   * against the period before.
   */
  export type UsageReport = { id: string, title: string, from: string, to: string, generatedAt: string, totals: UsageTotals, 
  /**
   * The period of the same length right before.
   */
  previous: UsageTotals, 
  /**
   * The summary as Markdown, ready to copy.
   */
  markdown: string, };

  export type UsageTotals = { turns: number, inputTokens: number, outputTokens: number, 
  /**
   * Cache reads and writes.
   */
  cachedInputTokens: number, 
  /**
   * The part of `cached_input_tokens` written to the cache.
   */
  cacheWriteTokens: number, 
  /**
   * Reported plus estimated cost of the turns that have one.
   */
  costUsd: number, 
  /**
   * The part of `cost_usd` that is an estimate from Aura's price table.
   */
  estimatedCostUsd: number, 
  /**
   * Turns with neither a reported cost nor a known price: their tokens
   * count, their cost does not.
   */
  unpricedTurns: number, };

  export type UserInputRequest = { id: string, session_id: string, turn_id: string | null, item_id: string | null, questions: Array<Question>, created_at: string, };

  export type UserInputResponse = { request_id: string, 
  /**
   * question id -> selected labels / free text
   */
  answers: { [key in string]?: Array<string> }, 
  /**
   * The user dismissed the question without answering; `answers` is empty.
   * Claude is told so in a denied tool result. Codex has no way to say it:
   * it gets no answers, which its own instructions read as "carry on with
   * best judgment, do not ask again".
   */
  declined: boolean, };

  /**
   * A question the owner put to the user with `ask_user` or `checkpoint`.
   */
  export type UserQuestion = { id: string, question: string, 
  /**
   * What the user needs to know to decide.
   */
  context: string, options: Array<DecisionOption>, 
  /**
   * The label of the option the owner recommends.
   */
  recommended: string | null, kind: QuestionKind, 
  /**
   * For a checkpoint review: which one.
   */
  checkpoint: Checkpoint | null, asked_at: string, answer: QuestionAnswer | null, 
  /**
   * No longer open without an answer: the feature was delivered.
   */
  withdrawn: boolean, };

  /**
   * Which card a notification opens the session at.
   */
  export type WorkCard = "pending" | "result" | "blocker" | "pr";

  /**
   * Why a session is in its work state. Every row shows it as text.
   */
  export type WorkReason = { "kind": "approval", title: string, } | { "kind": "question", text: string, } | { "kind": "decision", title: string, } | { "kind": "checkpoint", title: string, } | { "kind": "failed", message: string, } | { "kind": "crashed", message: string, } | { "kind": "usage_limit", provider: string, resets_at: string | null, } | { "kind": "agent_stopped", stop_reason: string, } | { "kind": "stopped_on_restart" } | { "kind": "worker_needs_you", worker_title: string, count: number, } | { "kind": "pr_changes_requested", pr: PrFact, } | { "kind": "pr_checks_failing", pr: PrFact, } | { "kind": "pr_conflict", pr: PrFact, } | { "kind": "pr_closed", pr: PrFact, } | { "kind": "pr_ready_to_merge", pr: PrFact, } | { "kind": "running" } | { "kind": "workers_running", count: number, } | { "kind": "result_ready" } | { "kind": "delivered" } | { "kind": "checks_pending", pr: PrFact, } | { "kind": "reviewers_pending", pr: PrFact, } | { "kind": "merge_queued", pr: PrFact, } | { "kind": "later", until: string | null, } | { "kind": "accepted" } | { "kind": "nothing_to_do" } | { "kind": "merged", pr: PrFact, } | { "kind": "envelope_reached", measure: EnvelopeMeasure, used: number, cap: number, } | { "kind": "none" };

  /**
   * Whose move it is (see docs: target-flow-spec §1).
   */
  export type WorkState = "needs_you" | "review" | "working" | "waiting" | "later" | "done" | "idle";

  /**
   * What clicking a work notification opens: `{kind: "session", session_id, card}`.
   */
  export type WorkTarget = { "kind": "session", 
  /**
   * The session holding the card: the worker for `worker_needs_you`.
   */
  session_id: string, card: WorkCard, } | { "kind": "airlock", id: string, };

  /**
   * A named container the user works in. Every session is in exactly one
   * (see [`Session::workspace`]); the app shows one workspace at a time.
   */
  export type Workspace = { id: string, 
  /**
   * Unique, ignoring case; trimmed, 1 to 40 characters.
   */
  name: string, created_at: string, 
  /**
   * Order in the app's workspace list, lowest first.
   */
  position: number, };

  export type WorktreeInfo = { repo_root: string, path: string, branch: string, base_ref?: string | null, };

  export type WorktreeOpts = { 
  /**
   * Branch to create (or reuse) for the worktree.
   */
  branch: string, 
  /**
   * Base ref to branch from. Defaults to HEAD's remote-tracking ref or HEAD.
   */
  base: string | null, 
  /**
   * Directory in which to create the worktree. Defaults to `<repo>/.aura-worktrees/<branch>`.
   */
  path: string | null, };

  export type CoreEvent = Event;

  // ---- mod.json ----
  // mod.json. aurad validates it (crates/aura-mods/src/manifest.rs); keep the two in step.

  export interface ModPermissions {
    /** Programs the daemon half may run through aura.process.run. */
    process?: string[];
    /** Hosts aura.http.fetch may reach. "*.example.com" matches subdomains. */
    net?: string[];
    sessions?: "none" | "read" | "write";
    git?: boolean;
    agents?: boolean;
    orchestratorTools?: boolean;
    /** Other mods this one may call and listen to. */
    mods?: string[];
    /** Work-state facts it may report: `"pr"` for aura.sessions.reportPr / clearPr. */
    work?: string[];
  }

  export interface ModSetting {
    key: string;
    type: "string" | "number" | "boolean" | "select" | "string[]";
    label: string;
    description?: string;
    default?: unknown;
    options?: Array<{ value: string; label: string }>;
  }

  /**
   * What paired computers may use of this mod (docs/design/remote-mods.md). Absent: never offered
   * to them. Even then the user must also turn on "Allow paired computers to use this mod" on this
   * computer; until then, nothing is. Names are exact (letters, digits, `_`), no wildcards.
   */
  export interface ModRemote {
    /** `aura.rpc.handle` names paired computers may call. Leave out anything that signs in, signs out or changes this computer's set-up. */
    rpc?: string[];
    /** `aura.emit` names forwarded to them. */
    events?: string[];
    /** Setting keys whose values they may read (never write). */
    settings?: string[];
    /** Its `aura.inbox` items go to them. */
    inbox?: boolean;
    /** Its `aura.notify` notifications go to them. */
    notify?: boolean;
  }

  export interface ModManifest {
    id: string;
    name: string;
    version: string;
    apiVersion: 1;
    description?: string;
    author?: string;
    daemon?: string;
    ui?: string;
    styles?: string;
    dependsOn?: Record<string, string>;
    permissions?: ModPermissions;
    settings?: ModSetting[];
    remote?: ModRemote;
  }

  // ---- The daemon half: activate(aura: DaemonApi) ----
  // The API a mod's daemon half receives in `activate(aura)`.
  //
  // The daemon half runs inside aurad in a QuickJS runtime of its own. It has
  // no Node APIs and no ambient file or network access: everything goes through
  // `aura`, and what `aura` lets it do is limited by the permissions in mod.json.
  //
  // Available globals besides `aura`: setTimeout/clearTimeout,
  // setInterval/clearInterval, queueMicrotask, console, TextEncoder/TextDecoder,
  // URL, URLSearchParams, atob/btoa, structuredClone, crypto.randomUUID.


  export type Disposer = () => void;
  export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

  /** A paired computer that (directly or through other mods) made a call. `deviceId` identifies it; `deviceName` is its own claim, for people. */
  export type RemoteOrigin = { deviceId: string; deviceName: string };

  /** Who called an `aura.rpc.handle` method. */
  export type Caller =
    | { kind: "user" } // the desktop app or the `aura` CLI
    | { kind: "mod"; id: string; via?: RemoteOrigin } // another mod through aura.mods.call; `via`: a paired computer's call led to it (set by Aura, not by that mod)
    | { kind: "session"; sessionId: string } // an orchestrator tool call
    | ({ kind: "remote" } & RemoteOrigin); // a paired computer, for a name in this mod's `remote.rpc`

  /** The paired computer behind a call, directly or through other mods; null for the user, a session or a local mod. */
  export function remoteOrigin(caller: Caller | undefined | null): RemoteOrigin | null;

  /** Error thrown by host calls. `code` is stable; `message` is for people. */
  export interface HostError extends Error {
    code:
      | "permission_denied"
      | "not_found"
      | "invalid"
      | "timeout"
      | "failed"
      | "unavailable"
      /** An answer larger than `maxBytes` (http.fetch). */
      | "too_large";
  }

  export interface ModInfo {
    id: string;
    version: string;
    /** `<data dir>/mod-data/<id>/`, created on first use. The mod's own writable directory. */
    dataDir: string;
    /** Platform aurad runs on. */
    platform: "windows" | "macos" | "linux";
  }

  export interface Collection<T = Json> {
    get(id: string): Promise<T | undefined>;
    put(id: string, doc: T): Promise<void>;
    delete(id: string): Promise<void>;
    all(): Promise<Array<[string, T]>>;
    /** Removes every document in the collection. */
    clear(): Promise<void>;
  }

  export interface Storage {
    /** Small values (settings, cursors, snapshots). */
    kv: {
      get<T = Json>(key: string): Promise<T | undefined>;
      set(key: string, value: unknown): Promise<void>;
      delete(key: string): Promise<void>;
      keys(prefix?: string): Promise<string[]>;
    };
    /** Named document collections. */
    collection<T = Json>(name: string): Collection<T>;
  }

  export interface Settings {
    /** Current value of a setting declared in mod.json (its default when unset). */
    get<T = Json>(key: string): T;
    all(): Record<string, Json>;
    set(key: string, value: unknown): Promise<void>;
    onChange(fn: (key: string, value: Json) => void): Disposer;
  }

  export interface SessionData {
    get<T = Json>(key: string): Promise<T | undefined>;
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<void>;
    /** Every key this mod stored for the session. */
    all(): Promise<Record<string, Json>>;
  }

  export interface Sessions {
    list(): Promise<Session[]>;
    get(id: string): Promise<Session | null>;
    /** The agent's last complete reply, if any. */
    lastReply(id: string): Promise<string | null>;
    /** Start a session. Needs `sessions: "write"`. */
    create(opts: CreateSessionOpts): Promise<Session>;
    /**
     * Send a message to a session's agent. Resolves true once sent. With `whenFree`, it is
     * sent only if the session is free to take it now (no turn running, nothing waiting on
     * the user); otherwise nothing is sent and it resolves false: keep the message and try
     * again later (after its `turn_completed`, say). Needs `sessions: "write"`.
     */
    send(id: string, text: string, opts?: { whenFree?: boolean }): Promise<boolean>;
    /**
     * Put a note in a session's chat without starting a turn (a `system` item titled
     * `title`, "Note" by default). The user sees it, the agent does not. Needs `sessions: "write"`.
     */
    note(id: string, text: string, opts?: { title?: string }): Promise<void>;
    interrupt(id: string): Promise<void>;
    stop(id: string): Promise<void>;
    /**
     * Report a pull request's state for the session that owns it (a worker, if a worker opened
     * it: Aura rolls it up). Drives the session's work state: a merged PR counts as accepted.
     * The key is (session, `pr.url`); a report with an older `checked_at` than the last one is
     * ignored. `pr.source` is set to this mod's id. Needs `work: ["pr"]`.
     */
    reportPr(id: string, pr: PrFact): Promise<void>;
    /** Forget a pull request reported for the session (Unlink). Needs `work: ["pr"]`. */
    clearPr(id: string, url: string): Promise<void>;
    /** Data this mod keeps per session; deleted with the session. */
    data(id: string): SessionData;
    /** Session ids that have data from this mod for `key`, with the value. */
    withData<T = Json>(key: string): Promise<Array<[string, T]>>;
  }

  export interface GitRemote {
    name: string;
    url: string;
  }

  export interface Git {
    repoRoot(cwd: string): Promise<string>;
    mainRepoRoot(cwd: string): Promise<string>;
    currentBranch(cwd: string): Promise<string | null>;
    remotes(cwd: string): Promise<GitRemote[]>;
    /** `git.branch_status` from core. */
    branchStatus(cwd: string): Promise<Json>;
    /** Run git with these args in `cwd`. Resolves with stdout; rejects on a non-zero exit. */
    run(
      cwd: string,
      args: string[],
      opts?: { okCodes?: number[]; timeoutMs?: number; env?: Record<string, string | null>; stdin?: string },
    ): Promise<string>;
  }

  /**
   * Files in the mod's own data folder (`aura.mod.dataDir`). Paths are relative
   * to it (or absolute inside it); anything outside is refused.
   */
  export interface Fs {
    exists(path: string): Promise<boolean>;
    readText(path: string): Promise<string>;
    /** Creates missing parent folders. */
    writeText(path: string, text: string): Promise<void>;
    mkdir(path: string): Promise<void>;
    /** A file or a whole folder; nothing when it does not exist. */
    remove(path: string): Promise<void>;
    rename(path: string, to: string): Promise<void>;
    list(path: string): Promise<Array<{ name: string; dir: boolean }>>;
  }

  export interface ProcessResult {
    code: number;
    stdout: string;
    stderr: string;
  }

  export interface Process {
    /**
     * Run a program listed in `permissions.process`, found the way Aura finds
     * CLIs (PATH plus the usual install directories). No window is shown on
     * Windows. Rejects only when the program cannot be started or times out.
     */
    run(
      bin: string,
      args: string[],
      opts?: {
        cwd?: string;
        env?: Record<string, string | null>; // null removes a variable
        stdin?: string;
        timeoutMs?: number; // default 60s
      },
    ): Promise<ProcessResult>;
  }

  export interface HttpResponse {
    status: number;
    ok: boolean;
    headers: Record<string, string>; // lower-case names
    /** The body as UTF-8 text; empty with `responseType: "base64"`. */
    text: string;
    /**
     * The body's raw bytes, base64-encoded: only with `responseType: "base64"` (on an Aura without
     * it the field is missing).
     */
    base64?: string;
    json<T = Json>(): T;
    /** True when the answer came from the ETag cache (`cache: "etag"`). */
    cached: boolean;
  }

  export interface Http {
    /** Requests to hosts listed in `permissions.net`. Bodies are text. */
    fetch(
      url: string,
      init?: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        timeoutMs?: number; // default 30s
        /** Revalidate with the ETag of an earlier 200 for the same URL and auth. */
        cache?: "etag";
        /**
         * "text" (default): the body in `text`. "base64": its bytes in `base64`, for images and
         * other binary answers (text decoding would corrupt them); never from the ETag cache.
         */
        responseType?: "text" | "base64";
        /**
         * The most bytes the answer's body may have (default and upper limit 64 MB). A larger
         * Content-Length is refused before reading, a body growing past it is cut off; the call
         * rejects with code "too_large".
         */
        maxBytes?: number;
      },
    ): Promise<HttpResponse>;
  }

  export interface AgentRunOptions {
    /**
     * "opencode" runs OpenCode through ACP (`opencode acp`, binary found on PATH or in
     * `AURA_OPENCODE_BIN`): only reading, globbing and grepping inside `cwd` are allowed; its own
     * project config and Claude Code files are not loaded; any permission it asks for is refused
     * (the run then fails). Its `model` is an OpenCode `provider/model` id from `models("opencode")`.
     */
    provider: "claude" | "codex" | "opencode";
    model?: string;
    /** Claude and Codex: their effort levels. OpenCode: one of the model's variants when it offers them, else ignored. */
    effort?: string;
    /** Sent on stdin (OpenCode: as the prompt). */
    prompt: string;
    cwd: string;
    /**
     * JSON schema the answer must match. The parsed answer is in `output`. OpenCode has no schema
     * option: the schema is added to the prompt and the reply checked against it (type, properties,
     * required, additionalProperties, items, enum, const, lengths, ranges, anyOf/oneOf/allOf); a
     * reply that does not match rejects with code "failed".
     */
    jsonSchema?: Json;
    /**
     * What the agent may do. It never gets GitHub credentials, MCP servers or web access.
     * - `read-only` (default): read files. Claude: Read/Grep/Glob. OpenCode: read/glob/grep
     *   inside `cwd`. Codex: its read-only sandbox, in which shell commands still run and can
     *   read files anywhere the user can.
     * - `none`: no tools at all; the agent answers from the prompt alone. Use it when the prompt
     *   carries text from other people (a chat, an email), which could otherwise steer the agent
     *   into reading local files and passing them to its provider. Claude: no tools. Codex: its
     *   tool features turned off (an older or newer Codex without one of those switches rejects
     *   with code "unsupported"). OpenCode: every permission denied. A run that still used a
     *   tool rejects with code "failed".
     */
    access?: "read-only" | "none";
    timeoutMs?: number; // default 30 min
    /** Lets `aura.agents.cancel(id)` stop the run (it then rejects with code "cancelled"). */
    id?: string;
    onProgress?: (line: string) => void;
  }

  export interface AgentRunResult {
    /** The schema-constrained answer, when `jsonSchema` was given. */
    output: Json | null;
    /** The agent's final text answer. */
    text: string;
    /** The exact model that ran, when the CLI reports it. */
    modelId: string | null;
  }

  export interface Agents {
    /**
     * Core's providers, then `{kind: "opencode", …}` (available when the binary is found).
     * `access`: the `runOnce` access modes the provider supports; empty when `runOnce` cannot
     * use it. Codex lists "none" only when its CLI has every switch a tool-free run needs
     * (when that cannot be told, it is listed and such a run may still reject "unsupported").
     * Missing from an Aura older than this field: treat as unknown (try, and handle "unsupported").
     */
    providers(): Promise<Array<{ kind: string; available: boolean; version: string | null; access?: Array<"read-only" | "none"> }>>;
    /** `{id, display_name, description, efforts, default_effort, is_default}` per model. For "opencode", ids are `provider/model`, read from an OpenCode session (it starts briefly). */
    models(provider: string): Promise<Json[]>;
    /** One headless agent run. Needs `permissions.agents`. */
    runOnce(opts: AgentRunOptions): Promise<AgentRunResult>;
    /** Stop a run started with this `id`; resolves false when none was running. */
    cancel(id: string): Promise<boolean>;
  }

  export interface ToolDef {
    /** Becomes `<modId>_<name>` for the agent. [a-z0-9_]+ */
    name: string;
    description: string;
    inputSchema: Json;
    /** MCP tool annotations, e.g. { readOnlyHint: true } or { destructiveHint: true }. */
    annotations?: Record<string, Json>;
    /**
     * Which sessions' agents get the tool. "orchestrators" (the default): orchestrator
     * sessions only. "all": every session, also plain sessions and workers. Either way
     * `fn` learns the calling session from its token, never from the arguments.
     */
    audience?: "orchestrators" | "all";
  }

  export interface Orchestrator {
    /**
     * An MCP tool offered to agents: orchestrator sessions, or every session with
     * `audience: "all"`. `fn` gets the calling session's id. Needs
     * `permissions.orchestratorTools`.
     */
    tool(def: ToolDef, fn: (args: any, ctx: { sessionId: string }) => unknown): Disposer;
  }

  export interface InboxItem {
    id: string;
    title: string;
    detail?: string;
    /** ISO time. */
    at: string;
    unread: boolean;
    /** Passed to the UI half's inbox renderer when opened. */
    data?: Json;
  }

  export interface DaemonApi {
    readonly mod: ModInfo;
    rpc: {
      /**
       * Expose `mod.<id>.<name>` to the desktop, the CLI and (with permission)
       * other mods. The return value is sent as JSON.
       */
      handle(name: string, fn: (params: any, caller: Caller) => unknown): Disposer;
    };
    /** Broadcast `mod.<id>.<name>` to connected UIs. */
    emit(name: string, payload?: unknown): void;
    storage: Storage;
    settings: Settings;
    events: {
      /** Core events (needs `sessions: "read"`). `"*"` receives all of them. */
      on<K extends CoreEvent["type"] | "*">(
        type: K,
        fn: (event: K extends "*" ? CoreEvent : Extract<CoreEvent, { type: K }>) => void,
      ): Disposer;
    };
    sessions: Sessions;
    git: Git;
    process: Process;
    http: Http;
    agents: Agents;
    fs: Fs;
    orchestrator: Orchestrator;
    mods: {
      /** Call another mod's rpc method. Needs the mod in `permissions.mods`. */
      call<T = Json>(modId: string, name: string, params?: unknown): Promise<T>;
      /** Notifications another mod emits (needs the mod in `permissions.mods`). */
      on(modId: string, name: string, fn: (payload: any) => void): Disposer;
    };
    inbox: {
      /** Replace this mod's items in Aura's inbox. */
      set(items: InboxItem[]): Promise<void>;
    };
    /** A desktop notification. Clicking it calls the UI half's `onNotificationClick` with `target`. */
    notify(opts: { title: string; body?: string; target?: Json }): void;
  }

  /** What `daemon.js` default-exports. May return a deactivate function. */
  export type DaemonActivate = (
    aura: DaemonApi,
  ) => void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;

  export function defineDaemon(activate: DaemonActivate): DaemonActivate;

  // ---- The UI half: activate(ctx: UiApi) ----
  // The API a mod's UI half receives in `activate(ctx)`.
  //
  // The UI half is an ES module loaded into Aura's window. It shares Aura's
  // React and zustand: import them normally ("react", "zustand"); the SDK's
  // build maps those imports to Aura's own copies. Aura's reusable components
  // and hooks come from "@aura/host" (see ./host.ts).
  //
  // The UI half is NOT sandboxed: it runs with the same rights as Aura's own
  // interface. Keep secrets (tokens) in the daemon half.



  export interface CommandDef {
    /** Prefixed with "<modId>." automatically unless it already is. */
    id: string;
    title: string;
    group: string;
    keywords?: string[];
    /** A `when` expression: comma-separated terms that must all hold, e.g. "focus:sidebar, !inputFocused, mod.github.prSelected". */
    when?: string;
    hidden?: boolean;
    run: (arg?: unknown) => void | Promise<void>;
  }

  export interface KeyBindingDef {
    /** "mod+k", "g p", "leader p r" … */
    keys: string;
    /** Full command id (a mod's own commands are "<modId>.<id>"). */
    command: string;
    when?: string;
    arg?: unknown;
    label?: string;
  }

  /** Props of a sidebar section component. */
  export interface SidebarSectionProps {
    /** Whether keyboard focus is in the sidebar. */
    focused: boolean;
  }

  /** Props of a sidebar tab component. */
  export interface SidebarTabProps {
    /** Whether keyboard focus is in the sidebar. */
    focused: boolean;
  }

  /** Props of an inspector section; it renders for the selected session. */
  export interface InspectorSectionProps {
    session: Session;
  }

  export interface SessionRowProps {
    session: Session;
    selected: boolean;
  }

  export interface BranchDecorationProps {
    /** Folder of the session the branch status belongs to. */
    cwd: string;
    /** Core's git branch status (`git.branch_status`). */
    status: Json;
    /** "statusbar" | "inspector" | "row" */
    place: "statusbar" | "inspector" | "row";
    session: Session | null;
  }

  export interface NewSessionFieldProps {
    cwd: string | null;
    /** Contribute text that is appended to the new session's first prompt, and links to store. */
    onChange(contribution: { prompt?: string; data?: Json } | null): void;
  }

  export interface ViewProps<P = any> {
    props: P;
    /** Closes the view's tab. */
    close(): void;
    /**
     * Whether the view's tab is the one shown. Views stay mounted while another
     * tab shows (so they keep their state); a view that drives shared state should
     * only do so while active.
     */
    active?: boolean;
  }

  export interface DialogProps<P = any> {
    props: P;
    close(): void;
  }

  export interface InboxItemProps {
    item: { id: string; title: string; detail?: string; at: string; unread: boolean; data?: Json };
  }

  export interface TranscriptLink {
    /** Shown as a chip, e.g. "#123" or "owner/repo#45". */
    label: string;
    url: string;
    kind: string;
  }

  export interface UiApi {
    readonly mod: { id: string; version: string };
    /** Call `mod.<id>.<name>` on this mod's daemon half. */
    rpc<T = any>(name: string, params?: unknown): Promise<T>;
    /** Call another mod's daemon method (`mod.<modId>.<name>`). */
    call<T = any>(modId: string, name: string, params?: unknown): Promise<T>;
    /** Notifications `mod.<id>.<name>` from this mod's daemon half. */
    on(name: string, fn: (payload: any) => void): Disposer;
    /** Notifications from another mod. */
    onMod(modId: string, name: string, fn: (payload: any) => void): Disposer;
    /** Fires with "open" every time the daemon connection (re)opens. */
    onConnection(fn: (state: "open" | "closed" | "connecting") => void): Disposer;
    /** Aura's core RPC client (same object Aura uses). */
    client: { call<T = any>(method: string, params?: unknown): Promise<T> };
    /** localStorage namespaced to "aura.mod.<id>.". */
    storage: {
      get<T = any>(key: string): T | undefined;
      set(key: string, value: unknown): void;
      delete(key: string): void;
    };
    settings: {
      get<T = Json>(key: string): T;
      set(key: string, value: unknown): Promise<void>;
      onChange(fn: (key: string, value: Json) => void): Disposer;
    };

    /** The sessions open in this window, read-only. */
    sessions: {
      /** Ids of the sessions open here: each session's main-area tab (in tab order), and the selected session. */
      open(): string[];
      /** Called with `open()` whenever that list changes (a tab opened or closed, another session selected). */
      onOpenChange(fn: (ids: string[]) => void): Disposer;
    };

    commands: { register(cmd: CommandDef): Disposer; run(id: string, arg?: unknown): void };
    keys: {
      bind(binding: KeyBindingDef): Disposer;
      /** Which-key label for a sequence prefix, e.g. group("leader p", "Pull requests"). */
      group(prefix: string, label: string): Disposer;
    };
    /** `when` context keys, readable as "mod.<id>.<key>". */
    context: { set(key: string, value: boolean | string | number | null): void };

    ui: {
      /**
       * A section at the bottom of the sidebar. `title`: Aura draws it as the
       * section's heading, the same as its own sections; leave it out to draw
       * your own (or none). `order`: lower comes first.
       */
      sidebarSection(def: { id: string; title?: string; order?: number; component: ComponentType<SidebarSectionProps> }): Disposer;
      /**
       * A tab in the sidebar's tab bar, after Sessions and Scheduled. `title`: the tab's label (and
       * "Sidebar: Show <title>" in the command palette). `order`: lower comes first among mods' tabs.
       * While it is chosen, `component` fills the sidebar under the tab bar in place of the session
       * lists: a root with `flex: 1; min-height: 0` fills the height and scrolls its own parts (keep a
       * filter or header fixed above a scrolling list); a taller root makes the panel scroll. On
       * opening, the keyboard goes to the element marked `data-autofocus`, else the first focusable.
       * The choice is kept across restarts; while the mod is not loaded the sidebar shows Sessions.
       */
      sidebarTab(def: { id: string; title: string; order?: number; component: ComponentType<SidebarTabProps> }): Disposer;
      /**
       * The badge on tab `id` beside its title: a count (0 shows nothing, above 99 "99+") or a short
       * text; null removes it. `label`: what it means, for screen readers and the tab's tooltip
       * ("3 unread chats"). It stays until changed, and goes when the mod unloads.
       */
      setSidebarTabBadge(id: string, badge: number | string | null, label?: string): void;
      /** Show tab `id` (opening the sidebar if it is hidden) and move the keyboard into it. */
      showSidebarTab(id: string): void;
      inspectorSection(def: { id: string; order?: number; component: ComponentType<InspectorSectionProps> }): Disposer;
      sessionRowChips(def: { id: string; order?: number; component: ComponentType<SessionRowProps> }): Disposer;
      branchDecoration(def: { id: string; component: ComponentType<BranchDecorationProps> }): Disposer;
      statusBarItem(def: { id: string; order?: number; component: ComponentType<{}> }): Disposer;
      /** A tab in Settings. `title`: the tab's label. */
      settingsTab(def: { id: string; title: string; component: ComponentType<{}> }): Disposer;
      newSessionField(def: { id: string; component: ComponentType<NewSessionFieldProps> }): Disposer;
      inboxRenderer(def: { component: ComponentType<InboxItemProps>; open?(item: InboxItemProps["item"]): void }): Disposer;
      transcriptLinks(def: { id: string; detect(text: string, session: Session): TranscriptLink[] }): Disposer;
      /** A full main-area view, opened with `openView`. `title`: the label of its tab. */
      view(def: { id: string; title: string; component: ComponentType<ViewProps> }): Disposer;
      dialog(def: { id: string; component: ComponentType<DialogProps> }): Disposer;
    };

    /**
     * Open one of this mod's views in a main-area tab. By default it is the preview tab, which the
     * next preview replaces (as a session picked in the sidebar is); `{ preview: false }` gives it
     * a tab of its own that stays. Either way the same view with the same props (or the same
     * `props.key`) shows the tab it already has.
     */
    openView(id: string, props?: unknown, opts?: { preview?: boolean }): void;
    closeView(): void;
    /** The mod view that is open, if it is one of this mod's. */
    activeView(): { id: string; props: any } | null;
    openDialog(id: string, props?: unknown): void;

    /**
     * The computer this instance of the UI half belongs to. `remote`: it runs on a paired computer
     * the window shows (its daemon half, sign-ins and data are there; only the names in its
     * `remote` section work). `fallback`: this computer's instance, shown while the window shows a
     * paired computer that does not offer this mod: say so before anything that acts as the user
     * (Aura labels its pieces with `name`). Read it when you act; it changes as the window switches.
     */
    readonly computer: { readonly id: string; readonly name: string; readonly remote: boolean; readonly fallback: boolean };
    /** Called when `computer.fallback` changes. */
    onComputerChange(fn: (computer: UiApi["computer"]) => void): Disposer;

    /** Which window this UI half runs in: the main one, or a detached session window. Announce things from "main" only. */
    readonly window: "main" | "session";
    /** A desktop notification; clicking it calls `onNotificationClick` with `target`. */
    notify(title: string, body?: string, target?: Json): void;
    toast(message: string, level?: "info" | "warn" | "error"): void;
    confirm(opts: { title: string; message: string; danger?: boolean }): Promise<boolean>;
    /** Called when the user clicks a notification this mod sent with a `target`. */
    onNotificationClick(fn: (target: Json) => void): Disposer;
    /** Ask Aura not to show its own "turn finished" toast for a session (e.g. a mod is handling it). */
    suppressTurnToast(fn: (session: Session) => boolean): Disposer;
  }

  /** What `ui.js` default-exports. May return a deactivate function. */
  export type UiActivate = (ctx: UiApi) => void | (() => void);

  export function defineUi(activate: UiActivate): UiActivate;

  // ---- globalThis.__aura (UI half only) ----
  /** Aura's own building blocks (`globalThis.__aura.modules["@aura/host"]`). */
  export interface AuraHost {
    /** A dialog with Aura's look and keyboard handling. Props: { title, onClose, children, ... } */
    Modal: any;
    /** A keyboard-navigable list. Props: { items, onSelect, ... } */
    KeyList: any;
    /** Hook: arrow-key navigation over a list. */
    useListNav: any;
    /** A compact dialog. */
    ModalC: any;
    /** A link that opens in the user's browser. Props: { href, children } */
    ExternalLink: any;
    /** Renders markdown the way the transcript does. Props: { text } */
    Markdown: any;
    /** Renders a unified diff. */
    DiffRenderer: any;
    /** (iso: string) => string, e.g. "5m". */
    timeAgo: any;
    /** (iso: string) => string. */
    exactTime: any;
    /** boolean. */
    isMac: any;
    /** The platform's modifier key label (⌘ or Ctrl). */
    modLabel: any;
    /** (id: string) => string. */
    shortId: any;
    /** (path: string) => string. */
    basename: any;
    /** (iso: string) => string. */
    relTime: any;
    /** Aura's zustand store (read-only use recommended): useStore((s) => s.sessions). */
    useStore: any;
    /** (region: "sidebar" | "main" | "inspector" | ...) => void. */
    setFocus: any;
    /** (url: string) => void: open a URL in the user's browser. */
    openExternal: any;
    /** Unified diff parsing helpers. */
    diff: any;
  }

  /** What `globalThis.__aura` holds in Aura's window. */
  export interface AuraGlobal {
    modules: {
      /** Aura's React. Use it, never a copy of your own: two Reacts break hooks. */
      react: any;
      "react/jsx-runtime": any;
      "react-dom": any;
      zustand: any;
      "zustand/shallow": any;
      "zustand/react/shallow": any;
      clsx: any;
      "@aura/host": AuraHost;
    };
  }
}

/** Set by Aura in its window before a mod's ui.js runs. Not available in daemon.js. */
declare var __aura: Aura.AuraGlobal;
