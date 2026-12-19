export type BridgeCapabilities = {
  stdio_bridge: true;
  durable_summary_outbox: true;
  runtime_fencing: true;
  native_turn_hooks: false;
  native_user_message_hooks: false;
  native_interrupt_hooks: false;
};

export const BRIDGE_CAPABILITIES: BridgeCapabilities = {
  stdio_bridge: true,
  durable_summary_outbox: true,
  runtime_fencing: true,
  native_turn_hooks: false,
  native_user_message_hooks: false,
  native_interrupt_hooks: false,
};

export class BridgeLifecycle {
  private lastActivityMs: number;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(
    private options: {
      inactivityTimeoutMs: number;
      heartbeatMs: number;
      now?: () => number;
      onTick: () => Promise<void>;
      onIdleRelease: () => Promise<void>;
      onClose: () => Promise<void>;
      onDiagnostic?: (msg: string) => void;
    },
  ) {
    this.lastActivityMs = (options.now ?? Date.now)();
  }

  touch(): void {
    this.lastActivityMs = (this.options.now ?? Date.now)();
  }

  isIdle(): boolean {
    const now = (this.options.now ?? Date.now)();
    return now - this.lastActivityMs >= this.options.inactivityTimeoutMs;
  }

  modelState(): 'running' | 'waiting' {
    return this.isIdle() ? 'waiting' : 'running';
  }

  start(): void {
    if (this.heartbeatTimer || this.closed) return;
    let ticking = false;
    this.heartbeatTimer = setInterval(() => {
      if (ticking || this.closed) return;
      ticking = true;
      void (async () => {
        try {
          if (this.isIdle()) {
            await this.options.onIdleRelease();
          }
          await this.options.onTick();
        } catch (error) {
          this.options.onDiagnostic?.(`lifecycle tick error: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          ticking = false;
        }
      })();
    }, this.options.heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    try {
      await this.options.onClose();
    } catch (error) {
      this.options.onDiagnostic?.(`shutdown error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
