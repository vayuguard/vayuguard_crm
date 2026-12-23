import { processAlerts } from "@/server/jobs/alerts";

const INTERVAL_MS = 60_000;

const globalForScheduler = globalThis as unknown as {
  __vgAlertScheduler?: ReturnType<typeof setInterval>;
};

/** In-process alert sweep every minute. Safe with multiple workers (alerts are claimed atomically). */
export function startAlertScheduler() {
  if (globalForScheduler.__vgAlertScheduler) return;

  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const result = await processAlerts();
      if (result.reminders || result.dueSoon || result.overdue) {
        console.log("[alerts]", result);
      }
    } catch (error) {
      console.error("[alerts] sweep failed", error);
    } finally {
      running = false;
    }
  };

  globalForScheduler.__vgAlertScheduler = setInterval(() => void tick(), INTERVAL_MS);
  setTimeout(() => void tick(), 15_000);
}
