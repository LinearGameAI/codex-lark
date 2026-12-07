const DAY = 86_400_000;
const SHANGHAI_OFFSET = 8 * 60 * 60 * 1000;

// Asia/Shanghai is UTC+08:00; the server's own TZ does not affect the schedule.
export function nextCleanupAt(now = Date.now()): number {
  return (Math.floor((now + SHANGHAI_OFFSET) / DAY) + 1) * DAY - SHANGHAI_OFFSET;
}

export function startDailyCleanup(
  run: () => Promise<unknown>,
  onError = () => console.warn('每日清理失败，未确认安全的目录已跳过；请检查状态文件和目录权限。'),
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    if (stopped) return;
    const dueAt = nextCleanupAt();
    timer = setTimeout(() => { void tick(dueAt); }, Math.max(1, dueAt - Date.now()));
    timer.unref();
  };
  const tick = async (dueAt: number) => {
    // A backward clock correction must not move cleanup before local midnight.
    if (Date.now() < dueAt) { schedule(); return; }
    try { await run(); }
    catch { onError(); }
    finally { schedule(); }
  };
  schedule();
  return () => { stopped = true; clearTimeout(timer); };
}
