export const NODE_W: number;
export const NODE_BASE_H: number;
export const TITLE_LINE_HEIGHT: number;
export function wrapLines(text: string, chars?: number, maxLines?: number): string[];
export function extractModulePrefix(path: string): string;
export function computeCollisions(changes: { id: string; status: string; likely_scope?: string[] }[]): { file: string; changes: unknown[] }[];
export function isNegativeFinding(f: { kind: string; feedback?: unknown }): boolean;
export function classifyOverlapCoordination(
  aId: string,
  bId: string,
  freshRelations: { from_change_id: string; to_change_id: string; relation: string; status?: string }[],
  openDecisionPairs: Set<string>,
): 'uncoordinated' | 'waiting_reply' | 'coordinated' | 'reused';

export interface BoardStage {
  id: string;
  phase: string;
  subtask_id: string;
  step_id: string;
  run_epoch: number;
  relation: 'start' | 'sequence' | 'repair';
  attempts: number;
  failures: number;
  retries: number;
  participants: { provider_id: string; model: string }[];
  last_verified_model: string | null;
  executor: 'model' | 'local';
  result: string;
}

export interface GraphNode {
  stages?: BoardStage[];
  id: string;
  entityId: string;
  kind: 'goal' | 'work' | 'hub' | 'pitfall';
  tone: string;
  dashed: boolean;
  hasOverlap?: boolean;
  hasCoordinatedOverlap?: boolean;
  headerLeft: string;
  headerRight: string;
  label: string;
  footer: string;
  lines: string[];
  ref: unknown;
}

export interface PlacedNode extends GraphNode {
  col: number;
  x: number;
  y: number;
  height: number;
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: string;
  label: string;
  aggregated?: boolean;
  coordState?: 'uncoordinated' | 'waiting_reply' | 'coordinated' | 'reused';
  deescalated?: boolean;
  files?: string[];
  status?: string;
}

export interface PlacedEdge extends GraphEdge {
  x1: number;
  y1: number;
  c1x: number;
  c1y: number;
  c2x: number;
  c2y: number;
  x2: number;
  y2: number;
  labelX: number;
  labelY: number;
  path: string;
}

export function modelLabel(record?: { model_name?: string | null }): string;
export function boardModels(change: { model_name?: string | null; orchestration?: { participants?: { model: string }[] } }): string[];
export function modelColor(provider: string, name: string): string;
export interface BuildGraphOptions {
  filterModel?: string;
  filterMember?: string;
  filterModule?: string;
  selectedNodeId?: string | null;
}

export function buildCollaborationGraph(
  atlas: unknown,
  findings?: unknown[],
  options?: BuildGraphOptions,
): {
  nodes: GraphNode[];
  edges: GraphEdge[];
  collisions: { file: string; changes: unknown[] }[];
  fileStats: unknown[];
  changeById: Map<string, unknown>;
};

export function layoutCollaborationGraph(graph: { nodes: GraphNode[]; edges: GraphEdge[] }): {
  placed: PlacedNode[];
  edges: PlacedEdge[];
  width: number;
  height: number;
  nodeW: number;
};

export function fitGraph(graph: { width: number; height: number }, width: number, height: number): {
  zoom: number;
  tx: number;
  ty: number;
};
