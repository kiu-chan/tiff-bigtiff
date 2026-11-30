/**
 * Decoding on several cores. The viewer's worker (worker.ts) starts decoder
 * threads, workers that run its own script, and sends them compressed blocks
 * (a tile or strip, or the planes of its samples when they are separate) to
 * decode, and to sum for the region they are read for (sumBlock), while it
 * reads the file and adds up what comes back. A thread makes the same decoder
 * as the worker would (createBlockDecoder), and the same sums, so the values are
 * those of doing it all on one thread, only sooner.
 */
import { setJpeg2000Wasm } from './jpeg2000';
import {
  createBlockDecoder,
  sumBlock,
  type BlockDecoder,
  type BlockSums,
  type DecodedBlocks,
  type DecoderSpec,
  type DecodeTask,
  type DecodeThreads,
  type SumRequest,
} from './tiff';

/** Name of the decoder threads, by which the worker script knows what it is to do. */
const THREAD_NAME = 'tiff-decoder';
/** Tasks sent to a thread at a time: one to decode, one to start on as soon as that is done. */
const TASKS_PER_THREAD = 2;
/** Threads are stopped after this long without work, and started again when there is some. */
const IDLE_MS = 30_000;
/** Decoders a thread keeps, one per image (page or level) it decoded blocks of. */
const THREAD_DECODERS = 32;

type ToThread =
  | { type: 'decode'; id: number; key: string; spec: DecoderSpec; buffers: ArrayBuffer[]; reduction: number; sums?: SumRequest }
  /** The JPEG 2000 decoder's WebAssembly, or why it could not be loaded. */
  | { type: 'wasm'; data: ArrayBuffer | null; message?: string };

type FromThread =
  /** The thread has started: it takes blocks from now on. */
  | { type: 'ready' }
  | { type: 'decoded'; id: number; data: ArrayBuffer[]; sums?: BlockSums }
  | { type: 'failed'; id: number; message: string }
  /** Asks for the JPEG 2000 decoder's WebAssembly, the first time a block needs it. */
  | { type: 'wasm' };

/** Whether this worker is a decoder thread, rather than the viewer's worker. */
export function isDecoderThread(): boolean {
  return (self as unknown as { name?: string }).name === THREAD_NAME;
}

// ---------------------------------------------------------------------------
// A decoder thread
// ---------------------------------------------------------------------------

/** Runs this worker as a decoder thread: it decodes (and sums) the blocks it is sent. */
export function serveDecoding(): void {
  const scope = self as unknown as {
    postMessage(message: FromThread, transfer?: Transferable[]): void;
    onmessage: ((event: MessageEvent<ToThread>) => void) | null;
  };
  let wasmWaiters: { resolve: (data: ArrayBuffer) => void; reject: (error: Error) => void }[] = [];
  setJpeg2000Wasm(
    () =>
      new Promise((resolve, reject) => {
        wasmWaiters.push({ resolve, reject });
        if (wasmWaiters.length === 1) scope.postMessage({ type: 'wasm' });
      }),
  );
  const decoders = new Map<string, Promise<BlockDecoder>>();
  const decoderOf = (key: string, spec: DecoderSpec): Promise<BlockDecoder> => {
    const decoder = decoders.get(key) ?? createBlockDecoder(spec);
    decoders.delete(key);
    decoders.set(key, decoder);
    if (decoders.size > THREAD_DECODERS) decoders.delete(decoders.keys().next().value!);
    return decoder;
  };
  scope.onmessage = async ({ data: message }) => {
    if (message.type === 'wasm') {
      const waiters = wasmWaiters;
      wasmWaiters = [];
      for (const waiter of waiters) {
        if (message.data) waiter.resolve(message.data);
        else waiter.reject(new Error(message.message ?? 'The JPEG 2000 decoder could not be loaded.'));
      }
      return;
    }
    const { id, key, spec, buffers, reduction } = message;
    const data: ArrayBuffer[] = [];
    try {
      const decoder = await decoderOf(key, spec);
      for (const buffer of buffers) {
        data.push((await (reduction === 1 ? decoder.decode(buffer) : decoder.decodeScaled(buffer, reduction))) as ArrayBuffer);
      }
    } catch (error) {
      scope.postMessage({ type: 'failed', id, message: error instanceof Error ? error.message : String(error) });
      return;
    }
    let sums: BlockSums | undefined;
    try {
      sums = message.sums && sumBlock(message.sums, data);
    } catch {
      // Left to the worker, which reports what goes wrong.
    }
    const transfer = new Set<ArrayBuffer>(data);
    if (sums) {
      for (const array of [...sums.sums, sums.counts]) transfer.add(array.buffer as ArrayBuffer);
    }
    try {
      scope.postMessage({ type: 'decoded', id, data, sums }, [...transfer]);
    } catch {
      // Not transferable (memory of a WebAssembly module, say): copied instead.
      scope.postMessage({ type: 'decoded', id, data, sums });
    }
  };
  scope.postMessage({ type: 'ready' });
}

