// Creates an empty database from the drizzle migrations: node scripts/create-empty-db.mjs <path>
// Used by the tests and by CI, which must never touch a real mellowcake.db.
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';

export function createEmptyDb(dbPath, root = process.cwd()) {
    const sqlite = new Database(dbPath);
    const migrations = path.join(root, 'drizzle');
    for (const file of fs.readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
        for (const statement of fs.readFileSync(path.join(migrations, file), 'utf-8').split('--> statement-breakpoint')) {
            if (statement.trim()) sqlite.exec(statement);
        }
    }
    sqlite.close();
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
    if (!process.argv[2]) {
        console.error('Usage: node scripts/create-empty-db.mjs <path>');
        process.exit(1);
    }
    if (fs.existsSync(process.argv[2])) {
        console.error(`${process.argv[2]} already exists; refusing to write into it.`);
        process.exit(1);
    }
    createEmptyDb(process.argv[2]);
    console.log(`Created ${process.argv[2]}`);
}
