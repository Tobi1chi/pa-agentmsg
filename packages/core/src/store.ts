import { DatabaseSync, type SQLInputValue } from "node:sqlite";

export function openStore(path: string) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON");
  function tx<T>(fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  tx(() => {
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 4) return;
    if (version !== 0 && version !== 1 && version !== 2 && version !== 3) throw new Error(`不支持的收件箱数据库版本：${version}`);
    if (version === 0) db.exec(`
      CREATE TABLE topics (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, card TEXT NOT NULL,
        due INTEGER NOT NULL, total INTEGER NOT NULL DEFAULT 0, progress INTEGER NOT NULL DEFAULT 0,
        limited INTEGER NOT NULL DEFAULT 0, hop_alert INTEGER
      );
      CREATE TABLE messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, topic INTEGER REFERENCES topics(seq),
        sender TEXT NOT NULL, recipient TEXT, type TEXT NOT NULL, reply_to TEXT, body TEXT NOT NULL,
        created INTEGER NOT NULL, payload TEXT NOT NULL
      );
      CREATE INDEX message_topic ON messages(topic, seq);
      CREATE INDEX message_created ON messages(created);
      CREATE TABLE inbox (
        seq INTEGER REFERENCES messages(seq) ON DELETE CASCADE, agent TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', wake INTEGER NOT NULL, urgent INTEGER NOT NULL,
        due INTEGER NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, redelivered INTEGER NOT NULL DEFAULT 0,
        turn INTEGER, PRIMARY KEY (seq, agent)
      );
      CREATE INDEX inbox_agent ON inbox(agent, state, due);
      CREATE TABLE requests (
        seq INTEGER PRIMARY KEY REFERENCES messages(seq) ON DELETE CASCADE,
        state TEXT NOT NULL, deadline INTEGER NOT NULL, answer TEXT
      );
      CREATE INDEX request_due ON requests(state, deadline);
      CREATE TABLE watches (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, event TEXT, topic TEXT,
        due INTEGER, note TEXT, at TEXT
      );
      CREATE TABLE seen_cards (
        agent TEXT NOT NULL, topic INTEGER REFERENCES topics(seq) ON DELETE CASCADE,
        card TEXT NOT NULL, PRIMARY KEY(agent, topic)
      );
      CREATE TABLE quiet (agent TEXT PRIMARY KEY, until INTEGER NOT NULL);
      CREATE TABLE inputs (
        kind TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL REFERENCES messages(seq) ON DELETE CASCADE,
        PRIMARY KEY(kind, id)
      );
      CREATE TABLE owner_inbox (
        seq INTEGER PRIMARY KEY REFERENCES messages(seq) ON DELETE CASCADE, id TEXT NOT NULL UNIQUE,
        payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
        turn INTEGER, claimed INTEGER, due INTEGER NOT NULL, redelivered INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE deliveries (
        key TEXT PRIMARY KEY, payload TEXT NOT NULL, seq INTEGER REFERENCES messages(seq) ON DELETE SET NULL,
        created INTEGER NOT NULL, due INTEGER NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
        delivered INTEGER, sender TEXT, warned INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX delivery_due ON deliveries(delivered, due);
      CREATE TABLE dreams (seq INTEGER PRIMARY KEY, payload TEXT NOT NULL, created INTEGER NOT NULL);
    `);
    if (version < 2) db.exec(`
      ALTER TABLE topics ADD COLUMN opener TEXT;
      ALTER TABLE topics ADD COLUMN opened INTEGER;
      ALTER TABLE topics ADD COLUMN opened_goal TEXT;
      ALTER TABLE inbox ADD COLUMN first_claim TEXT;
      ALTER TABLE owner_inbox ADD COLUMN first_claim TEXT;
      CREATE INDEX message_sender_time ON messages(sender, created);
      CREATE INDEX topic_opener_time ON topics(opener, opened);

      -- V1 did not store claim times. For already-claimed rows, delivery time
      -- is the earliest possible claim. Unchanged cards retain their original
      -- goal and creation time, and the first participant is the opener.
      UPDATE topics SET opener=json_extract(card,'$.participants[0]'),
        opened=round(unixepoch(json_extract(card,'$.updatedAt'),'subsec') * 1000),
        opened_goal=json_extract(card,'$.goal') WHERE json_extract(card,'$.version')=1;
      UPDATE inbox SET first_claim=(SELECT json_object('at',created) FROM messages WHERE seq=inbox.seq)
        WHERE state IN ('taken','parked') OR redelivered=1;
      UPDATE owner_inbox SET first_claim=(SELECT json_object('at',created) FROM messages WHERE seq=owner_inbox.seq)
        WHERE claimed IS NOT NULL;
      UPDATE inbox SET first_claim=(
        SELECT u.first_claim FROM messages m JOIN owner_inbox u
          ON json_extract(m.payload,'$.causedBy')=('m-' || u.seq)
        WHERE m.seq=inbox.seq
      ) WHERE redelivered=1 AND seq IN (SELECT seq FROM messages WHERE type='system' AND body LIKE '用户这句还没回：%');
    `);
    if (version < 3) db.exec(`
      ALTER TABLE inbox ADD COLUMN taken_step INTEGER;
      ALTER TABLE inbox ADD COLUMN carried TEXT;
      ALTER TABLE owner_inbox ADD COLUMN taken_step INTEGER;
      CREATE TABLE undone_notices (owner_id TEXT PRIMARY KEY);
    `);
    db.exec(`
      ALTER TABLE requests ADD COLUMN parent INTEGER;
      ALTER TABLE inbox ADD COLUMN caught INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX request_parent ON requests(parent);
      CREATE TABLE raises (
        seq INTEGER PRIMARY KEY REFERENCES messages(seq) ON DELETE CASCADE,
        root INTEGER NOT NULL, origin INTEGER, work INTEGER, trail TEXT NOT NULL, payload TEXT NOT NULL
      );
      PRAGMA user_version=4;
    `);
  });
  const statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  function stmt(sql: string) {
    let result = statements.get(sql);
    if (!result) { result = db.prepare(sql); statements.set(sql, result); }
    return result;
  }
  return {
    tx, close: () => db.close(),
    all: <T>(sql: string, ...args: SQLInputValue[]) => stmt(sql).all(...args) as T[],
    get: <T>(sql: string, ...args: SQLInputValue[]) => stmt(sql).get(...args) as T | undefined,
    run: (sql: string, ...args: SQLInputValue[]) => stmt(sql).run(...args),
  };
}

export function seq(id: string | null | undefined, prefix = "m"): number | null {
  if (!id?.startsWith(prefix + "-")) return null;
  const n = Number(id.slice(prefix.length + 1));
  return Number.isSafeInteger(n) && n > 0 && id === `${prefix}-${n}` ? n : null;
}
