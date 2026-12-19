export const NODE_W: number;
export const NODE_BASE_H: number;
export const TITLE_LINE_HEIGHT: number;
export function wrapLines(text: string, chars?: number, maxLines?: number): string[];
export function computeCollisions(changes: { id: string; status: string; likely_scope?: string[] }[]): { file: string; changes: unknown[] }[];
export function isNegativeFinding(f: { kind: string; feedback?: unknown }): boolean;
export interface PlacedNode {
  id: string;
  entityId: string;
  kind: 'goal' | 'work' | 'pitfall';
  col: number;
  x: number;
  y: number;
  height: number;
  label: string;
}
export interface PlacedEdge {
  id: string;
  from: string;
  to: string;
  kind: string;
  label: string;
  path: string;
}
export function buildCollaborationGraph(atlas: unknown, findings?: unknown[]): { nodes: unknown[]; edges: unknown[]; collisions: unknown[] };
export function layoutCollaborationGraph(graph: { nodes: unknown[]; edges: unknown[] }): {
  placed: PlacedNode[];
  edges: PlacedEdge[];
  width: number;
  height: number;
  nodeW: number;
};