// ---------------------------------------------------------------------------
// The viewer's worker: its decoder threads
// ---------------------------------------------------------------------------

interface Task extends DecodeTask {
  here: () => Promise<ArrayBufferLike[]>;
  resolve: (blocks: DecodedBlocks) => void;
  reject: (error: unknown) => void;
}

/** Decodes a task's blocks on this thread (their sums are left to the caller). */
function decodeHere(task: Task): void {
  try {
    task.here().then((data) => task.resolve({ data }), task.reject);
  } catch (error) {
    task.reject(error);
  }
}

interface Thread {
  worker: Worker;
  /** It has started, and takes blocks. */
  ready: boolean;
  /** Tasks sent to it and not answered yet, by id. */
  tasks: Map<number, Task>;
}

/**
 * The decoder threads of the viewer's worker, started when there are blocks to
 * decode and stopped when none have come for a while. Until one has started,
 * blocks are decoded here, so that the first tiles wait for no thread; if none
 * can start, or all fail, every block is.
 */
export class DecodePool implements DecodeThreads {
  private threads: Thread[] = [];
  /** Tasks waiting for a thread; the most urgent goes first. */
  private queue: Task[] = [];
  private nextId = 1;
  private url: string | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** The viewer is hidden: threads stop as soon as they have nothing to do. */
  private trimmed = false;
  /** No more threads (closed, or they could not start, or all failed): blocks are decoded here. */
  private closed = false;
  /** While no thread has started, waiting blocks are decoded here one at a time, between other events (see takeTurn). */
  private readonly turns = new MessageChannel();
  private turnScheduled = false;

  constructor(
    /** The worker's script, which the threads run. */
    private readonly script: Blob,
    readonly size: number,
    /** The JPEG 2000 decoder's WebAssembly, for threads that ask for it. */
    private readonly wasm: () => Promise<ArrayBuffer>,
  ) {
    this.turns.port1.onmessage = () => this.takeTurn();
  }

