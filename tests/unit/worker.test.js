import { describe, expect, it, vi } from 'vitest';
import worker from '../../worker/index.js';
import { BACKFILL_EVERY_MIN, collect, loadDoc, saveDoc } from '../../worker/run.js';
import { sqliteD1 } from './d1.js';
import { CHANNEL_ID, emptyData } from '../../worker/collect.js';

// 실제 마이그레이션을 적용한 SQLite로 D1을 흉내 낸다
function fakeDb(initial) {
  const db = sqliteD1();
  if (initial) db.setDoc(JSON.stringify(initial));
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

  it('가장 최근에 찍은 링크 카드 key를 같은 쿼리로 읽는다', async () => {
    const db = fakeDb(emptyData('2026-10-01'));
    const card = db.sqlite.prepare('INSERT INTO og_cards (key, png, rendered_at) VALUES (?, ?, ?)');
    card.run('new', new Uint8Array([1]), '2026-10-19T00:00:00.000Z');
    card.run('old', new Uint8Array([1]), '2026-10-18T00:00:00.000Z');
    expect((await loadDoc(db)).cardKey).toBe('new');
    expect(db.sqls).toHaveLength(1);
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
    expect(env.DB.doc()).toBeUndefined();
  });

  it('읽은 뒤 다른 실행이 먼저 썼으면 이번 결과로 덮어쓰지 않는다', async () => {
    const env = { DB: fakeDb(emptyData('2026-10-01')) };
    const newer = JSON.stringify({ ...emptyData('2026-10-01'), checkedDays: ['2026-10-02'], live: true });
    env.DB.beforeWrite = () => env.DB.setDoc(newer);
    const warn = vi.fn();
    const r = await collect(env, { fetchImpl: chzzk(CLOSED), now: NOW, log: vi.fn(), warn });
    expect(r.changed).toBe(false);
    expect(env.DB.doc()).toBe(newer);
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

  describe('시청자 기록 (내부용 테이블)', () => {
    // 03:03 UTC = 12:03 KST, 표본 찍는 분
    const SAMPLE_NOW = Date.parse('2026-10-02T03:03:00Z');
    const MIN = 60000;
    const watched = (n, extra = {}) => ({ ...OPEN, concurrentUserCount: n, accumulateCount: 300 + n, ...extra });
    const stats = (db) => db.all('SELECT * FROM viewer_stats');
    const samples = (db) => db.all('SELECT * FROM viewer_samples');
    const run = (env, live, now) => collect(env, { fetchImpl: chzzk(live), now, log: vi.fn(), warn: vi.fn() });

    it('방송 중 매분 요약을 쌓고, 최종 누적은 끝난 뒤 채운다. 공개 문서에는 남기지 않는다', async () => {
      const env = { DB: fakeDb(emptyData('2026-10-01')) };
      await run(env, watched(10), NOW);
      await run(env, watched(30), NOW + MIN);
      await run(env, watched(20), NOW + 2 * MIN);
      expect(stats(env.DB)).toEqual([
        { open_date: OPEN.openDate, peak: 30, peak_at: '2026-10-02 12:02:00', sum: 60, count: 3, accumulated: 320, last_at: '2026-10-02 12:03:00' },
      ]);
      // 끝난 뒤 live-status가 주는 시청자 수(마지막 값)는 세지 않고, 최종 누적만 받는다
      const closed = { ...OPEN, status: 'CLOSE', closeDate: '2026-10-02 21:00:00', concurrentUserCount: 99, accumulateCount: 450 };
      await run(env, closed, NOW + 3 * MIN);
      expect(stats(env.DB)[0]).toMatchObject({ peak: 30, sum: 60, count: 3, accumulated: 450 });
      expect(env.DB.doc()).not.toContain('viewers');
      expect(env.DB.doc()).not.toContain('accumulate');
    });

    it('같은 분에 다시 돌면 두 번 세지 않는다', async () => {
      const env = { DB: fakeDb(emptyData('2026-10-01')) };
      await run(env, watched(10), NOW);
      // 기록을 되돌려 같은 분에 다시 저장이 일어나게 해도, 요약은 같은 분이라 건너뛴다
      env.DB.setDoc(JSON.stringify(emptyData('2026-10-01')));
      await run(env, watched(50), NOW);
      expect(stats(env.DB)[0]).toMatchObject({ peak: 10, sum: 10, count: 1 });
    });

    it('누적 시청자를 모르면 알던 값을 지우지 않는다', async () => {
      const env = { DB: fakeDb(emptyData('2026-10-01')) };
      await run(env, watched(10), NOW);
      await run(env, watched(12, { accumulateCount: undefined }), NOW + MIN);
      expect(stats(env.DB)[0]).toMatchObject({ count: 2, accumulated: 310 });
      await run(env, { ...OPEN, status: 'CLOSE', closeDate: '2026-10-02 21:00:00' }, NOW + 2 * MIN);
      expect(stats(env.DB)[0].accumulated).toBe(310);
    });

    it('방송 중 표본 시각이면 기록 저장과 같은 batch로 표본도 넣는다', async () => {
      const env = { DB: fakeDb(emptyData('2026-10-01')) };
      const log = vi.fn();
      await collect(env, { fetchImpl: chzzk(watched(42)), now: SAMPLE_NOW, log });
      expect(env.DB.batches).toBe(1);
      expect(samples(env.DB)).toEqual([{ at: '2026-10-02 12:03:00', open_date: OPEN.openDate, viewers: 42 }]);
      expect(JSON.parse(log.mock.calls[0][0]).viewers).toBe(42);
    });

    it('방송 중이 아니거나 시청자 수를 숨겼거나 형식이 이상하면 세지 않고, 수집은 그대로 한다', async () => {
      for (const live of [{ ...CLOSED, concurrentUserCount: 23 }, watched(42, { cvExposure: false }), watched('42'), watched(-1), { ...OPEN }]) {
        const env = { DB: fakeDb(emptyData('2026-10-01')) };
        const r = await run(env, live, SAMPLE_NOW);
        expect(r.changed).toBe(true);
        expect(stats(env.DB)).toEqual([]);
        expect(samples(env.DB)).toEqual([]);
        expect(env.DB.batches).toBe(0);
      }
    });

    it('기록이 그대로여도 표본은 따로 넣는다 (겹쳐 넣어도 하나만 남는다)', async () => {
      const env = { DB: fakeDb(emptyData('2026-10-01')) };
      await run(env, watched(42), SAMPLE_NOW);
      env.DB.sqlite.exec('DELETE FROM viewer_samples');
      const r = await run(env, watched(42), SAMPLE_NOW);
      expect(r.changed).toBe(false);
      expect(samples(env.DB)).toHaveLength(1);
      await run(env, watched(42), SAMPLE_NOW);
      expect(samples(env.DB)).toHaveLength(1);
    });

    it('batch가 실패하면 기록도 저장되지 않는다 (한 트랜잭션)', async () => {
      const env = { DB: fakeDb(emptyData('2026-10-01')) };
      env.DB.failOn = 'viewer_samples';
      await expect(run(env, watched(42), SAMPLE_NOW)).rejects.toThrow('viewer_samples');
      expect(env.DB.writes).toBe(0);
      expect(env.DB.doc()).toBe(JSON.stringify(emptyData('2026-10-01')));
      expect(stats(env.DB)).toEqual([]);
    });

    it('저장이 거절된 옛 실행은 요약을 건드리지 않는다 (종료 뒤 최종값을 덮지 않도록)', async () => {
      const env = { DB: fakeDb(emptyData('2026-10-01')) };
      await run(env, watched(10), NOW); // 12:01 방송 중
      // 12:02 실행이 늦어지는 사이 12:03 실행이 종료와 최종 누적을 먼저 저장한다
      const closed = { ...OPEN, status: 'CLOSE', closeDate: '2026-10-02 20:30:00', accumulateCount: 999 };
      env.DB.beforeWrite = async () => {
        env.DB.beforeWrite = null;
        await run(env, closed, NOW + 2 * MIN);
      };
      const late = await run(env, watched(50), NOW + MIN);
      expect(late.changed).toBe(false);
      expect(stats(env.DB)[0]).toMatchObject({ peak: 10, count: 1, accumulated: 999 });
      expect(JSON.parse(env.DB.doc()).live).toBe(false);
    });

    it('함께 저장할 때도 다른 실행이 먼저 썼으면 기록을 덮어쓰지 않는다', async () => {
      const db = fakeDb(emptyData('2026-10-01'));
      const { raw } = await loadDoc(db);
      db.setDoc(JSON.stringify(emptyData('2026-09-30')));
      const extra = [db.prepare('INSERT OR IGNORE INTO viewer_samples (at, open_date, viewers) VALUES (?, ?, ?)').bind('2026-10-02 12:03:00', OPEN.openDate, 1)];
      expect(await saveDoc(db, emptyData('2026-10-02'), raw, extra)).toBe(false);
      expect((await loadDoc(db)).data.since).toBe('2026-09-30');
    });
  });

  it('방송 중에는 종료 시각을 고칠 방송이 없으면 보충을 건너뛴다 (CPU 여유가 적어서)', async () => {
    const env = { DB: fakeDb(emptyData('2026-10-01')) };
    const f = chzzk(OPEN);
    const r = await collect(env, { fetchImpl: f, now: BACKFILL_NOW, log: vi.fn() });
    expect(r.data.live).toBe(true);
    expect(f.mock.calls.some(([u]) => u.includes('/videos'))).toBe(false);
  });

  it('방송 중이어도 끊겼다 다시 켜 종료 시각을 모르는 방송이 있으면 보충한다', async () => {
    const ended = { openDate: '2026-10-02 10:00:00', closeDate: null, title: 'A', category: null, ended: true };
    const env = { DB: fakeDb({ ...emptyData('2026-10-01'), streams: [ended] }) };
    const f = chzzk({ ...OPEN, openDate: '2026-10-02 11:00:00' });
    await collect(env, { fetchImpl: f, now: BACKFILL_NOW, log: vi.fn() });
    expect(f.mock.calls.some(([u]) => u.includes('/videos'))).toBe(true);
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
    expect(JSON.parse(env.DB.doc()).checkedDays).toContain('2026-10-02');
    expect(env.DB.all('SELECT * FROM follower_snapshots')).toEqual([{ date: '2026-10-02', taken_at: '2026-10-02 12:01:00', count: 1167 }]);
    expect(log.mock.calls.map(([m]) => JSON.parse(m).message)).toContain('팔로워 기록');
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
    expect(JSON.parse(env.DB.doc()).checkedDays).toContain('2026-10-02');
    expect(env.DB.all('SELECT * FROM follower_snapshots')).toEqual([]);
    expect(warn.mock.calls.map(([m]) => JSON.parse(m).message)).toContain('팔로워 기록 실패');
  });
});
