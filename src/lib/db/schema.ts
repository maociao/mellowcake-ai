import { sql, relations } from 'drizzle-orm';
import { sqliteTable, text, integer, real } from 'drizzle-orm/sqlite-core';

export const voices = sqliteTable('voices', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    name: text('name').notNull(),
    filePath: text('file_path').notNull(),
    transcript: text('transcript'),
    createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`),
});



export const characters = sqliteTable('characters', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    name: text('name').notNull(),
    description: text('description').notNull(),
    appearance: text('appearance'),
    avatarPath: text('avatar_path'),
    firstMessage: text('first_message'),
    autoGenerateIntro: integer('auto_generate_intro', { mode: 'boolean' }).default(false),
    personality: text('personality').notNull(),
    scenario: text('scenario'),
    systemPrompt: text('system_prompt'),
    lorebooks: text('lorebooks'), // JSON string array of names
    voiceId: integer('voice_id').references(() => voices.id),
    voiceSample: text('voice_sample'), // Deprecated: Path to reference audio file
    voiceSampleText: text('voice_sample_text'), // Deprecated: Transcript of the reference audio
    voiceSpeed: real('voice_speed').default(1.0),
    // The character may write to the user unprompted (reminders); off unless switched on.
    canReachOut: integer('can_reach_out', { mode: 'boolean' }).default(false),
    createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`),
});

export const charactersRelations = relations(characters, ({ one }) => ({
    voice: one(voices, {
        fields: [characters.voiceId],
        references: [voices.id],
    }),
}));

export const personas = sqliteTable('personas', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    name: text('name').notNull(),
    description: text('description'),
    avatarPath: text('avatar_path'),
    characterId: integer('character_id').references(() => characters.id), // Optional link to a character for shared memories
    createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`),
});

export const chatSessions = sqliteTable('chat_sessions', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    characterId: integer('character_id').references(() => characters.id).notNull(),
    personaId: integer('persona_id').references(() => personas.id),
    name: text('name'), // Optional custom name for the chat
    summary: text('summary'), // Summarized history
    userTurnCount: integer('user_turn_count').default(0), // Persistent count of user turns for memory cycles
    responseStyle: text('response_style').default('long'), // 'short' or 'long'
    shortTemperature: real('short_temperature'),
    longTemperature: real('long_temperature'),
    lorebooks: text('lorebooks'), // JSON string array of names (overrides character default)
    autoplay: integer('autoplay', { mode: 'boolean' }).default(false),
    // Context window bookkeeping (messages are never deleted; these mark what is in/out of the prompt)
    contextStartMessageId: integer('context_start_message_id'), // First message id still sent verbatim to the LLM
    summarizedUpToMessageId: integer('summarized_up_to_message_id'), // `summary` covers messages up to this id
    lastRetainedMessageId: integer('last_retained_message_id'), // Last message id sent to Hindsight
    lastProfiledMessageId: integer('last_profiled_message_id'), // Last message id folded into the relationship notes
    lastDiaryMessageId: integer('last_diary_message_id'), // Last message id covered by a diary entry
    // 'chat' is one character with the user. 'meeting' is a scene between the characters in
    // `participants` (see src/services/meeting-service.ts); `character_id` is then the first of them.
    kind: text('kind').default('chat').notNull(),
    participants: text('participants'), // meeting: JSON array of character ids
    scenario: text('scenario'), // meeting: what the scene is
    userPresent: integer('user_present', { mode: 'boolean' }).default(true), // meeting: the persona is in the scene
    // meeting: JSON {"<character id>": {"retained": id, "diary": id}}. A meeting has two characters
    // remembering it, so the single marks above are not enough.
    characterMarks: text('character_marks'),
    webSearch: integer('web_search', { mode: 'boolean' }).default(false), // meeting: both characters may search the internet
    createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`),
});

export const chatMessages = sqliteTable('chat_messages', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    sessionId: integer('session_id').references(() => chatSessions.id, { onDelete: 'cascade' }).notNull(),
    role: text('role', { enum: ['user', 'assistant', 'system'] }).notNull(),
    content: text('content').notNull(),
    originalContent: text('original_content'), // In case of edits
    promptUsed: text('prompt_used'), // For debugging/logging what was sent to LLM
    name: text('name'), // Name of the sender at the time of the message (for multi-persona history)
    swipes: text('swipes'), // JSON string array of alternative contents
    currentIndex: integer('current_index').default(0),
    audioPaths: text('audio_paths'), // JSON string array of cached audio paths corresponding to swipes
    // JSON array, one item per swipe: the web pages that reply drew on ([{title,url}]), or null.
    sources: text('sources'),
    viaCall: integer('via_call', { mode: 'boolean' }).default(false), // Said during a voice call
    characterId: integer('character_id'), // Meeting: which character said this
    direction: text('direction'), // Meeting: the direction this line was written to, kept for regenerating it
    createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`),
});

export const memories = sqliteTable('memories', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    characterId: integer('character_id').references(() => characters.id).notNull(),
    content: text('content').notNull(),
    importance: integer('importance').default(1),
    createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`),
});

export const settings = sqliteTable('settings', {
    key: text('key').primaryKey(),
    value: text('value').notNull(), // JSON string
});

