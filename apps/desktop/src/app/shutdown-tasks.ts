import type { ChildProcess } from 'node:child_process';

type ShutdownTask = { name: string; run: () => void | Promise<void> };

export const stopChildProcess = async (
  child: ChildProcess,
  gracefulStop?: () => void,
  gracefulTimeoutMs = 1500,
  forcedTimeoutMs = 1000
): Promise<void> => {
  if (child.exitCode !== null) return;
  let resolveExit!: () => void;
  const exited = new Promise<void>(resolve => { resolveExit = resolve; });
  const onExit = (): void => resolveExit();
  child.once('exit', onExit);
  const waitForExitOrTimeout = async (timeoutMs: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([exited, new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
    if (timer) clearTimeout(timer);
  };
  try { gracefulStop?.(); } catch { /* The process may already be closing. */ }
  await waitForExitOrTimeout(gracefulTimeoutMs);
  if (child.exitCode === null) {
    try { child.kill(); } catch { /* The process may already be gone. */ }
    await waitForExitOrTimeout(forcedTimeoutMs);
  }
  child.removeListener('exit', onExit);
};

const shutdownTasks = new Map<string, ShutdownTask>();
let shutdownPromise: Promise<void> | null = null;

export const registerAppShutdownTask = (name: string, run: () => void | Promise<void>): void => {
  shutdownTasks.set(name, { name, run });
};

export const runAppShutdownTasks = (): Promise<void> => {
  if (shutdownPromise) return shutdownPromise;
  const tasks = [...shutdownTasks.values()];
  shutdownTasks.clear();
  shutdownPromise = (async () => {
    console.info('[Shutdown] Starting managed shutdown tasks:', tasks.map(task => task.name));
    const results = await Promise.allSettled(tasks.map(async task => {
      const startedAt = Date.now();
      try {
        await task.run();
        console.info('[Shutdown] Task completed:', { name: task.name, durationMs: Date.now() - startedAt });
      } catch (error) {
        console.error('[Shutdown] Task failed:', {
          name: task.name,
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }));
    console.info('[Shutdown] Managed shutdown tasks finished:', {
      count: tasks.length,
      rejected: results.filter(result => result.status === 'rejected').length
    });
  })();
  return shutdownPromise;
};
