// Panel <-> Worker typed RPC and push-event contract.
export type RawAgentState = 'working' | 'blocked' | 'waiting' | 'done'
export type ReviewBucket = 'review' | 'working' | 'done'
export type WorkspaceScopeSetting = 'all' | 'focused'

/** Host key of this machine's own Orca runtime; every other key is a paired `--environment` name. */
export const LOCAL_HOST = 'local'
const SCOPE_SEPARATOR = '::'

/**
 * Board-unique session key: `<host>::<sessionId>`. Session ids are only unique per Orca runtime, so a
 * local chat and a chat on a paired server that happen to share an id never share a review record.
 */
export function scopeSessionId(host: string, sessionId: string): string {
  return `${host}${SCOPE_SEPARATOR}${sessionId.replace(/^(?:chat:|orca_session_id:)/i, '').trim().toLowerCase()}`
}

export function hostLabel(host: string | undefined): string {
  const key = host || LOCAL_HOST
  return key === LOCAL_HOST ? '本机' : key
}

export function isRemoteHost(host: string | undefined): boolean {
  return Boolean(host) && host !== LOCAL_HOST
}

export interface LiveSession {
  id: string
  /** Bare Orca session id on its own host (what `--id orca_session_id:` and `--chat` take); defaults to `id`. */
  sessionId?: string
  /** Host key this session lives on: `local` or a paired `--environment` name; defaults to `local`. */
  env?: string
  kind: 'chat' | 'terminal'
  agent: string
  rawState: RawAgentState
  worktreeId: string
  workspace: string
  repo: string
  paneKey: string
  title: string
  lastAssistantMessage: string
  updatedAt: number
  /** Number of live running subagents, background commands, or orchestrated child workers under this session. */
  activeChildCount?: number
  /** True when this session is a dispatched subordinate worker whose coordinator session is still live. */
  hasLiveParent?: boolean
  /** Bot name when this session belongs to an Orca Bot (from worktree ps `bot` / `repo === 'Bots'`). */
  botName?: string
  /** True for Bot chats listed by `orca bot chats`, including chats that currently have no open tab. */
  isBotChat?: boolean
  /** True for the Bot's Home chat. */
  botChatHome?: boolean
  /** True when `orca bot chats --all` reports the chat as closed (it takes no mail until reopened). */
  botChatClosed?: boolean
  /** Activity/tab title reported by Orca worktree ps (may differ from conversationName on Bot home chats). */
  activityTitle?: string
  /** Latest prompt text that triggered this session's current/last turn (from worktree ps). */
  prompt?: string
  /** Epoch ms when the current rawState began (from worktree ps `stateStartedAt`). */
  stateStartedAt?: number
  /** Parsed Orca inter-agent mail type when `prompt` starts with `──── From: ... (<type>) ────`. */
  promptMailType?: string
  /** Sender session id parsed from inter-agent mail envelope, if any. */
  promptMailFromSessionId?: string
  /** Sender Bot name parsed from a `bot:<name>`, `<name>` or cross-server `<name> on <machine>` envelope, if any. */
  promptMailFromBotName?: string
  /** Machine named in a cross-server `From: <bot> on <machine>` envelope; the sender is not on this host. */
  promptMailFromRemoteHost?: string
  /** Supervising Run id parsed from `From: RUN:RUN_... (run:run_...)` mail envelope (only sent to workers). */
  promptMailFromRunId?: string
  /** True when `prompt` starts with Orca's official supervised worker preamble (`Your task ID is: task_...`). */
  isDispatchedWorkerPrompt?: boolean
  /** True when this session is registered as a supervised worker in `orca orchestration worker-list`. */
  isSupervisedWorker?: boolean
  /** True when this session's current turn prompt contains an explicit agent-delegated launch callback/handoff directive. */
  isAgentLaunchedDelegation?: boolean
  /** Target reviewer session id resolved from an agent-launched delegation prompt, if any. */
  delegatedLaunchTargetSessionId?: string
  /** Latest epoch ms when this session sent status/worker_done/answer/merge_ready to another live session or Bot. */
  lastOutgoingAgentReplyAt?: number
  /** True when the latest outgoing agent reply was addressed to a Bot session. */
  lastOutgoingAgentReplyToIsBot?: boolean
  /** Latest epoch ms when another live session or Bot sent question/handoff/directive/dispatch to this session. */
  lastIncomingDelegationAt?: number
  /** Display name of the live Bot or upstream coordinator reviewing this session's delegated turn. */
  delegatedReviewerName?: string
}

