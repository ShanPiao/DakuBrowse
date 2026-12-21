import test from 'node:test';
import assert from 'node:assert/strict';
import {
  exportSkillFromEvents, replaySkill, sanitizeUrlForSkill, SkillReplayError, type SkillSpec
} from '../src/skill-replay.js';

const events = [
  { at: '2026-01-01T00:00:00Z', externalTaskId: 'task-1', status: 200, action: 'browser_navigate',
    target: 'https://user:pass@example.test/search?token=abc&q=hello' },
  { at: '2026-01-01T00:00:01Z', externalTaskId: 'task-1', status: 200, action: 'browser_act',
    input: { action: 'type', selector: '#q', hasText: true, isPassword: false } },
  { at: '2026-01-01T00:00:02Z', externalTaskId: 'task-1', status: 200, action: 'persona_act',
    input: { action: 'type', selector: '#pw', hasText: true, isPassword: true } },
  { at: '2026-01-01T00:00:03Z', externalTaskId: 'task-1', status: 200, action: 'browser_act',
    input: { action: 'click', selector: '#go' } }
];

test('skill export strips credentials, redacts query values and skips password input', () => {
  const skill = exportSkillFromEvents(events, { externalTaskId: 'task-1', name: 'search' });
  assert.equal(skill.schema, 1);
  assert.equal(skill.name, 'search');
  assert.deepEqual(skill.variables, ['token', 'input_1']);
  assert.equal(skill.steps.length, 3);
  assert.equal(skill.steps[0].url, 'https://example.test/search?token={{token}}&q=hello');
  assert.deepEqual(skill.steps[1], { op: 'act', action: 'type', selector: '#q', textTemplate: '{{input_1}}' });
  assert.deepEqual(skill.steps[2], { op: 'act', action: 'click', selector: '#go' });
  assert.equal(JSON.stringify(skill).includes('abc'), false);
  assert.equal(JSON.stringify(skill).includes('password'), false);
});

test('skill URL sanitizer removes credentials and sensitive query values', () => {
  assert.equal(sanitizeUrlForSkill('https://u:p@example.test/path?api_key=abc&ok=1'),
    'https://example.test/path?api_key={{api_key}}&ok=1');
});

test('replay rejects missing variables before touching the instance', async () => {
  const skill = exportSkillFromEvents(events, { externalTaskId: 'task-1' });
  await assert.rejects(() => replaySkill({
    handoffs: { isPending: () => false, pendingFor: () => null, request: () => { throw new Error('unexpected'); } },
    activity: { touch: () => undefined }
  }, {} as never, { skill, variables: {} }), (error: unknown) =>
    error instanceof SkillReplayError && error.statusCode === 400 &&
    (error.body as { error?: string }).error === 'MISSING_SKILL_VARIABLE');
});

test('skill export rejects more than 50 steps', () => {
  const many = Array.from({ length: 51 }, (_, index) => ({
    at: `2026-01-01T00:00:${String(index).padStart(2, '0')}Z`, externalTaskId: 'task-2',
    status: 200, action: 'browser_act', input: { action: 'click', selector: '#same' }
  }));
  assert.throws(() => exportSkillFromEvents(many, { externalTaskId: 'task-2' }), (error: unknown) =>
    error instanceof SkillReplayError && error.statusCode === 400 &&
    (error.body as { error?: string }).error === 'SKILL_TOO_LONG');
});

test('replay validates schema and bounds without execution', async () => {
  const invalid = { schema: 2, name: 'bad', exportedAt: '', sourceTaskId: '', variables: [], steps: [] } as unknown as SkillSpec;
  await assert.rejects(() => replaySkill({
    handoffs: { isPending: () => false, pendingFor: () => null, request: () => { throw new Error('unexpected'); } },
    activity: { touch: () => undefined }
  }, {} as never, { skill: invalid }), (error: unknown) =>
    error instanceof SkillReplayError && error.statusCode === 400);
});
