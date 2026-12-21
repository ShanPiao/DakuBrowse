import type { BrowserInstance } from './index.js';
import { PolicyBlockedError, type PolicyBlockedEvent } from './security/policy.js';
import type { Handoff, HandoffManager } from './service/handoff.js';

export type SkillAction = 'click' | 'type' | 'scroll' | 'key';

export interface SkillStep {
  op: 'navigate' | 'act';
  url?: string;
  action?: SkillAction;
  selector?: string;
  textTemplate?: string;
  key?: string;
  deltaX?: number;
  deltaY?: number;
}

export interface SkillSpec {
  schema: 1;
  name: string;
  exportedAt: string;
  sourceTaskId: string;
  variables: string[];
  steps: SkillStep[];
}

export interface ReplayRequest {
  skill: SkillSpec;
  variables?: Record<string, string>;
  startFromStep?: number;
  stepTimeoutMs?: number;
  totalTimeoutMs?: number;
  externalTaskId?: string;
  externalNodeId?: string;
}

export type ReplayResult =
  | { ok: true; status: 'completed'; completedSteps: number; totalSteps: number }
  | {
      ok: false; status: 'failed'; completedSteps: number; failedAtStep: number;
      step: SkillStep; error: string;
      distilledState?: Record<string, unknown>; screenshot?: string;
    };

export class SkillReplayError extends Error {
  constructor(readonly statusCode: number, readonly body: Record<string, unknown>) {
    super(String(body.error ?? 'Skill replay failed'));
    this.name = 'SkillReplayError';
  }
}

export interface ReplayContext {
  handoffs: Pick<HandoffManager, 'isPending' | 'pendingFor' | 'request'>;
  activity: { touch(id: string): void };
}

const sensitiveQuery = /^(?:token|key|secret|password|passwd|auth|code|session|sig|signature|api[_-]?key)$/i;

