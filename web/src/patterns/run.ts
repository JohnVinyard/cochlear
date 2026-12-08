/** Runs code that edits a document, in a worker of its own (runner.worker.ts) */

export interface RunRequest {
    code: string;
    document: unknown;
}

export type RunResult =
    | {
          ok: true;
          /** The edited document: the one passed in isn't changed */
          document: object;
          /** Instance paths, in the edited document */
          highlighted: string[];
          /** How many there were, and are now */
          nodes: { before: number; after: number };
          logs: string[];
      }
    | { ok: false; message: string; line: number | null; logs: string[] };

const TIMEOUT_MS = 10_000;

export const runPatternCode = (request: RunRequest, signal: AbortSignal): Promise<RunResult> =>
    new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./runner.worker.ts', import.meta.url), { type: 'module' });
        const finish = (settle: () => void) => {
            clearTimeout(timer);
            worker.terminate();
            settle();
        };
        const fail = (message: string) => finish(() => resolve({ ok: false, message, line: null, logs: [] }));
        const timer = setTimeout(
            () => fail(`Stopped: it was still running after ${TIMEOUT_MS / 1000} seconds`),
            TIMEOUT_MS
        );
        signal.addEventListener('abort', () => finish(() => reject(signal.reason)), { once: true });
        worker.onmessage = (e: MessageEvent<RunResult>) => finish(() => resolve(e.data));
        worker.onerror = (e) => fail(e.message || "The code runner didn't load");
        worker.postMessage(request);
    });
