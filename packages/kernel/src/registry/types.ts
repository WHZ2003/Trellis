import type { Owns } from '../core/types.js';

export type { Owns } from '../core/types.js';
export const NO_OWNS: Owns = Object.freeze({ paths: [], interfaces: [] }) as Owns;

/** A2A Agent Card shapes (field names follow the A2A spec); the card never names a vendor or model. */
export interface AgentSkill { id: string; name: string; description: string; tags: string[] }
export interface AgentCard { name: string; description: string; version: string; skills: AgentSkill[] }
export type A2AState = 'submitted' | 'working' | 'input-required' | 'completed' | 'failed' | 'canceled';
export interface StatusRecord { nodeId: string; state: A2AState; heartbeatAt: string | null; leaseUntil: string | null; lost: boolean }
export interface Lease { id: number; taskId: string; nodeId: string; kind: 'path' | 'interface'; pattern: string;
  grantedAt: string; releasedAt: string | null }
export interface Overlap { nodeA: string; nodeB: string; kind: 'path' | 'interface'; patternA: string; patternB: string; createdAt: string }
export interface LookupHit { nodeId: string; key: string; card: AgentCard; status: StatusRecord;
  match: 'key' | 'interface' | 'path' | 'words'; score: number }
