/**
 * When to read again. While an open pull request is watched, a read
 * follows the last one after a minute, half as long again each time
 * nothing changed, up to five minutes. A change, a heard command or the
 * Refresh action reads at once and starts again from a minute. A
 * rate-limited host is left out of the reads until its limit lifts, and a
 * read follows then even when nothing else is watched. A read may say how
 * long the wait may be at most, which a pull request a session watches
 * does. With nothing open to watch and no host waiting, no timer runs at
 * all.
 */

/** Time, as the schedule sees it; a test hands it one it moves itself. */
export interface Clock {
  now(): number;
  /** Calls `fn` after `ms`, and answers with what cancels it. */
  after(ms: number, fn: () => void): () => void;
}

/** The clock of the world, whose timers never keep the process alive. */
export const clock: Clock = {
  now: () => Date.now(),
  after(ms, fn) {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

/** What a read found, as the schedule needs it. */
export interface Outcome {
  /** Whether an open pull request is watched. */
  watching: boolean;
  /** Whether anything shown changed. */
  changed: boolean;
  /** When the first rate-limited host may be read again, in milliseconds
      since the epoch, or null when none is waiting. */
  wake: number | null;
  /** The longest the next read may wait, or null for no bound. */
  most?: number | null;
}

export const BASE_MS = 60_000;
export const MAX_MS = 5 * 60_000;
export const GROWTH = 1.5;

/** Reads on a timer, and at once when asked, one read at a time. */
export class Schedule {
  readonly #clock: Clock;
  readonly #read: () => Promise<Outcome>;
  #delay = BASE_MS;
  #cancel: (() => void) | null = null;
  #running: Promise<void> | null = null;
  #again = false;
  #stopped = false;
  /** When the next read is due, or null when none is. */
  next: number | null = null;

  constructor(clock: Clock, read: () => Promise<Outcome>) {
    this.#clock = clock;
    this.#read = read;
  }

  /** Reads at once and starts the waits again from a minute. A read
      already running is followed by one more. */
  now(): Promise<void> {
    if (this.#stopped) return this.settled();
    this.#delay = BASE_MS;
    this.#stop();
    if (this.#running !== null) {
      this.#again = true;
      return this.#running;
    }
    this.#running = this.#loop().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  /** Stops for good: a read already running finishes, and nothing is read
      after it. */
  stop(): void {
    this.#stopped = true;
    this.#stop();
  }

  /** Resolves once a read already running is done. */
  async settled(): Promise<void> {
    await this.#running;
  }

  async #loop(): Promise<void> {
    let outcome: Outcome;
    do {
      this.#again = false;
      try {
        outcome = await this.#read();
      } catch {
        outcome = { watching: true, changed: false, wake: null };
      }
    } while (this.#again && !this.#stopped);
    if (!this.#stopped) this.#plan(outcome);
  }

  #plan(outcome: Outcome): void {
    const now = this.#clock.now();
    const wake = outcome.wake === null ? null : Math.max(outcome.wake - now, 0);
    let wait: number;
    if (outcome.watching) {
      if (outcome.changed) this.#delay = BASE_MS;
      wait = this.#delay;
      this.#delay = Math.min(this.#delay * GROWTH, MAX_MS);
      if (outcome.most != null) wait = Math.min(wait, outcome.most);
      if (wake !== null) wait = Math.min(wait, wake);
    } else {
      this.#delay = BASE_MS;
      if (wake === null) return;
      wait = wake;
    }
    this.next = now + wait;
    this.#cancel = this.#clock.after(wait, () => {
      this.#cancel = null;
      this.next = null;
      if (this.#running !== null) return;
      this.#running = this.#loop().finally(() => {
        this.#running = null;
      });
    });
  }

  #stop(): void {
    this.#cancel?.();
    this.#cancel = null;
    this.next = null;
  }
}
