import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WsTicketStore } from '../src/ws-ticket.js';

test('ws tickets are single use and expire', () => {
  let now = 1_000;
  const store = new WsTicketStore(10_000, () => now);
  const first = store.issue();
  assert.match(first.ticket, /^[0-9a-f]{48}$/);
  assert.equal(first.expiresAt, 11_000);
  assert.equal(store.consume(first.ticket), true);
  assert.equal(store.consume(first.ticket), false);

  const expired = store.issue();
  now = expired.expiresAt;
  assert.equal(store.consume(expired.ticket), false);
});

test('ws tickets reject malformed and unknown values without consuming another ticket', () => {
  const store = new WsTicketStore();
  const ticket = store.issue();
  assert.equal(store.consume('not-a-ticket'), false);
  assert.equal(store.consume(''), false);
  assert.equal(store.consume(undefined), false);
  assert.equal(store.consume(ticket.ticket), true);
});
