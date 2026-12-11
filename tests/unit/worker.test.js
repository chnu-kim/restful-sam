import { describe, expect, it, vi } from 'vitest';
import worker from '../../worker/index.js';
import { BACKFILL_EVERY_MIN, BACKFILL_PHASE_MIN, SAMPLE_EVERY_MIN, SAMPLE_PHASE_MIN, collect, loadDoc, saveDoc } from '../../worker/run.js';
import { CHANNEL_ID, emptyData } from '../../worker/collect.js';
import { CARD_EVERY_MIN } from '../../worker/card.js';

// D1 스텁: docs 테이블을 Map으로, viewer_samples를 at 키 Map으로 흉내 낸다. UPDATE는 WHERE value = ? 조건까지 지킨다.
// batch는 실제 D1처럼 한 트랜잭션이라, 하나라도 실패하면(failInsert) 앞의 쓰기도 되돌린다
const UPDATE_SQL = 'UPDATE docs SET value = ? WHERE key = ? AND value = ?';
const INSERT_SQL = 'INSERT OR IGNORE INTO viewer_samples (at, open_date, viewers) VALUES (?, ?, ?)';
const FOLLOWER_SQL = 'INSERT OR IGNORE INTO follower_snapshots (date, taken_at, count) VALUES (?, ?, ?)';
function fakeDb(initial) {
  const rows = new Map(initial ? [['streams', JSON.stringify(initial)]] : []);
  const samples = new Map();
  const followers = new Map();
  const db = {
    rows,
    samples,
    followers,
    writes: 0,
    batches: 0,
    failInsert: false,
    // 읽은 직후 다른 실행이 끼어드는 상황을 흉내 낼 때 쓴다
    beforeWrite: null,
    prepare: (sql) => ({
      bind: (...args) => ({
        first: async () => (rows.has(args[0]) ? { value: rows.get(args[0]) } : null),
        run: async () => {
          if (sql === FOLLOWER_SQL) {
            const [date, takenAt, count] = args;
            if (!followers.has(date)) followers.set(date, { takenAt, count });
            return { meta: { changes: 1 } };
          }
          if (sql === INSERT_SQL) {
            if (db.failInsert) throw new Error('no such table: viewer_samples');
            const [at, openDate, viewers] = args;
            if (samples.has(at)) return { meta: { changes: 0 } };
            samples.set(at, { openDate, viewers });
            return { meta: { changes: 1 } };
          }
          expect(sql).toBe(UPDATE_SQL);
          db.beforeWrite?.();
          const [value, key, prev] = args;
          if (rows.get(key) !== prev) return { meta: { changes: 0 } };
          rows.set(key, value);
          db.writes++;
          return { meta: { changes: 1 } };
        },
      }),
    }),
    batch: async (stmts) => {
      db.batches++;
      const before = { rows: new Map(rows), samples: new Map(samples), writes: db.writes };
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        return out;
      } catch (e) {
        rows.clear(); before.rows.forEach((v, k) => rows.set(k, v));
        samples.clear(); before.samples.forEach((v, k) => samples.set(k, v));
        db.writes = before.writes;
        throw e;
      }
    },
  };
  return db;
}

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status });
const CLOSED = { status: 'CLOSE', openDate: '2026-09-25 08:49:35', closeDate: '2026-09-25 15:24:35', liveTitle: '포더킹2', liveCategoryValue: '포 더 킹 2' };
const OPEN = { status: 'OPEN', openDate: '2026-10-02 20:00:00', closeDate: null, liveTitle: '저챗', liveCategoryValue: 'talk' };
// 다시보기 보충 시각이 아닌 시각
const NOW = Date.parse('2026-10-02T03:01:00Z');
const BACKFILL_NOW = Date.parse('2026-10-02T03:15:00Z');

const chzzk = (live, { videos = { code: 200, content: { data: [] } }, videosStatus = 200 } = {}) =>
  vi.fn(async (url) => (url.includes('/videos') ? jsonResponse(videos, videosStatus) : jsonResponse({ code: 200, content: live })));