  decode(task: DecodeTask, here: () => Promise<ArrayBufferLike[]>): Promise<DecodedBlocks> {
    clearTimeout(this.idleTimer);
    this.trimmed = false;
    this.start();
    if (this.closed) {
      return here().then((data) => ({ data }));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ ...task, here, resolve, reject });
      this.dispatch();
    });
  }

  /** The viewer is hidden: stops the threads once they are idle (they start again when needed). */
  trim(): void {
    this.trimmed = true;
    this.idle();
  }

  /** Stops the threads now. Blocks they were given are decoded here, as all blocks from now on. */
  close(): void {
    this.closed = true;
    clearTimeout(this.idleTimer);
    this.stop();
    this.turns.port1.close();
    this.queue.splice(0).forEach(decodeHere);
  }

  private start(): void {
    if (this.threads.length || this.closed) {
      return;
    }
    try {
      this.url ??= URL.createObjectURL(this.script);
      for (let i = 0; i < this.size; i++) {
        const thread: Thread = { worker: new Worker(this.url, { name: THREAD_NAME }), ready: false, tasks: new Map() };
        thread.worker.onmessage = (event: MessageEvent<FromThread>) => this.onMessage(thread, event.data);
        thread.worker.onerror = (event) => {
          event.preventDefault(); // handled: not an error of the viewer's worker
          this.onError(thread);
        };
        this.threads.push(thread);
      }
    } catch {
      // This worker cannot start workers.
      this.close();
    }
  }

  /** Stops the threads; the blocks they were given wait for others. */
  private stop(): void {
    for (const thread of this.threads) {
      thread.worker.onmessage = null;
      thread.worker.onerror = null;
      thread.worker.terminate();
      this.queue.unshift(...thread.tasks.values());
      thread.tasks.clear();
    }
    this.threads = [];
  }

  /** Sends waiting blocks to the least busy threads with room; with no thread started yet, decodes them here. */
  private dispatch(): void {
    while (this.queue.length) {
      let thread: Thread | undefined;
      for (const t of this.threads) {
        if (t.ready && t.tasks.size < TASKS_PER_THREAD && (!thread || t.tasks.size < thread.tasks.size)) thread = t;
      }
      if (!thread) break;
      this.send(thread, this.take());
    }
    if (this.queue.length && !this.closed && !this.threads.some((t) => t.ready) && !this.turnScheduled) {
      this.turnScheduled = true;
      this.turns.port2.postMessage(null);
    }
  }

  /**
   * While no thread has started: decodes the most urgent waiting block here,
   * then lets other events run (a thread saying it has started) before the next.
   */
  private takeTurn(): void {
    this.turnScheduled = false;
    if (this.queue.length && !this.threads.some((t) => t.ready)) {
      decodeHere(this.take());
    }
    this.dispatch();
  }

  private take(): Task {
    let best = 0;
    for (let i = 1, bestPriority = this.queue[0].priority(); i < this.queue.length; i++) {
      const priority = this.queue[i].priority();
      if (priority < bestPriority) {
        best = i;
        bestPriority = priority;
      }
    }
    return this.queue.splice(best, 1)[0];
  }

  private send(thread: Thread, task: Task): void {
    const id = this.nextId++;
    const { key, spec, buffers, reduction, sums } = task;
    const message: ToThread = { type: 'decode', id, key, spec, buffers, reduction, sums };
    try {
      // Copied, not transferred: the blocks can still be decoded here if the thread fails.
      thread.worker.postMessage(message);
    } catch {
      decodeHere(task);
      return;
    }
    thread.tasks.set(id, task);
  }

  private onMessage(thread: Thread, message: FromThread): void {
    if (message.type === 'wasm') {
      this.wasm().then(
        (data) => {
          const copy = data.slice(0);
          thread.worker.postMessage({ type: 'wasm', data: copy } satisfies ToThread, [copy]);
        },
        (error: unknown) =>
          thread.worker.postMessage({ type: 'wasm', data: null, message: error instanceof Error ? error.message : String(error) } satisfies ToThread),
      );
      return;
    }
    if (message.type === 'ready') {
      thread.ready = true;
    } else {
      const task = thread.tasks.get(message.id);
      thread.tasks.delete(message.id);
      if (task) {
        if (message.type === 'decoded') task.resolve({ data: message.data, sums: message.sums });
        else task.reject(new Error(message.message));
      }
    }
    this.dispatch();
    this.idle();
  }

  /** A thread failed (it could not start, or it crashed): its blocks go to the others, or, with none left, are decoded here. */
  private onError(thread: Thread): void {
    thread.worker.terminate();
    this.threads = this.threads.filter((t) => t !== thread);
    this.queue.unshift(...thread.tasks.values());
    thread.tasks.clear();
    if (this.threads.length === 0) {
      this.close();
    } else {
      this.dispatch();
    }
  }

  /** Stops the threads once nothing is left to decode: after a while, or at once if the viewer is hidden. */
  private idle(): void {
    clearTimeout(this.idleTimer);
    if (this.threads.length && !this.queue.length && this.threads.every((t) => t.tasks.size === 0)) {
      this.idleTimer = setTimeout(() => this.stop(), this.trimmed ? 0 : IDLE_MS);
    }
  }
}
