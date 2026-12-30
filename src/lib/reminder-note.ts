/** What a chat turn did to the reminders, as the server reports it. */
export interface ReminderNote {
    messageId: number;
    action: 'set' | 'stopped' | 'untimed' | 'unclear' | 'full' | 'claimed';
    reminderId?: number;
    text: string;
    when: string;
}

/** One line of plain text for a note, for places that cannot show the chat's own layout (the call screen). */
export function reminderNoteLine(note: ReminderNote, charName: string): string {
    switch (note.action) {
        case 'set': return `Reminder set: ${note.text}, ${note.when}`;
        case 'stopped': return `Reminder paused: ${note.text}`;
        case 'untimed': return `Nothing was set for “${note.text}”: say a day and a time.`;
        case 'claimed': return `${charName} said a reminder was set, but nothing was. Say the day and time again.`;
        case 'full': return `Not added, the list is full: ${note.text}`;
        default: return `${charName} meant to change a reminder (“${note.text}”), but it was not clear enough. Nothing was changed.`;
    }
}
