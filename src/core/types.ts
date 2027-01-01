import type { Subgraph } from './mermaid.js';

export const statuses = [
  'pending',
  'running',
  'waiting_human',
  'done',
  'failed',
  'skipped',
] as const;
export type Status = (typeof statuses)[number];
export type MarkStatus = Exclude<Status, 'waiting_human'>;
export type Owner = 'agent' | 'human';
export type GraphKind = 'work' | 'architecture';
export interface Repo {
  name: string;
  path: string;
}
export interface DirectoryEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
  isSymlink: boolean;
}
export interface DirectoryListing {
  path: string;
  parent: string | null;
  home: string;
  isGitRepo: boolean;
  entries: DirectoryEntry[];
  truncated: boolean;
}
export interface Product {
  name: string;
  pattern: 'monorepo' | 'multirepo';
  repos: Repo[];
  createdAt: string;
  allowUnsandboxed?: boolean;
  /** Orchestrator turn settings (slice 10); defaults in TURN_DEFAULTS. */
  orchestration?: {
    maxTurns?: number;
    debounceSeconds?: number;
    idleMinutes?: number;
    /** Child trigger rule (slice 11); defaults in CHILD_DEFAULTS. */
    childAfter?: number;
    childAfterMinutes?: number;
  };
}
export interface ProductSummary extends Product {
  id: string;
}
export interface ProductInput {
  id: string;
  name: string;
  pattern: Product['pattern'];
  repos: (Repo & { mode: 'existing' | 'new' })[];
  rules: string;
}
export interface Decision {
  decision: 'approved' | 'rejected';
  comment?: string;
  decidedAt: string;
}
export interface Evidence {
  ts: string;
  work?: string;
  session?: string;
  /** Set for evidence written through the agent API: the capability's agent and run. */
  agent?: string;
  run?: string;
  summary: string;
  link?: string;
  ok?: boolean;
}
export interface Swarm {
  items: string;
  harnesses: string[];
  reviewer?: string;
  max: number;
  branchPrefix: string;
  repo?: string;
}
export type SwarmInput = Omit<Swarm, 'max' | 'branchPrefix'> &
  Partial<Pick<Swarm, 'max' | 'branchPrefix'>>;
export interface NodeState {
  swarm?: Swarm;
  owner: Owner;
  agent?: string;
  role?: string;
  description?: string;
  evidence?: Evidence[];
  status: Status;
  note?: string;
  links?: string[];
  decision?: Decision;
  updatedAt: string;
}
export type NodePatch = Partial<
  Pick<NodeState, 'owner' | 'agent' | 'role' | 'links' | 'description'>
> & { swarm?: SwarmInput | null };
export interface AutonomyBudget {
  parallel: number;
  workerMinutes: number;
  runMinutes: number;
  tokens: number;
}
export interface AutonomyUsed {
  minutes: number;
  tokens: number;
  tokensUnknownRuns: number;
  workers: number;
}
export interface Autonomy {
  on: boolean;
  since?: string;
  /** Last wall-time accounting point within this autonomy period. */
  accountedAt?: string;
  by?: 'ui';
  budget: AutonomyBudget;
  used: AutonomyUsed;
  stoppedReason: string | null;
}
export interface GraphMeta {
  id: string;
  title: string;
  description: string;
  kind: GraphKind;
  nodes: Record<string, NodeState>;
  updatedAt: string;
  /** Hidden from Graph Sessions with its sessions; Restore brings both back. */
  archivedAt?: string;
  autonomy?: Autonomy;
  /** Set on a child orchestrator's sub-graph: its parent node (slice 11). */
  parent?: ChildLink;
}
/**
 * A child sub-graph's link to the approved node it works on. The child
 * inherits the run's autonomy and a budget carved from its parent.
 */
export interface ChildLink {
  graph: string;
  node: string;
  run: string;
  /** The child orchestrator's agent id, and the orchestrator that started it. */
  agent: string;
  parentAgent: string;
  template: string;
  items: string[];
  budget: number | null;
  createdAt: string;
}
export interface Graph extends GraphMeta {
  mermaid: string;
  labels: Record<string, string>;
  events: GraphEvent[];
  phases: Subgraph[];
}
export type GraphInput = {
  title: string;
  description?: string;
  kind?: GraphKind;
};

