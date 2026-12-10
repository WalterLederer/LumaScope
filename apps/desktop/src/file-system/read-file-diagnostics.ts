import { performance } from 'node:perf_hooks';

const SLOW_READ_THRESHOLD_MS = 10;

/** Measures a synchronous file read and reports only reads that materially block the main process. */
export const readFileSyncWithDiagnostics = <T>(
  filePath: string,
  read: (path: string) => T,
  context: string
): T => {
  const startedAt = performance.now();
  let result: T;
  try {
    result = read(filePath);
  } catch (error) {
    const durationMs = performance.now() - startedAt;
    if (durationMs >= SLOW_READ_THRESHOLD_MS) {
      console.warn('[Performance] Slow synchronous file read', {
        path: filePath,
        context,
        durationMs: Number(durationMs.toFixed(1)),
        bytes: null,
        error: error instanceof Error ? error.message : String(error)
      });
    }
    throw error;
  }

  const durationMs = performance.now() - startedAt;
  if (durationMs >= SLOW_READ_THRESHOLD_MS) {
    const bytes = typeof result === 'string'
      ? Buffer.byteLength(result)
      : Buffer.isBuffer(result)
        ? result.byteLength
        : null;
    console.warn('[Performance] Slow synchronous file read', {
      path: filePath,
      context,
      durationMs: Number(durationMs.toFixed(1)),
      bytes
    });
  }
  return result;
};