describe('loadDoc / saveDoc', () => {
  it('문서가 없으면 null, 있으면 원문과 함께 읽는다', async () => {
    expect(await loadDoc(fakeDb())).toBeNull();
    const d = emptyData('2026-10-01');
    expect(await loadDoc(fakeDb(d))).toEqual({ raw: JSON.stringify(d), data: d, cardKey: null });
  });

  it('읽은 뒤 바뀌지 않았을 때만 쓴다', async () => {
    const db = fakeDb(emptyData('2026-10-01'));
    const { raw } = await loadDoc(db);
    expect(await saveDoc(db, emptyData('2026-10-02'), raw)).toBe(true);
    expect(await saveDoc(db, emptyData('2026-10-03'), raw)).toBe(false); // raw가 이미 옛 값
    expect((await loadDoc(db)).data.since).toBe('2026-10-02');
  });

  it('형식이 깨진 문서는 throw한다 (덮어쓰지 않도록)', async () => {
    await expect(loadDoc(fakeDb({ streams: 'x' }))).rejects.toThrow('형식');
  });
});

describe('collect', () => {
  it('바뀌었으면 쓰고, 같은 결과면 다시 쓰지 않는다', async () => {
    const env = { DB: fakeDb(emptyData('2026-10-01')) };
    const log = vi.fn();
    const first = await collect(env, { fetchImpl: chzzk(CLOSED), now: NOW, log });
    expect(first.changed).toBe(true);
    expect(first.data).toMatchObject({ since: '2026-10-01', checkedDays: ['2026-10-02'], live: false });
    expect(JSON.parse(log.mock.lastCall[0])).toEqual({ message: '갱신됨', status: 'CLOSE', openDate: CLOSED.openDate, live: false, viewers: null });
    const second = await collect(env, { fetchImpl: chzzk(CLOSED), now: NOW + 60000, log });
    expect(second.changed).toBe(false);
    expect(env.DB.writes).toBe(1);
    expect(JSON.parse(log.mock.lastCall[0]).message).toBe('변경 없음');
  });

  it('D1에 기록이 없으면 빈 기록을 만들지 않고 실패한다 (지난 기록 보호)', async () => {
    const env = { DB: fakeDb() };
    await expect(collect(env, { fetchImpl: chzzk(CLOSED), now: NOW })).rejects.toThrow('시드');
    expect(env.DB.rows.size).toBe(0);
  });

  it('읽은 뒤 다른 실행이 먼저 썼으면 이번 결과로 덮어쓰지 않는다', async () => {
    const env = { DB: fakeDb(emptyData('2026-10-01')) };
    const newer = JSON.stringify({ ...emptyData('2026-10-01'), checkedDays: ['2026-10-02'], live: true });
    env.DB.beforeWrite = () => env.DB.rows.set('streams', newer);
    const warn = vi.fn();
    const r = await collect(env, { fetchImpl: chzzk(CLOSED), now: NOW, log: vi.fn(), warn });
    expect(r.changed).toBe(false);
    expect(env.DB.rows.get('streams')).toBe(newer);
    expect(JSON.parse(warn.mock.lastCall[0]).message).toBe('그 사이 다른 실행이 기록을 바꿔 이번 결과는 저장하지 않습니다');
  });

  it('방송 중이면 매번 확인 시각을 남긴다', async () => {
    const env = { DB: fakeDb(emptyData('2026-10-01')) };
    const r = await collect(env, { fetchImpl: chzzk(OPEN), now: NOW, log: vi.fn() });
    expect(r.data.liveCheckedAt).toBe(new Date(NOW).toISOString());
    expect(r.data.streams[0].seenAt).toBe('2026-10-02 12:01:00');
  });

  it('조회에 실패하면 기록을 건드리지 않는다', async () => {
    const env = { DB: fakeDb(emptyData('2026-10-01')) };
    await expect(collect(env, { fetchImpl: vi.fn(async () => new Response('', { status: 503 })), now: NOW })).rejects.toThrow('503');
    expect(env.DB.writes).toBe(0);
  });

  it('시각 형식이 이상하면 조회 실패처럼 기록을 건드리지 않는다 (checkedDays도 남기지 않음)', async () => {
    const env = { DB: fakeDb(emptyData('2026-10-01')) };
    await expect(collect(env, { fetchImpl: chzzk({ ...CLOSED, openDate: '2026-09-25T08:49:35Z' }), now: NOW })).rejects.toThrow('형식 이상');
    expect(env.DB.writes).toBe(0);
  });

  it(`다시보기 보충은 ${BACKFILL_EVERY_MIN}분에 한 번만 하고, 실패해도 경고만 남긴다`, async () => {
    const env = { DB: fakeDb(emptyData('2026-10-01')) };
    const f = chzzk(CLOSED, { videosStatus: 503 });
    await collect(env, { fetchImpl: f, now: NOW, log: vi.fn() });
    expect(f.mock.calls.some(([u]) => u.includes('/videos'))).toBe(false);
    const warn = vi.fn();
    const r = await collect(env, { fetchImpl: f, now: BACKFILL_NOW, log: vi.fn(), warn });
    expect(JSON.parse(warn.mock.lastCall[0])).toEqual({ message: '다시보기 보충 실패', error: 'videos HTTP 503' });
    expect(r.data.streams).toHaveLength(1);
  });

  it('보충은 링크 카드 확인과 같은 분에 돌지 않는다 (한 실행의 CPU를 10ms 안에 두려고)', () => {
    const minutes = Array.from({ length: 120 }, (_, m) => m).filter((m) => m % BACKFILL_EVERY_MIN === BACKFILL_PHASE_MIN);
    expect(minutes).toHaveLength(120 / BACKFILL_EVERY_MIN);
    expect(minutes.filter((m) => m % CARD_EVERY_MIN === 0)).toEqual([]);
  });

  describe('시청자 표본', () => {
    // 03:03 UTC = 12:03 KST, 표본 찍는 분
    const SAMPLE_NOW = Date.parse('2026-10-02T03:03:00Z');
    const WATCHED = { ...OPEN, concurrentUserCount: 42, accumulateCount: 300 };

    it(`${SAMPLE_EVERY_MIN}분에 한 번, 보충과 다른 분에 찍는다`, () => {
      const minutes = Array.from({ length: 60 }, (_, m) => m).filter((m) => m % SAMPLE_EVERY_MIN === SAMPLE_PHASE_MIN);
      expect(minutes).toHaveLength(60 / SAMPLE_EVERY_MIN);
      expect(minutes.filter((m) => m % BACKFILL_EVERY_MIN === BACKFILL_PHASE_MIN)).toEqual([]);
    });

    it('방송 중 표본 시각이면 기록 저장과 같은 batch로 넣는다', async () => {
      const env = { DB: fakeDb(emptyData('2026-10-01')) };
      const log = vi.fn();
      await collect(env, { fetchImpl: chzzk(WATCHED), now: SAMPLE_NOW, log });
      expect(env.DB.batches).toBe(1);
      expect([...env.DB.samples]).toEqual([['2026-10-02 12:03:00', { openDate: OPEN.openDate, viewers: 42 }]]);
      expect(JSON.parse(log.mock.calls[0][0]).viewers).toBe(42);
    });

    it('표본 시각이 아니거나, 방송 중이 아니거나, 시청자 수를 숨겼으면 찍지 않는다', async () => {
      for (const [live, now] of [
        [WATCHED, NOW],
        [{ ...CLOSED, concurrentUserCount: 23 }, SAMPLE_NOW],
        [{ ...WATCHED, cvExposure: false }, SAMPLE_NOW],
      ]) {
        const env = { DB: fakeDb(emptyData('2026-10-01')) };
        await collect(env, { fetchImpl: chzzk(live), now, log: vi.fn() });
        expect(env.DB.samples.size).toBe(0);
        expect(env.DB.batches).toBe(0);
      }
    });

    it('기록이 그대로여도 표본은 따로 넣는다', async () => {
      const env = { DB: fakeDb(emptyData('2026-10-01')) };
      await collect(env, { fetchImpl: chzzk(WATCHED), now: SAMPLE_NOW, log: vi.fn() });
      env.DB.samples.clear();
      // 같은 분에 다시 돌면 기록은 같지만 표본은 넣는다 (겹쳐 넣어도 하나만 남는다)
      const r = await collect(env, { fetchImpl: chzzk(WATCHED), now: SAMPLE_NOW, log: vi.fn() });
      expect(r.changed).toBe(false);
      expect(env.DB.samples.size).toBe(1);
    });

    it('batch가 실패하면 기록도 저장되지 않는다 (한 트랜잭션)', async () => {
      const env = { DB: fakeDb(emptyData('2026-10-01')) };
      env.DB.failInsert = true;
      await expect(collect(env, { fetchImpl: chzzk(WATCHED), now: SAMPLE_NOW, log: vi.fn() })).rejects.toThrow('viewer_samples');
      expect(env.DB.writes).toBe(0);
    });

    it('표본과 함께 저장할 때도 다른 실행이 먼저 썼으면 덮어쓰지 않는다', async () => {
      const db = fakeDb(emptyData('2026-10-01'));
      const { raw } = await loadDoc(db);
      db.rows.set('streams', JSON.stringify(emptyData('2026-09-30')));
      expect(await saveDoc(db, emptyData('2026-10-02'), raw, { at: '2026-10-02 12:03:00', openDate: OPEN.openDate, viewers: 1 })).toBe(false);
      expect((await loadDoc(db)).data.since).toBe('2026-09-30');
    });
  });

  it('보충 시각이면 다시보기로 놓친 방송을 더한다', async () => {
    const env = { DB: fakeDb(emptyData('2026-09-24')) };
    const videos = { code: 200, content: { data: [{ videoNo: 1, videoType: 'REPLAY', publishDate: '2026-09-24 16:23:02', duration: 30092, videoTitle: 'v1' }] } };
    const f = vi.fn(async (url) => {
      if (url.includes('/videos?')) return jsonResponse(videos);
      if (url.includes('/v3/videos/1')) return jsonResponse({ code: 200, content: { liveOpenDate: '2026-09-24 07:55:37' } });
      return jsonResponse({ code: 200, content: CLOSED });
    });
    const r = await collect(env, { fetchImpl: f, now: BACKFILL_NOW, serviceBase: 'http://svc', log: vi.fn() });
    expect(r.data.streams.map((s) => s.openDate)).toEqual(['2026-09-24 07:55:37', CLOSED.openDate]);
  });
});

