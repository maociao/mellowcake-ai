// Runs once when the Next.js server starts (not during `next build`).
export async function register() {
    // Keep the import inside this positive check: the edge build drops the branch, and with it
    // the Node-only modules (better-sqlite3) behind it.
    if (process.env.NEXT_RUNTIME === 'nodejs') {
        const { startDiarySweep } = await import('@/services/chat-pipeline');
        startDiarySweep();
        const { reminderService } = await import('@/services/reminder-service');
        reminderService.start();
        const { startPlacementWatch } = await import('@/services/model-placement');
        startPlacementWatch();
    }
}
