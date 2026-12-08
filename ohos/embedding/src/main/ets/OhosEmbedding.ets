// Session mechanism layer, mirroring android/src/Embedding.kt's Delivery and
// android/src/UpdateCursor.kt's authenticated cursor. Owns per-session snapshot
// deliveries and pull-based `next` waiters; the ArkWeb session feeds snapshots
// through receiveSnapshot() and the controller consumes them through next().

export interface SessionSnapshot {
  tree: Object;
  version: number;
  fault: string;
}

export interface SessionUpdate {
  snapshot: SessionSnapshot;
  cursor: string;
}

export interface SessionResult {
  id: string;
  trace: string;
}

// Authenticated session-local revision cursor: constant retained space, no
// expiry of issued cursors, forgery rejected as INVALID_CURSOR.
export class UpdateCursor {
  private secret: string;

  constructor(secret: string) {
    this.secret = secret;
  }

  issue(revision: number): string {
    const text = revision.toString();
    return text + '.' + this.signature(text);
  }

  revision(cursor: string, current: number): number {
    if (cursor.length === 0 || cursor.length > 85) throw new Error('INVALID_CURSOR');
    const parts = cursor.split('.');
    if (parts.length !== 2 || parts[0].length === 0 || parts[1].length === 0) throw new Error('INVALID_CURSOR');
    const value = Number(parts[0]);
    if (!Number.isSafeInteger(value) || value < 0 || value > current || parts[0] !== value.toString() ||
      this.signature(parts[0]) !== parts[1]) throw new Error('INVALID_CURSOR');
    return value;
  }

  private signature(text: string): string {
    // Synchronous FNV-1a 32-bit keyed by the session secret (no async crypto
    // dependency in this layer; the authoritative boundary is public-protocol.js).
    let hash = 2166136261;
    hash = this.fold(hash, this.secret);
    hash = this.fold(hash, text);
    return (hash >>> 0).toString(16);
  }

  private fold(hash: number, text: string): number {
    let h = hash;
    for (let i = 0; i < text.length; i++) {
      h = h ^ text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h;
  }
}

class DeliveryWaiter {
  revision: number;
  resolve: (value: SessionUpdate) => void;
  reject: (error: Error) => void;

  constructor(revision: number, resolve: (value: SessionUpdate) => void, reject: (error: Error) => void) {
    this.revision = revision;
    this.resolve = resolve;
    this.reject = reject;
  }
}

export class Delivery {
  snapshot: SessionSnapshot | null = null;
  revision: number = 0;
  cursor: string = '';
  private cursors: UpdateCursor;
  private waiters: DeliveryWaiter[] = [];
  private failed: boolean = false;
  private failureMessage: string = '';

  constructor(secret: string) {
    this.cursors = new UpdateCursor(secret);
  }

  // A produced snapshot (including one carrying a DEAL-level fault) advances
  // the revision and completes every waiter still behind it.
  deliver(snapshot: SessionSnapshot): void {
    this.snapshot = snapshot;
    this.revision = this.revision + 1;
    this.cursor = this.cursors.issue(this.revision);
    const ready: DeliveryWaiter[] = [];
    const pending: DeliveryWaiter[] = [];
    for (const waiter of this.waiters) {
      if (waiter.revision < this.revision) ready.push(waiter);
      else pending.push(waiter);
    }
    this.waiters = pending;
    for (const waiter of ready) waiter.resolve(this.update());
  }

  update(): SessionUpdate {
    return { snapshot: this.snapshot!, cursor: this.cursor };
  }

  // Pull the next snapshot: immediate if a newer revision already exists,
  // otherwise wait for the next produced snapshot. A delivery with no snapshot
  // yet (revision 0) always waits, so the initial next() blocks until the first
  // snapshot arrives. Always returns a promise — invalid cursors surface as a
  // rejection, never a synchronous throw.
  nextAsync(cursor: string): Promise<SessionUpdate> {
    let revision: number;
    try {
      revision = cursor.length === 0 ? -1 : this.cursors.revision(cursor, this.revision);
    } catch (error) {
      return Promise.reject(error);
    }
    if (this.failed) return Promise.reject(new Error(this.failureMessage));
    if (this.snapshot !== null && revision < this.revision) return Promise.resolve(this.update());
    return new Promise<SessionUpdate>((resolve: (value: SessionUpdate) => void, reject: (error: Error) => void) => {
      this.waiters.push(new DeliveryWaiter(revision, resolve, reject));
    });
  }

  // Transport/session closure: pending waiters fail; the delivery stays inert.
  close(reason: string): void {
    this.failed = true;
    this.failureMessage = reason;
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter.reject(new Error(reason));
  }
}

export class OhosEmbedding {
  private sessions: Map<string, Delivery> = new Map();
  private sequence: number = 0;
  private secret: string;

  constructor(secret: string) {
    this.secret = secret;
  }

  run(experienceId: string): SessionResult {
    const sessionId = 's' + (++this.sequence).toString();
    this.sessions.set(sessionId, new Delivery(this.secret));
    return { id: sessionId, trace: 'trace-' + sessionId };
  }

  receiveSnapshot(sessionId: string, snapshot: SessionSnapshot): void {
    const delivery = this.sessions.get(sessionId);
    if (delivery === undefined) throw new Error('INVALID_HANDLE');
    delivery.deliver(snapshot);
  }

  next(sessionId: string, cursor: string): Promise<SessionUpdate> {
    const delivery = this.sessions.get(sessionId);
    if (delivery === undefined) return Promise.reject(new Error('INVALID_HANDLE'));
    return delivery.nextAsync(cursor);
  }

  close(sessionId: string): void {
    const delivery = this.sessions.get(sessionId);
    if (delivery !== undefined) {
      delivery.close('CLOSED');
      this.sessions.delete(sessionId);
    }
  }
}