/** Bare session id of a `LiveSession`, for CLI calls that must name the chat on its own host. */
export function sessionRefId(session: Pick<LiveSession, 'id' | 'sessionId'>): string {
  return (session.sessionId || session.id).trim()
}

export function sessionHost(session: Pick<LiveSession, 'id' | 'env'>): string {
  return session.env || LOCAL_HOST
}

/** One Orca runtime the board reads: this machine, or a paired server reached with `--environment <key>`. */
export interface BoardHost {
  /** `local` or the paired environment name passed to `--environment`. */
  key: string
  /** Display name: `本机` for this machine, otherwise the environment name. */
  name: string
  kind: 'local' | 'remote'
  /** `local`, or the paired environment id (`host list` reports it as `runtime:<id>`). */
  id: string
  /** Name of the SSH target that carries this host's Orca tunnel, when it has one. */
  sshTarget?: string
  /** Whether that SSH target is currently connected; `null` when the host has no SSH dependency. */
  sshConnected: boolean | null
  machineName?: string
  platform?: string
}

export interface ReviewCard {
  id: string
  kind: 'chat' | 'terminal'
  agent: string
  rawState: RawAgentState
  bucket: ReviewBucket
  needsDecision: boolean
  activeChildCount: number
  waitingForChildren: boolean
  delegatedReviewerName?: string
  /** Host key the session lives on (`local` or a paired environment name). */
  env: string
  /** Host display name: `本机` or the paired environment name. */
  hostName: string
  /** True for Bot chats (Bot Home chat, task chat, or any chat `orca bot chats` lists). */
  isBotChat: boolean
  worktreeId: string
  workspace: string
  repo: string
  paneKey: string
  title: string
  replyPreview: string
  updatedAt: number
  reviewSinceAt: number | null
  completedAt: number | null
}

export interface WorkspaceOption {
  name: string
  repo: string
  reviewCount: number
  workingCount: number
}

export interface HostOption {
  key: string
  name: string
  kind: 'local' | 'remote'
  /** Name of the SSH target behind this host, if any. */
  sshTarget?: string
  reviewCount: number
  workingCount: number
  /** Why the last read of this host failed; `null` when it succeeded or has not run yet. */
  error: string | null
}

export interface BoardSettingsView {
  workspaceScope: WorkspaceScopeSetting
  showCompleted: boolean
  showLastReply: boolean
  notifyOnReviewReady: boolean
  includeRemoteHosts: boolean
  includeBots: boolean
  hiddenWorkspaces: string[]
}

export interface BoardSnapshot {
  cards: ReviewCard[]
  workspaces: WorkspaceOption[]
  hosts: HostOption[]
  /** Non-fatal sync notes: discovery failures and paired hosts that could not be read while the board kept working. */
  warnings: string[]
  focusedWorkspace: string | null
  settings: BoardSettingsView
  counts: {
    review: number
    working: number
    done: number
  }
  refreshedAt: number
  error: string | null
}

export interface ActionResult {
  ok: boolean
  message?: string
  snapshot?: BoardSnapshot
}

export interface ReplyDetailResult {
  ok: boolean
  text: string
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'board.get': {
      input: { refresh?: boolean }
      output: BoardSnapshot
    }
    'card.complete': {
      input: { id: string }
      output: ActionResult
    }
    'card.reopen': {
      input: { id: string }
      output: ActionResult
    }
    'card.open': {
      input: { id: string }
      output: ActionResult
    }
    'card.reply': {
      input: { id: string; text: string }
      output: ActionResult
    }
    'card.detail': {
      input: { id: string }
      output: ReplyDetailResult
    }
  }
  interface PluginPanelEvents {
    'board.changed': BoardSnapshot
  }
}