describe('Worker 핸들러', () => {
  it('/data/streams.json은 D1의 최신 기록을 캐시 없이 내보낸다', async () => {
    const data = emptyData('2026-10-01');
    const res = await worker.fetch(new Request('https://x/data/streams.json'), { DB: fakeDb(data) });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Content-Type')).toContain('application/json');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(await res.json()).toEqual(data);
  });

  it('기록이 없으면 404', async () => {
    const res = await worker.fetch(new Request('https://x/data/streams.json'), { DB: fakeDb() });
    expect(res.status).toBe(404);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('그 외 경로는 정적 자산으로 넘긴다', async () => {
    const ASSETS = { fetch: vi.fn(async () => new Response('page')) };
    const req = new Request('https://x/favicon.svg');
    const res = await worker.fetch(req, { ASSETS });
    expect(ASSETS.fetch).toHaveBeenCalledWith(req);
    expect(await res.text()).toBe('page');
  });

  it('예약 실행은 그 시각으로 수집해 waitUntil에 맡긴다', async () => {
    const env = { DB: fakeDb(emptyData('2026-10-01')) };
    // NOW(12:01 KST)는 팔로워를 찍는 분이기도 하다
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      url.endsWith(`/channels/${CHANNEL_ID}`) ? jsonResponse({ code: 200, content: { followerCount: 1167 } }) : jsonResponse({ code: 200, content: CLOSED }),
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const waits = [];
    await worker.scheduled({ scheduledTime: NOW }, env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    expect(JSON.parse(env.DB.rows.get('streams')).checkedDays).toContain('2026-10-02');
    expect(env.DB.followers.get('2026-10-02')).toEqual({ takenAt: '2026-10-02 12:01:00', count: 1167 });
    expect(log.mock.calls.map(([m]) => JSON.parse(m).message)).toContain('팔로워 기록');
    spy.mockRestore();
    log.mockRestore();
  });

  it('팔로워 기록이 실패해도 방송 수집은 저장되고 경고만 남는다', async () => {
    const env = { DB: fakeDb(emptyData('2026-10-01')) };
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      url.endsWith(`/channels/${CHANNEL_ID}`) ? new Response('', { status: 503 }) : jsonResponse({ code: 200, content: CLOSED }),
    );
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const waits = [];
    await worker.scheduled({ scheduledTime: NOW }, env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    expect(JSON.parse(env.DB.rows.get('streams')).checkedDays).toContain('2026-10-02');
    expect(env.DB.followers.size).toBe(0);
    expect(warn.mock.calls.map(([m]) => JSON.parse(m).message)).toContain('팔로워 기록 실패');
    spy.mockRestore();
    warn.mockRestore();
  });
});
