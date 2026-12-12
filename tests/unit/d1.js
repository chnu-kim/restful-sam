// 테스트용 D1: node:sqlite 메모리 DB에 migrations/를 차례로 적용해, 실제 SQL(upsert·INSERT OR IGNORE 등)을 그대로 돌린다.
// D1처럼 bind에 undefined가 오면 거부하고, batch는 한 트랜잭션이라 하나라도 실패하면 모두 되돌린다.
// D1은 BLOB으로 ArrayBuffer를 받지만 node:sqlite는 오류 없이 NULL로 넣으므로 Uint8Array로 바꿔 넘기고,
// 읽을 때는 D1처럼 BLOB을 숫자 배열로 돌려준다 (node:sqlite는 Uint8Array로 준다)
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const MIGRATIONS = new URL('../../migrations/', import.meta.url);

export function sqliteD1() {
  const sqlite = new DatabaseSync(':memory:');
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) sqlite.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'));
  let inBatch = false;
  const db = {
    sqlite,
    // 기록 문서(docs)에 실제로 쓴 횟수, batch 횟수
    writes: 0,
    batches: 0,
    // 기록 문서를 쓰기 직전(batch면 시작 직전)에 부른다 (읽은 직후 다른 실행이 끼어드는 상황을 흉내 낼 때)
    beforeWrite: null,
    // 이 문자열이 든 SQL을 실패시킨다 (테이블이 없는 상황 등)
    failOn: null,
    // 실행한 SQL (D1 호출 횟수를 셀 때)
    sqls: [],
    all: (sql, ...args) => sqlite.prepare(sql).all(...args).map((r) => ({ ...r })),
    doc: () => sqlite.prepare("SELECT value FROM docs WHERE key = 'streams'").get()?.value,
    setDoc: (value) => sqlite.prepare("INSERT INTO docs (key, value) VALUES ('streams', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(value),
    prepare: (sql) => statement(sql, []),
    batch: async (stmts) => {
      db.batches++;
      await db.beforeWrite?.();
      const writes = db.writes;
      inBatch = true;
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        sqlite.exec('COMMIT');
        return out;
      } catch (e) {
        sqlite.exec('ROLLBACK');
        db.writes = writes;
        throw e;
      } finally {
        inBatch = false;
      }
    },
  };
  function statement(sql, args) {
    return {
      bind: (...a) => {
        if (a.some((x) => x === undefined)) throw new Error(`D1_TYPE_ERROR: undefined bind in ${sql}`);
        return statement(sql, a.map((x) => (x instanceof ArrayBuffer ? new Uint8Array(x) : x)));
      },
      first: async () => {
        db.sqls.push(sql);
        const row = sqlite.prepare(sql).get(...args);
        return row ? Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? [...v] : v])) : null;
      },
      run: async () => {
        db.sqls.push(sql);
        if (db.failOn && sql.includes(db.failOn)) throw new Error(`D1_ERROR: ${db.failOn}`);
        const isDocWrite = sql.startsWith('UPDATE docs');
        if (isDocWrite && !inBatch) await db.beforeWrite?.();
        const changes = Number(sqlite.prepare(sql).run(...args).changes);
        if (isDocWrite && changes) db.writes++;
        return { meta: { changes } };
      },
    };
  }

  return db;
}
