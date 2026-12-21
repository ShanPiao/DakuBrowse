import { randomBytes } from 'node:crypto';

export interface IssuedWsTicket {
  ticket: string;
  expiresAt: number;
}

/** Short-lived, one-use tickets for WebSocket and SSE handshakes. */
export class WsTicketStore {
  private readonly tickets = new Map<string, number>();

  constructor(
    private readonly ttlMs = 10_000,
    private readonly now: () => number = Date.now
  ) {
    if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 60_000) throw new Error('Invalid ticket TTL');
  }

  issue(): IssuedWsTicket {
    this.prune();
    const ticket = randomBytes(24).toString('hex');
    const expiresAt = this.now() + this.ttlMs;
    this.tickets.set(ticket, expiresAt);
    return { ticket, expiresAt };
  }

  /** A ticket is removed before its expiry is checked, so it can never be reused. */
  consume(ticket: string | null | undefined): boolean {
    if (typeof ticket !== 'string' || !/^[0-9a-f]{48}$/.test(ticket)) return false;
    const expiresAt = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    return expiresAt !== undefined && this.now() < expiresAt;
  }

  private prune(): void {
    const now = this.now();
    for (const [ticket, expiresAt] of this.tickets) {
      if (now >= expiresAt) this.tickets.delete(ticket);
    }
  }
}
