import { performance } from 'node:perf_hooks';

const SLOW_READ_THRESHOLD_MS = 10;
const SUMMARY_INTERVAL_MS = 5_000;

interface ReadSummary {
  path: string;
  context: string;
  count: number;
  totalMs: number;
  maxMs: number;
  totalBytes: number;
  failed: number;
}

const summaries = new Map<string, ReadSummary>();

const recordRead = (path: string, context: string, durationMs: number, bytes: number | null, failed: boolean): void => {
  const key = context + '\\0' + path;
  const summary = summaries.get(key) ?? {
    path,
    context,
    count: 0,
    totalMs: 0,
    maxMs: 0,
    totalBytes: 0,
    failed: 0
  };
  summary.count++;
  summary.totalMs += durationMs;
  summary.maxMs = Math.max(summary.maxMs, durationMs);
  summary.totalBytes += bytes ?? 0;
  if (failed) summary.failed++;
  summaries.set(key, summary);
};

const flushReadSummaries = (): void => {
  for (const summary of summaries.values()) {
    if (summary.totalMs < SLOW_READ_THRESHOLD_MS) continue;
    console.warn('[Performance] Synchronous file read summary', {
      path: summary.path,
      context: summary.context,
      count: summary.count,
      totalMs: Number(summary.totalMs.toFixed(1)),
      maxMs: Number(summary.maxMs.toFixed(1)),
      bytes: summary.totalBytes,
      failed: summary.failed
    });
  }
  summaries.clear();
};

const summaryTimer = setInterval(flushReadSummaries, SUMMARY_INTERVAL_MS);
summaryTimer.unref?.();

/** Measures synchronous file reads and reports slow individual reads plus per-path cumulative totals. */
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
    recordRead(filePath, context, durationMs, null, true);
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
  const bytes = typeof result === 'string'
    ? Buffer.byteLength(result)
    : Buffer.isBuffer(result)
      ? result.byteLength
      : null;
  recordRead(filePath, context, durationMs, bytes, false);
  if (durationMs >= SLOW_READ_THRESHOLD_MS) {
    console.warn('[Performance] Slow synchronous file read', {
      path: filePath,
      context,
      durationMs: Number(durationMs.toFixed(1)),
      bytes
    });
  }
  return result;
};
