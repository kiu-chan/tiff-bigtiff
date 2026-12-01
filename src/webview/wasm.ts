/**
 * Requests for the decoders' WebAssembly. The viewer's worker asks the page,
 * which fetches it; decoder threads ask the worker.
 */
import { WASM_FORMATS, type WasmName } from '../shared/protocol';

interface Waiter {
  resolve: (data: ArrayBuffer) => void;
  reject: (error: Error) => void;
}

/**
 * Asks for a module once while it is awaited, and hands the answer to all who
 * wait for it. With `keep`, the module is kept for later requests too (and
 * asked again only if loading it failed).
 */
export class WasmRequests {
  private readonly waiters = new Map<WasmName, Waiter[]>();
  private readonly kept = new Map<WasmName, Promise<ArrayBuffer>>();

  constructor(
    private readonly ask: (name: WasmName) => void,
    private readonly keep: boolean,
  ) {}

  get(name: WasmName): Promise<ArrayBuffer> {
    const kept = this.kept.get(name);
    if (kept) return kept;
    const pending = new Promise<ArrayBuffer>((resolve, reject) => {
      const waiters = this.waiters.get(name) ?? [];
      waiters.push({ resolve, reject });
      this.waiters.set(name, waiters);
      if (waiters.length === 1) this.ask(name);
    });
    if (this.keep) {
      this.kept.set(name, pending);
      pending.catch(() => {
        if (this.kept.get(name) === pending) this.kept.delete(name);
      });
    }
    return pending;
  }

  /** The module, or null and why it could not be loaded. */
  answer(name: WasmName, data: ArrayBuffer | null, message?: string): void {
    const waiters = this.waiters.get(name) ?? [];
    this.waiters.delete(name);
    for (const waiter of waiters) {
      if (data) waiter.resolve(data);
      else waiter.reject(new Error(message ?? `The ${WASM_FORMATS[name]} decoder could not be loaded.`));
    }
  }
}
