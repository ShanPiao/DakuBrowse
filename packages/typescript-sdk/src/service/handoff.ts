import { randomBytes } from 'node:crypto';
import type { FlightEvent } from '../flight-recorder.js';
import type { InstanceActivityTracker } from '../resources.js';

export type HandoffStatus = 'pending' | 'resumed' | 'aborted' | 'timed_out';
export type HandoffDecision = 'resume' | 'abort';

export interface Handoff {
  handoffId: string;
  instanceId: string;
  status: HandoffStatus;
  reason: string;
  createdAt: string;
  expiresAt: string;
  timeoutMs: number;
  note?: string;
  resolvedAt?: string;
  externalTaskId?: string;
  externalNodeId?: string;
}

export interface HandoffRequest {
  reason: string;
  timeoutMs?: number;
  externalTaskId?: string;
  externalNodeId?: string;
}

export interface HandoffEvent {
  action: 'human_handoff_requested' | 'human_handoff_resolved';
  handoff: Handoff;
  decision?: HandoffDecision;
}

export class HandoffConflictError extends Error {
  readonly statusCode = 409;
  constructor(message: string) { super(message); this.name = 'HandoffConflictError'; }
}

export class HandoffNotFoundError extends Error {
  readonly statusCode = 404;
  constructor(message: string) { super(message); this.name = 'HandoffNotFoundError'; }
}

export class HandoffValidationError extends Error {
  readonly statusCode = 400;
  constructor(message: string) { super(message); this.name = 'HandoffValidationError'; }
}

export interface HandoffManagerOptions {
  activity: InstanceActivityTracker;
  onEvent: (event: HandoffEvent) => void;
  now?: () => number;
}

/** Per-instance, single-active human takeover gate. */
export class HandoffManager {
  private readonly latest = new Map<string, Handoff>();
  private readonly pending = new Map<string, Handoff>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly now: () => number;

  constructor(private readonly options: HandoffManagerOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  request(instanceId: string, input: HandoffRequest): Handoff {
    if (this.pending.has(instanceId)) throw new HandoffConflictError('A human handoff is already pending for this instance');
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason || reason.length > 1000) throw new HandoffValidationError('reason must be 1..1000 characters');
    const timeoutMs = input.timeoutMs ?? 300_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 5_000 || timeoutMs > 1_800_000) {
      throw new HandoffValidationError('timeoutMs must be 5000..1800000');
    }
    const createdAt = new Date(this.now()).toISOString();
    const handoff: Handoff = {
      handoffId: 'hoff_' + randomBytes(8).toString('hex'), instanceId, status: 'pending', reason,
      createdAt, expiresAt: new Date(this.now() + timeoutMs).toISOString(), timeoutMs,
      ...(input.externalTaskId ? { externalTaskId: input.externalTaskId } : {}),
      ...(input.externalNodeId ? { externalNodeId: input.externalNodeId } : {})
    };
    this.pending.set(instanceId, handoff);
    this.latest.set(instanceId, handoff);
    this.options.activity.beginStream(instanceId, 'handoff');
    const timer = setTimeout(() => {
      const current = this.pending.get(instanceId);
      if (!current || current.handoffId !== handoff.handoffId) return;
      this.finish(instanceId, current, 'timed_out', 'timeout');
    }, timeoutMs);
    timer.unref?.();
    this.timers.set(handoff.handoffId, timer);
    this.options.onEvent({ action: 'human_handoff_requested', handoff: { ...handoff } });
    return { ...handoff };
  }

  get(instanceId: string): Handoff | null {
    const handoff = this.latest.get(instanceId);
    return handoff ? { ...handoff } : null;
  }

  pendingFor(instanceId: string): Handoff | null {
    const handoff = this.pending.get(instanceId);
    return handoff ? { ...handoff } : null;
  }

  isPending(instanceId: string): boolean { return this.pending.has(instanceId); }

  listPending(): Handoff[] {
    return [...this.pending.values()].map(handoff => ({ ...handoff }));
  }

  resolve(instanceId: string, handoffId: string, decision: HandoffDecision, note?: string): Handoff {
    if (decision !== 'resume' && decision !== 'abort') throw new HandoffValidationError('decision must be resume or abort');
    if (note !== undefined && (typeof note !== 'string' || note.length > 2000)) {
      throw new HandoffValidationError('note must be at most 2000 characters');
    }
    const current = this.pending.get(instanceId);
    if (!current || current.handoffId !== handoffId) throw new HandoffNotFoundError('No pending handoff with this id');
    return this.finish(instanceId, current, decision === 'resume' ? 'resumed' : 'aborted', note, decision);
  }

  abortInstance(instanceId: string, note = 'instance stopped'): void {
    const current = this.pending.get(instanceId);
    if (current) this.finish(instanceId, current, 'aborted', note, 'abort');
  }

  shutdown(): void {
    for (const instanceId of [...this.pending.keys()]) this.abortInstance(instanceId, 'manager shutting down');
  }

  private finish(instanceId: string, handoff: Handoff, status: HandoffStatus, note?: string, decision?: HandoffDecision): Handoff {
    const timer = this.timers.get(handoff.handoffId);
    if (timer) clearTimeout(timer);
    this.timers.delete(handoff.handoffId);
    this.pending.delete(instanceId);
    this.options.activity.endStream(instanceId, 'handoff');
    const resolved: Handoff = {
      ...handoff, status, resolvedAt: new Date(this.now()).toISOString(),
      ...(note !== undefined ? { note } : {})
    };
    this.latest.set(instanceId, resolved);
    this.options.onEvent({
      action: 'human_handoff_resolved', handoff: { ...resolved },
      ...(decision ? { decision } : {})
    });
    return { ...resolved };
  }
}

export function handoffFlightEvent(event: HandoffEvent): FlightEvent {
  const handoff = event.handoff;
  return {
    action: event.action,
    route: `/v1/instances/${handoff.instanceId}/handoff`,
    instanceId: handoff.instanceId,
    status: event.action === 'human_handoff_requested' ? 201 : 200,
    ...(handoff.externalTaskId ? { externalTaskId: handoff.externalTaskId } : {}),
    ...(handoff.externalNodeId ? { externalNodeId: handoff.externalNodeId } : {}),
    result: {
      handoffId: handoff.handoffId, instanceId: handoff.instanceId, status: handoff.status,
      reason: handoff.reason, expiresAt: handoff.expiresAt, createdAt: handoff.createdAt,
      ...(handoff.resolvedAt ? { resolvedAt: handoff.resolvedAt } : {}),
      ...(handoff.note ? { note: handoff.note } : {}),
      ...(event.decision ? { decision: event.decision } : {})
    }
  };
}
