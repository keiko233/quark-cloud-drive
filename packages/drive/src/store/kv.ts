// SQLite-backed persistence for task history and settings.
//
// The store keeps the two Deno KV namespaces as one table (QUARK_KV_PATH):
//   ns = "tasks"    — one row per operation, ordered by (ts, id), where the
//                     old `["tasks", startedAt, key]` key put the timestamp
//                     before the record key.
//   ns = "settings" — user-facing config (idle thresholds, etc.)

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { KV_PATH, log } from "@quark/config";

export interface TaskRecord {
  key: string;
  label: string;
  status: "started" | "done" | "error";
  startedAt: number;
  endedAt?: number;
  error?: string;
}

const MAX_STORED_TASKS = 2_000;
const MAINTENANCE_WRITE_INTERVAL = 64;

export class KvStore {
  private db: Database | null = null;
  private writesSinceMaintenance = 0;

  async open(): Promise<void> {
    if (this.db) return;
    const parent = KV_PATH.includes("/")
      ? KV_PATH.slice(0, KV_PATH.lastIndexOf("/"))
      : ".";
    mkdirSync(parent, { recursive: true });
    const db = new Database(KV_PATH, { create: true });
    db.run("pragma journal_mode = wal");
    db.run("pragma synchronous = normal");
    db.run("pragma temp_store = memory");
    // Cap SQLite page cache to ~2 MiB and disable mmap to keep container RSS tight.
    db.run("pragma cache_size = -2000");
    db.run("pragma mmap_size = 0");
    // The table is deliberately NOT named `kv`: an install upgraded from the
    // Deno runtime keeps its old Deno KV file at the same path, and that file
    // already owns a `kv` table with an entirely different shape. A fresh name
    // makes the new store start with an empty history instead of colliding.
    db.run(
      `create table if not exists app_kv (
         ns    text    not null,
         id    text    not null,
         ts    integer not null default 0,
         value text    not null,
         primary key (ns, id)
       )`,
    );
    db.run("create index if not exists app_kv_ns_ts on app_kv (ns, ts, id)");
    this.db = db;
    this.writesSinceMaintenance = 0;
    log.debug(`KV store opened at ${KV_PATH}`);
  }

  /** Release idle SQLite page-cache memory back to the OS allocator. */
  shrinkMemory(): void {
    if (!this.db) return;
    try {
      this.db.run("pragma shrink_memory");
    } catch {
      // ignore
    }
  }

  close(): void {
    if (!this.db) return;
    try {
      this.db.run("pragma wal_checkpoint(PASSIVE)");
    } catch {
      // Ignore read-only or busy checkpoint failures during shutdown.
    }
    this.db.close();
    this.db = null;
  }

  private ensure(): Database {
    if (!this.db) throw new Error("KvStore not open — call open() first");
    return this.db;
  }

  // ── tasks ──────────────────────────────────────────────────────────────────

  async recordTask(record: TaskRecord): Promise<void> {
    const db = this.ensure();
    db.query<never, [string, number, string]>(
      `insert into app_kv (ns, id, ts, value) values ('tasks', ?, ?, ?)
       on conflict (ns, id) do update set ts = excluded.ts, value = excluded.value`,
    ).run(record.key, record.startedAt, JSON.stringify(record));

    this.writesSinceMaintenance += 1;
    if (this.writesSinceMaintenance >= MAINTENANCE_WRITE_INTERVAL) {
      this.writesSinceMaintenance = 0;
      // Amortize 30-day expiry, row cap, WAL checkpoint, and page cache shrink.
      const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
      db.query<never, [number]>(
        "delete from app_kv where ns = 'tasks' and ts < ?",
      ).run(cutoff);
      db.query<never, [number]>(
        `delete from app_kv
         where ns = 'tasks'
           and id not in (
             select id from app_kv
             where ns = 'tasks'
             order by ts desc, id desc
             limit ?
           )`,
      ).run(MAX_STORED_TASKS);
      db.run("pragma wal_checkpoint(PASSIVE)");
      db.run("pragma shrink_memory");
    }
  }

  async listTasks(limit = 100): Promise<TaskRecord[]> {
    if (!Number.isFinite(limit) || limit <= 0) return [];
    const safeLimit = Math.min(MAX_STORED_TASKS, Math.trunc(limit));
    const rows = this.ensure().query<{ value: string }, [number]>(
      "select value from app_kv where ns = 'tasks' order by ts desc, id desc limit ?",
    ).all(safeLimit);
    return rows.map((row) => JSON.parse(row.value) as TaskRecord);
  }

  // ── settings ───────────────────────────────────────────────────────────────

  async getSetting<T>(key: string): Promise<T | null> {
    const row = this.ensure().query<{ value: string }, [string]>(
      "select value from app_kv where ns = 'settings' and id = ?",
    ).get(key);
    if (!row) return null;
    return JSON.parse(row.value) as T;
  }

  async setSetting<T>(key: string, value: T): Promise<void> {
    this.ensure().query<never, [string, string]>(
      `insert into app_kv (ns, id, ts, value) values ('settings', ?, 0, ?)
       on conflict (ns, id) do update set value = excluded.value`,
    ).run(key, JSON.stringify(value));
  }

  async deleteSetting(key: string): Promise<void> {
    this.ensure().query<never, [string]>(
      "delete from app_kv where ns = 'settings' and id = ?",
    ).run(key);
  }
}

/** Singleton shared by the queue event hook and the router. */
export const kvStore = new KvStore();
