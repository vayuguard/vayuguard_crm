export async function register() {
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    process.env.NEXT_PHASE !== "phase-production-build" &&
    process.env.DISABLE_ALERT_SCHEDULER !== "1"
  ) {
    const { startAlertScheduler } = await import("@/server/jobs/scheduler");
    startAlertScheduler();
  }
}
