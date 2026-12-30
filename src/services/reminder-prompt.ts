import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { reminders } from '@/lib/db/schema';
import { describeSchedule, validTime, withLead, type Schedule } from '@/lib/reminder-schedule';

type Row = Pick<typeof reminders.$inferSelect, 'kind' | 'days' | 'time' | 'at' | 'perDay' | 'until' | 'hours' | 'leadMinutes'>;

export function scheduleOf(row: Row): Schedule | null {
    if (row.kind === 'once') return row.at ? withLead({ kind: 'once', at: row.at }, row.leadMinutes || 0) : null;
    if (row.kind === 'loose') return row.perDay && validTime(row.time) && validTime(row.until) ? { kind: 'loose', perDay: row.perDay, from: row.time, to: row.until } : null;
    if (row.kind === 'silence') return row.hours ? { kind: 'silence', hours: row.hours } : null;
    let days: number[] = [];
    try { days = JSON.parse(row.days || '[]'); } catch { /* treated as no days */ }
    if (!validTime(row.time) || !Array.isArray(days) || days.length === 0) return null;
    return withLead({ kind: 'fixed', days, time: row.time }, row.leadMinutes || 0);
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
