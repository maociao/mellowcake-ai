import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { reminders } from '@/lib/db/schema';
import { describeSchedule, validTime, type Schedule } from '@/lib/reminder-schedule';

type Row = Pick<typeof reminders.$inferSelect, 'kind' | 'days' | 'time' | 'at'>;

export function scheduleOf(row: Row): Schedule | null {
    if (row.kind === 'once') return row.at ? { kind: 'once', at: row.at } : null;
    let days: number[] = [];
    try { days = JSON.parse(row.days || '[]'); } catch { /* treated as no days */ }
    if (!validTime(row.time) || !Array.isArray(days) || days.length === 0) return null;
    return { kind: 'fixed', days, time: row.time };
}

/**
 * The reminders a character keeps for one persona, as lines for the prompt. Kept apart from
 * reminder-service so the chat pipeline can read them without importing the scheduler.
 */
export async function keptReminders(characterId: number, personaId: number): Promise<string[]> {
    const rows = await db.select().from(reminders)
        .where(and(eq(reminders.characterId, characterId), eq(reminders.personaId, personaId), eq(reminders.enabled, true)));
    return rows
        .filter(row => row.kind !== 'once' || row.nextDueAt) // a one-off that has been sent is history
        .map(row => {
            const schedule = scheduleOf(row);
            return schedule ? `${row.text} (${describeSchedule(schedule)})` : row.text;
        });
}
