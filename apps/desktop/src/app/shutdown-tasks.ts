type ShutdownTask = { name: string; run: () => void | Promise<void> };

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