export const lorebooks = sqliteTable('lorebooks', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    name: text('name').notNull(),
    description: text('description'),
    content: text('content'), // Deprecated, but needed for migration
    createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`),
});

export const lorebookEntries = sqliteTable('lorebook_entries', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    lorebookId: integer('lorebook_id').references(() => lorebooks.id, { onDelete: 'cascade' }).notNull(),
    label: text('label'), // from 'comment'
    content: text('content').notNull(),
    keywords: text('keywords'), // JSON string array
    weight: integer('weight').default(5), // Priority 1-10
    enabled: integer('enabled', { mode: 'boolean' }).default(true),
    isAlwaysIncluded: integer('is_always_included', { mode: 'boolean' }).default(false),
    createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`),
});

export const lorebooksRelations = relations(lorebooks, ({ many }) => ({
    entries: many(lorebookEntries),
}));

export const lorebookEntriesRelations = relations(lorebookEntries, ({ one }) => ({
    lorebook: one(lorebooks, {
        fields: [lorebookEntries.lorebookId],
        references: [lorebooks.id],
    }),
}));

export const characterVideos = sqliteTable('character_videos', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    characterId: integer('character_id').references(() => characters.id, { onDelete: 'cascade' }).notNull(),
    filePath: text('file_path').notNull(),
    promptId: text('prompt_id'),
    isDefault: integer('is_default', { mode: 'boolean' }).default(false),
    // 'cover' is the avatar video on the character card; 'idle' is a full-body loop shown during calls.
    kind: text('kind').default('cover').notNull(),
    lookId: integer('look_id'),
    // Idle loops only: whether this clip is played during calls.
    enabled: integer('enabled', { mode: 'boolean' }).default(true),
    createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`),
});

// A full-body picture of a character in one outfit, made once from the avatar and reused for
// every idle loop of that outfit so the character looks the same in each.
export const characterLooks = sqliteTable('character_looks', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    characterId: integer('character_id').references(() => characters.id, { onDelete: 'cascade' }).notNull(),
    name: text('name').default('').notNull(),
    filePath: text('file_path').notNull(),
    promptId: text('prompt_id'),
    // What was typed when the look was made, so the picture can be regenerated. Null on looks made before this was kept.
    outfit: text('outfit'),
    scene: text('scene'),
    pose: text('pose'),
    createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`),
});

// Always-in-context "core memory" about one user persona, maintained per character.
export const relationshipProfiles = sqliteTable('relationship_profiles', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    characterId: integer('character_id').references(() => characters.id, { onDelete: 'cascade' }).notNull(),
    personaId: integer('persona_id').notNull().default(0), // 0 = no persona ("User")
    content: text('content').notNull().default(''),
    updatedAt: text('updated_at').default(sql`CURRENT_TIMESTAMP`),
});

// One entry per conversation sitting, written in the character's voice.
export const diaryEntries = sqliteTable('diary_entries', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    characterId: integer('character_id').references(() => characters.id, { onDelete: 'cascade' }).notNull(),
    personaId: integer('persona_id').notNull().default(0),
    sessionId: integer('session_id'),
    content: text('content').notNull(),
    fromMessageId: integer('from_message_id'),
    toMessageId: integer('to_message_id'),
    entryDate: text('entry_date').notNull(), // ISO timestamp of the last message covered
    createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`),
});

// A character's ledger: things it reminds one persona of, on a schedule.
export const reminders = sqliteTable('reminders', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    characterId: integer('character_id').references(() => characters.id, { onDelete: 'cascade' }).notNull(),
    personaId: integer('persona_id').default(0).notNull(), // 0 = no persona
    // 'fixed' repeats on weekdays at a time of day; 'once' fires a single time; 'loose' and 'silence' are check-ins.
    kind: text('kind').default('fixed').notNull(),
    text: text('text').notNull(), // What to remind of, in the user's words
    days: text('days'), // fixed: JSON array of weekdays, 0 = Sunday
    time: text('time'), // fixed: "HH:MM", server local time; loose: start of the hours to check in between
    until: text('until'), // loose: end of those hours
    perDay: integer('per_day'), // loose: check-ins a day
    hours: real('hours'), // silence: hours without a message from the user
    unanswered: integer('unanswered').default(0).notNull(), // check-ins sent since the user last wrote
    leadMinutes: integer('lead_minutes'), // fixed and once: sent this many minutes before the time named (null = 0)
    at: text('at'), // once: ISO date-time
    enabled: integer('enabled', { mode: 'boolean' }).default(true),
    createdBy: text('created_by').default('user').notNull(), // 'user' (on the Reminders tab) | 'chat' (by a tag in a reply)
    nextDueAt: text('next_due_at'), // ISO; null when there is nothing left to send
    // Set in a chat: the reply that created it, and the reply that paused it (for the note and its undo).
    sourceMessageId: integer('source_message_id'),
    stoppedMessageId: integer('stopped_message_id'),
    createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`),
});

// One row each time a reminder was sent; the message it produced and whether it was done.
export const reminderRuns = sqliteTable('reminder_runs', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    reminderId: integer('reminder_id').references(() => reminders.id, { onDelete: 'cascade' }).notNull(),
    dueAt: text('due_at').notNull(),
    sentAt: text('sent_at').notNull(),
    sessionId: integer('session_id'),
    passedReason: text('passed_reason'), // a check-in the character decided not to send: why
    messageId: integer('message_id'),
    doneAt: text('done_at'),
});

// A browser or phone that asked to receive notifications.
export const pushSubscriptions = sqliteTable('push_subscriptions', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    endpoint: text('endpoint').notNull().unique(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    label: text('label'),
    createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`),
});