export interface GraphEvent {
  ts: string;
  session?: string;
  node?: string;
  type:
    | 'mark'
    | 'gate_open'
    | 'decision'
    | 'node_set'
    | 'evidence'
    | 'worktree-removed'
    | 'session-deleted'
    | 'gate-notified'
    | 'swarm-notified'
    | 'autonomy'
    | 'budget'
    | 'stop'
    | 'work'
    | 'merge';
  work?: string;
  item?: string;
  round?: number;
  harness?: string;
  result?: WorkRow['result'];
  tokens?: number | null;
  minutes?: number | null;
  on?: boolean;
  /** Autonomy events carry limits; budget events map a limit name to 50, 80 or 100 percent. */
  budget?: Partial<AutonomyBudget>;
  used?: AutonomyUsed;
  reason?: string;
  summary?: string;
  link?: string;
  ok?: boolean;
  status?: Status;
  /** Node events record the owner after the change. */
  owner?: Owner;
  note?: string;
  /** Agent API writes: the capability's agent and run (never client-sent). */
  agent?: string;
  run?: string;
  by: 'mg' | 'ui' | 'supervisor' | 'launcher' | 'agent-api';
}
export interface TerminalSession {
  id: string;
  graphId: string;
  title: string;
  harness: string;
  createdAt: string;
  lastActiveAt: string;
  state: 'live' | 'exited';
  replacedBy?: string;
  /** Hidden from the workspace; Restore brings it back with its scrollback. */
  archivedAt?: string;
  /** First message for the agent: the graph to follow. Sent once. */
  startPrompt?: string;
  promptSent?: boolean;
  worktree?: SessionWorktree;
}
export interface SessionWorktree {
  repo: string;
  path: string;
  branch: string;
  base: string;
}
export interface GraphTemplate {
  id: string;
  title: string;
  description: string;
  source: string;
  /** For repo templates: the branch they were read from, e.g. origin/main. */
  revision?: string;
  worktree: boolean;
  branchPrefix?: string;
  prompt?: string;
}
export interface SessionInput {
  title?: string;
  graphId?: string;
  templateId?: string;
  goal?: string;
  kind?: 'work' | 'architecture';
  repo?: string;
  worktree?: boolean;
  harness?: string;
}

export interface SessionWithActivity extends TerminalSession {
  activity: GraphEvent | null;
}

export interface FileEntry {
  name: string;
  path: string;
  kind: 'directory' | 'file';
}
export interface FileListing {
  path: string;
  entries: FileEntry[];
}
export interface FileContent {
  path: string;
  size: number;
  modifiedAt: string;
  kind: 'text' | 'binary' | 'too_large';
  content?: string;
}

export interface HostInfo {
  kind: 'local' | 'remote';
  hostname: string;
  reason: string;
}

export interface WorkRow {
  paths?: string[];
  id: string;
  graph: string;
  node: string;
  item: string;
  round: number;
  kind: 'classify' | 'implement' | 'review';
  harness: string;
  model?: string;
  sandboxed: boolean;
  launchToken: string;
  brief: string;
  branchPrefix: string;
  worktree?: SessionWorktree;
  repo?: string;
  result: 'queued' | 'running' | 'delivered' | 'failed' | 'stopped';
  reason?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  lastOutputAt?: string;
  stuckAt?: string;
  retryOf?: string;
  /** Recorded under the spawn lock, before the shim publishes its pid file. */
  shim?: { pid: number; startTime: string };
  tokens: number | null;
  minutes: number | null;
  stopRequested?: boolean;
  /**
   * The group holder running this row's `git worktree add`, recorded before
   * git starts. While that holder lives the checkout is in progress; its age
   * never matters. startTime '' means it could not be verified.
   */
  checkout?: {
    pid: number;
    pgid: number;
    startTime: string;
    owner?: { pid: number; startTime: string };
  };
  versionWarning?: string;
  applied?: string;
  commit?: string | null;
}
