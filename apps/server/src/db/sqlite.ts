import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface OpenDatabaseOptions {
  readonly dbPath: string;
  readonly allowExtension?: boolean | undefined;
}

/**
 * Opens built-in `node:sqlite` (`DatabaseSync`) with Ailora's mandatory concurrency and FK PRAGMAs.
 */
export function openAiloraDatabase(options: OpenDatabaseOptions): DatabaseSync {
  const isMemory = options.dbPath === ':memory:' || options.dbPath.startsWith('file::memory:');
  if (!isMemory) {
    mkdirSync(dirname(options.dbPath), { recursive: true });
  }

  const db = new DatabaseSync(options.dbPath, {
    allowExtension: options.allowExtension ?? true,
  });

  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA cache_size = -16000;
    PRAGMA mmap_size = 67108864;
    PRAGMA temp_store = MEMORY;
  `);

  return db;
}