/** Keep a replayable URL while removing credentials and sensitive query values. */
export function sanitizeUrlForSkill(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { return ''; }
  url.username = '';
  url.password = '';
  const query: string[] = [];
  for (const [name, value] of url.searchParams) {
    query.push(`${encodeURIComponent(name)}=${sensitiveQuery.test(name) ? `{{${name}}}` : encodeURIComponent(value)}`);
  }
  return `${url.origin}${url.pathname}${query.length ? '?' + query.join('&') : ''}${url.hash}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function collectVariables(step: SkillStep, into: Set<string>): void {
  for (const value of [step.url, step.textTemplate]) {
    if (typeof value !== 'string') continue;
    for (const match of value.matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g)) into.add(match[1]);
  }
}

function validateName(value: string | undefined, fallback: string): string {
  const name = (value ?? fallback).trim();
  if (!name || name.length > 160) throw new SkillReplayError(400, { error: 'INVALID_SKILL_NAME' });
  return name;
}

/** Distill replayable, secret-free steps from successful Flight Recorder events. */
export function exportSkillFromEvents(
  events: Array<Record<string, unknown>>,
  options: { externalTaskId: string; name?: string }
): SkillSpec {
  if (typeof options.externalTaskId !== 'string' || !options.externalTaskId) {
    throw new SkillReplayError(400, { error: 'externalTaskId is required' });
  }
  const selected = events
    .filter(event => event.externalTaskId === options.externalTaskId)
    .filter(event => typeof event.status === 'number' && event.status >= 200 && event.status < 300)
    .filter(event => ['browser_navigate', 'browser_act', 'persona_act'].includes(String(event.action)))
    .sort((left, right) => String(left.at ?? '').localeCompare(String(right.at ?? '')));
  const steps: SkillStep[] = [];
  const variables = new Set<string>();
  let inputIndex = 0;
  for (const event of selected) {
    if (steps.length >= 50) throw new SkillReplayError(400, { error: 'SKILL_TOO_LONG', maxSteps: 50 });
    if (event.action === 'browser_navigate') {
      const url = typeof event.target === 'string' ? sanitizeUrlForSkill(event.target) : '';
      if (!url) continue;
      const step: SkillStep = { op: 'navigate', url };
      collectVariables(step, variables);
      steps.push(step);
      continue;
    }
    const input = asRecord(event.input);
    const action = input?.action;
    if (!input || !['click', 'type', 'scroll', 'key'].includes(String(action))) continue;
    const step: SkillStep = { op: 'act', action: action as SkillAction };
    if (typeof input.selector === 'string' && input.selector.length <= 256) step.selector = input.selector;
    if (action === 'type') {
      if (input.isPassword === true) continue;
      const name = `input_${++inputIndex}`;
      step.textTemplate = `{{${name}}}`;
      variables.add(name);
    } else if (action === 'key' && typeof input.key === 'string') {
      step.key = input.key;
    } else if (action === 'scroll') {
      if (typeof input.deltaX === 'number') step.deltaX = input.deltaX;
      if (typeof input.deltaY === 'number') step.deltaY = input.deltaY;
    }
    collectVariables(step, variables);
    steps.push(step);
  }
  if (!steps.length) throw new SkillReplayError(400, { error: 'NO_REPLAYABLE_EVENTS' });
  return {
    schema: 1,
    name: validateName(options.name, `skill-${options.externalTaskId}`),
    exportedAt: new Date().toISOString(),
    sourceTaskId: options.externalTaskId,
    variables: [...variables],
    steps
  };
}

function interpolate(template: string, variables: Record<string, string>): string {
  return template.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (_match, name: string) => variables[name] ?? '');
}

function validateRequest(request: ReplayRequest): {
  start: number; stepTimeoutMs: number; totalTimeoutMs: number; variables: Record<string, string>;
} {
  const skill = request?.skill;
  if (!skill || skill.schema !== 1 || !Array.isArray(skill.steps) || skill.steps.length < 1 || skill.steps.length > 50) {
    throw new SkillReplayError(400, { error: 'INVALID_SKILL_SCHEMA' });
  }
  const start = request.startFromStep ?? 0;
  if (!Number.isInteger(start) || start < 0 || start > skill.steps.length) {
    throw new SkillReplayError(400, { error: 'INVALID_START_STEP' });
  }
  const stepTimeoutMs = request.stepTimeoutMs ?? 10_000;
  const totalTimeoutMs = request.totalTimeoutMs ?? 120_000;
  if (!Number.isInteger(stepTimeoutMs) || stepTimeoutMs < 1_000 || stepTimeoutMs > 30_000) {
    throw new SkillReplayError(400, { error: 'INVALID_STEP_TIMEOUT' });
  }
  if (!Number.isInteger(totalTimeoutMs) || totalTimeoutMs < 5_000 || totalTimeoutMs > 120_000) {
    throw new SkillReplayError(400, { error: 'INVALID_TOTAL_TIMEOUT' });
  }
  const rawVariables = request.variables ?? {};
  if (!rawVariables || typeof rawVariables !== 'object' || Array.isArray(rawVariables) ||
      Object.values(rawVariables).some(value => typeof value !== 'string')) {
    throw new SkillReplayError(400, { error: 'INVALID_SKILL_VARIABLES' });
  }
  const required = new Set<string>();
  for (const step of skill.steps) {
    if (step.op !== 'navigate' && step.op !== 'act') throw new SkillReplayError(400, { error: 'INVALID_SKILL_STEP' });
    collectVariables(step, required);
  }
  const missing = [...required].filter(name => typeof rawVariables[name] !== 'string');
  if (missing.length) throw new SkillReplayError(400, { error: 'MISSING_SKILL_VARIABLE', missing });
  return { start, stepTimeoutMs, totalTimeoutMs, variables: rawVariables as Record<string, string> };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

function actInput(step: SkillStep, variables: Record<string, string>): Parameters<BrowserInstance['act']>[0] {
  const action = step.action;
  if (!action) throw new SkillReplayError(400, { error: 'INVALID_SKILL_STEP' });
  const input = {
    action,
    ...(step.selector ? { selector: step.selector } : {}),
    ...(action === 'key' && step.key ? { key: step.key } : {}),
    ...(action === 'scroll' && typeof step.deltaY === 'number' ? { deltaY: step.deltaY } : {}),
    ...(action === 'type' ? { text: interpolate(step.textTemplate ?? '', variables) } : {})
  };
  return input as Parameters<BrowserInstance['act']>[0];
}

async function failedResult(
  instance: BrowserInstance, step: SkillStep, failedAtStep: number, completedSteps: number, error: unknown
): Promise<ReplayResult> {
  let distilledState: Record<string, unknown> | undefined;
  let screenshot: string | undefined;
  try {
    const state = await instance.distilledState({ includeScreenshot: true });
    const { screenshot: image, ...rest } = state;
    distilledState = rest as unknown as Record<string, unknown>;
    screenshot = image;
  } catch { /* best-effort evidence */ }
  return {
    ok: false, status: 'failed', completedSteps, failedAtStep, step: { ...step },
    error: error instanceof Error ? error.message : String(error),
    ...(distilledState ? { distilledState } : {}), ...(screenshot ? { screenshot } : {})
  };
}

/** Replay validated steps through the same BrowserInstance policy and handoff gates. */
export async function replaySkill(
  ctx: ReplayContext, instance: BrowserInstance, request: ReplayRequest
): Promise<ReplayResult> {
  const { start, stepTimeoutMs, totalTimeoutMs, variables } = validateRequest(request);
  const deadline = Date.now() + totalTimeoutMs;
  const steps = request.skill.steps;
  let completed = 0;
  for (let index = start; index < steps.length; index++) {
    const step = steps[index];
    if (ctx.handoffs.isPending(instance.id)) {
      throw new SkillReplayError(423, {
        error: 'HUMAN_HANDOFF_ACTIVE', status: 'handoff_required', pausedAtStep: index,
        handoff: ctx.handoffs.pendingFor(instance.id)
      });
    }
    if (Date.now() > deadline) return await failedResult(instance, step, index, completed, new Error('Replay total timeout'));
    ctx.activity.touch(instance.id);
    try {
      if (step.op === 'navigate') {
        if (!step.url) throw new SkillReplayError(400, { error: 'INVALID_SKILL_STEP' });
        await withTimeout(instance.goto(interpolate(step.url, variables)), stepTimeoutMs, 'navigate');
      } else {
        const input = actInput(step, variables);
        const reason = await instance.handoffRequiredFor(input);
        if (reason) {
          const handoff: Handoff = ctx.handoffs.request(instance.id, {
            reason,
            ...(request.externalTaskId ? { externalTaskId: request.externalTaskId } : {}),
            ...(request.externalNodeId ? { externalNodeId: request.externalNodeId } : {})
          });
          throw new SkillReplayError(423, {
            error: 'HUMAN_HANDOFF_ACTIVE', status: 'handoff_required', pausedAtStep: index, handoff
          });
        }
        await withTimeout(instance.act(input), stepTimeoutMs, 'action');
      }
      completed++;
    } catch (error) {
      if (error instanceof PolicyBlockedError) {
        throw new SkillReplayError(403, {
          error: 'POLICY_BLOCKED', rule: error.rule, target: error.target, failedAtStep: index
        });
      }
      if (error instanceof SkillReplayError) throw error;
      return await failedResult(instance, step, index, completed, error);
    }
  }
  return { ok: true, status: 'completed', completedSteps: completed, totalSteps: steps.length };
}
