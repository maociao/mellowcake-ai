import { drizzle } from 'drizzle-orm/better-sqlite3';
import Database from 'better-sqlite3';
import * as schema from './schema';
import path from 'path';

// DB_PATH lets tests and scripts point at a copy of the database.
const DB_PATH = process.env.DB_PATH || path.join(process.cwd(), 'mellowcake.db');
const sqlite = new Database(DB_PATH);
sqlite.pragma('busy_timeout = 5000');

/**
 * Idempotent, additive schema upgrades. These mirror schema.ts so the app can
 * start against an older database without running drizzle-kit by hand.
 * Only ADD COLUMN / CREATE IF NOT EXISTS belongs here - never anything destructive.
 */
function ensureSchema() {
    const hasTable = (name: string) =>
        !!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name);
    if (!hasTable('chat_sessions')) return; // Fresh database: let drizzle-kit create everything first.

    const columns = (table: string) =>
        (sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name);
    const addColumn = (table: string, column: string, ddl: string) => {
        if (!columns(table).includes(column)) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    };

    addColumn('chat_sessions', 'context_start_message_id', 'integer');
    addColumn('chat_sessions', 'summarized_up_to_message_id', 'integer');
    addColumn('chat_sessions', 'last_retained_message_id', 'integer');
    addColumn('chat_sessions', 'last_diary_message_id', 'integer');
    addColumn('chat_sessions', 'last_profiled_message_id', 'integer');
    addColumn('chat_messages', 'via_call', 'integer DEFAULT 0');
    addColumn('chat_messages', 'sources', 'text');
    addColumn('character_videos', 'kind', "text DEFAULT 'cover' NOT NULL");
    addColumn('character_videos', 'look_id', 'integer');
    addColumn('character_videos', 'enabled', 'integer DEFAULT 1');

    sqlite.exec(`
        CREATE TABLE IF NOT EXISTS character_looks (
            id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
            character_id integer NOT NULL REFERENCES characters(id) ON DELETE cascade,
            name text DEFAULT '' NOT NULL,
            file_path text NOT NULL,
            prompt_id text,
            created_at text DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS relationship_profiles (
            id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
            character_id integer NOT NULL REFERENCES characters(id) ON DELETE cascade,
            persona_id integer DEFAULT 0 NOT NULL,
            content text DEFAULT '' NOT NULL,
            updated_at text DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS diary_entries (
            id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
            character_id integer NOT NULL REFERENCES characters(id) ON DELETE cascade,
            persona_id integer DEFAULT 0 NOT NULL,
            session_id integer,
            content text NOT NULL,
            from_message_id integer,
            to_message_id integer,
            entry_date text NOT NULL,
            created_at text DEFAULT CURRENT_TIMESTAMP
        );
    `);
    addColumn('characters', 'can_reach_out', 'integer DEFAULT 0');
    sqlite.exec(`
        CREATE TABLE IF NOT EXISTS settings (
            key text PRIMARY KEY NOT NULL,
            value text NOT NULL
        );
        CREATE TABLE IF NOT EXISTS reminders (
            id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
            character_id integer NOT NULL REFERENCES characters(id) ON DELETE cascade,
            persona_id integer DEFAULT 0 NOT NULL,
            kind text DEFAULT 'fixed' NOT NULL,
            text text NOT NULL,
            days text,
            time text,
            at text,
            enabled integer DEFAULT 1,
            created_by text DEFAULT 'user' NOT NULL,
            next_due_at text,
            created_at text DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS reminder_runs (
            id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
            reminder_id integer NOT NULL REFERENCES reminders(id) ON DELETE cascade,
            due_at text NOT NULL,
            sent_at text NOT NULL,
            session_id integer,
            message_id integer,
            done_at text
        );
        CREATE TABLE IF NOT EXISTS push_subscriptions (
            id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
            endpoint text NOT NULL UNIQUE,
            p256dh text NOT NULL,
            auth text NOT NULL,
            label text,
            created_at text DEFAULT CURRENT_TIMESTAMP
        );
    `);
    addColumn('reminders', 'source_message_id', 'integer');
    addColumn('reminders', 'stopped_message_id', 'integer');
    addColumn('reminders', 'until', 'text');
    addColumn('reminders', 'per_day', 'integer');
    addColumn('reminders', 'hours', 'real');
    addColumn('reminders', 'unanswered', 'integer NOT NULL DEFAULT 0');
    addColumn('reminders', 'lead_minutes', 'integer');
    addColumn('reminder_runs', 'passed_reason', 'text');
    addColumn('character_looks', 'outfit', 'text');
    addColumn('character_looks', 'scene', 'text');
    addColumn('character_looks', 'pose', 'text');
    addColumn('chat_sessions', 'kind', "text NOT NULL DEFAULT 'chat'");
    addColumn('chat_sessions', 'participants', 'text');
    addColumn('chat_sessions', 'scenario', 'text');
    addColumn('chat_sessions', 'user_present', 'integer DEFAULT 1');
    addColumn('chat_sessions', 'character_marks', 'text');
    addColumn('chat_sessions', 'web_search', 'integer DEFAULT 0');
    addColumn('chat_messages', 'character_id', 'integer');
    addColumn('chat_messages', 'direction', 'text');


    // Full-text index over the raw transcript (verbatim recall of old conversations).
    if (!hasTable('chat_messages_fts')) {
        sqlite.exec(`
            CREATE VIRTUAL TABLE chat_messages_fts USING fts5(content, content='chat_messages', content_rowid='id');
            CREATE TRIGGER IF NOT EXISTS chat_messages_fts_ai AFTER INSERT ON chat_messages BEGIN
                INSERT INTO chat_messages_fts(rowid, content) VALUES (new.id, new.content);
            END;
            CREATE TRIGGER IF NOT EXISTS chat_messages_fts_ad AFTER DELETE ON chat_messages BEGIN
                INSERT INTO chat_messages_fts(chat_messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
            END;
            CREATE TRIGGER IF NOT EXISTS chat_messages_fts_au AFTER UPDATE OF content ON chat_messages BEGIN
                INSERT INTO chat_messages_fts(chat_messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
                INSERT INTO chat_messages_fts(rowid, content) VALUES (new.id, new.content);
            END;
            INSERT INTO chat_messages_fts(chat_messages_fts) VALUES ('rebuild');
        `);
    }
}

try {
    // IMMEDIATE takes the write lock up front, so when several processes start together
    // (next build runs many workers) each one waits and then sees the finished upgrade.
    sqlite.transaction(ensureSchema).immediate();
} catch (e) {
    // Never block startup on an upgrade problem; the features that need it degrade gracefully.
    console.error('[DB] ensureSchema failed:', e);
}

export const rawSqlite = sqlite;
export const db = drizzle(sqlite, { schema });
