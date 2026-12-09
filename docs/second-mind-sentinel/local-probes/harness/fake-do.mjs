// LOCAL-ONLY stand-in for a SQLite-backed Durable Object state, over node:sqlite (see register.mjs).
// One `FakeDoStorage` = one object's durable storage. `ctxFor(storage)` = one in-memory instance of the object;
// building a second ctx on the same storage models a Durable Object restart (memory lost, storage kept).
import { DatabaseSync } from "node:sqlite";

export class FakeDoStorage {
  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.depth = 0;
    this.alarm = null;
    const db = this.db;
    this.sql = {
      get databaseSize() {
        const pc = db.prepare("PRAGMA page_count").get();
        const ps = db.prepare("PRAGMA page_size").get();
        return Number(Object.values(pc)[0]) * Number(Object.values(ps)[0]);
      },
      exec(query, ...bindings) {
        const stmt = db.prepare(query);
        const b = bindings.map((v) => (v === undefined ? null : v));
        if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(query)) {
          const rows = stmt.all(...b).map((r) => ({ ...r }));
          return { toArray: () => rows, one: () => rows[0], rowsWritten: 0, [Symbol.iterator]: () => rows[Symbol.iterator]() };
        }
        const info = stmt.run(...b);
        return { toArray: () => [], one: () => undefined, rowsWritten: Number(info.changes), [Symbol.iterator]: () => [][Symbol.iterator]() };
      },
    };
  }
  transactionSync(fn) {
    const name = `sp_${this.depth}`;
    this.db.exec(`SAVEPOINT ${name}`);
    this.depth += 1;
    try {
      const out = fn();
      this.depth -= 1;
      this.db.exec(`RELEASE ${name}`);
      return out;
    } catch (e) {
      this.depth -= 1;
      this.db.exec(`ROLLBACK TO ${name}`);
      this.db.exec(`RELEASE ${name}`);
      throw e;
    }
  }
  async getAlarm() { return this.alarm; }
  async setAlarm(at) { this.alarm = at; }
  async deleteAlarm() { this.alarm = null; }
}

export function ctxFor(storage) {
  const pending = [];
  return {
    storage,
    pending,
    // The real runtime delivers no event until `fn` has settled. Here `fn` is started at once; the object's constructor
    // callback is synchronous up to its end, so storage is migrated before the first method call.
    blockConcurrencyWhile(fn) { const p = Promise.resolve(fn()); pending.push(p); return p; },
    waitUntil(p) { pending.push(Promise.resolve(p).catch(() => {})); },
  };
}
