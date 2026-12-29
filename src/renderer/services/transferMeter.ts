const WINDOW_MS = 5_000;
const TICK_MS = 500;

interface Clock {
  now(): number;
  every(ms: number, tick: () => void): () => void;
}

const systemClock: Clock = {
  now: () => performance.now(),
  every(ms, tick) {
    const timer = setInterval(tick, ms);
    return () => clearInterval(timer);
  },
};

interface TransferSample {
  transferred: number;
  progress: number;
  speed: number;
}

export class TransferMeter {
  private readonly total: number;
  private readonly clock: Clock;
  private readonly started: number;
  private readonly history: { time: number; bytes: number }[] = [];
  private baseline: number;
  private transferred: number;
  private cancel?: () => void;

  constructor(
    startBytes: number, total: number, onTick: (sample: TransferSample) => void,
    clock: Clock = systemClock,
  ) {
    this.clock = clock;
    this.started = clock.now();
    this.total = Number.isSafeInteger(total) && total > 0 ? total : 0;
    this.transferred = Number.isSafeInteger(startBytes) && startBytes > 0
      ? Math.min(startBytes, this.total) : 0;
    this.baseline = this.transferred;
    this.cancel = clock.every(TICK_MS, () => {
      if (!this.cancel) return;
      const now = clock.now();
      const elapsed = Math.min(now - this.started, WINDOW_MS);
      // 窗口左端取当时已确认的累计字节数，续传前的内容不参与测速。
      let expired = 0;
      while (expired < this.history.length && this.history[expired].time <= now - WINDOW_MS) {
        this.baseline = this.history[expired++].bytes;
      }
      if (expired) this.history.splice(0, expired);
      onTick({
        transferred: this.transferred,
        progress: this.total ? this.transferred / this.total * 100 : 0,
        speed: elapsed > 0 ? (this.transferred - this.baseline) * 1000 / elapsed : 0,
      });
    });
  }

  get bytes(): number {
    return this.transferred;
  }

  update(absoluteBytes: number): void {
    if (!this.cancel || !Number.isSafeInteger(absoluteBytes)) return;
    const bytes = Math.min(absoluteBytes, this.total);
    if (bytes <= this.transferred) return;
    this.transferred = bytes;
    this.history.push({ time: this.clock.now(), bytes });
  }

  stop(): void {
    this.cancel?.();
    this.cancel = undefined;
    this.history.length = 0;
  }
}
