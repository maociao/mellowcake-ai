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
