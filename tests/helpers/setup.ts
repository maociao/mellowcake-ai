import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll } from 'vitest';
import { createEmptyDb } from '../../scripts/create-empty-db.mjs';

/**
 * Every test file gets its own empty database, built from the drizzle migrations. The app's
 * own start-up upgrade (ensureSchema) then brings it up to date when '@/lib/db' is imported,
 * so the tests also exercise that upgrade path. Nothing here can reach the real mellowcake.db.
 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mellowcake-test-'));
const dbPath = path.join(dir, 'test.db');

createEmptyDb(dbPath);

process.env.DB_PATH = dbPath;
process.env.AUTH_SECRET = 'test-only-secret';
process.env.LOG_LEVEL = 'error';
process.env.BRAVE_API_KEY = ''; // each test decides whether there is a key
// Tests must never reach a real service; anything not mocked fails fast on a closed port.
for (const name of ['COMFY_URL', 'COMFY_VIDEO_URL', 'OLLAMA_URL', 'TTS_URL', 'STT_URL', 'HINDSIGHT_URL', 'SEARCH_URL']) {
    process.env[name] = 'http://127.0.0.1:9';
}

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
