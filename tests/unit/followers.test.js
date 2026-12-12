import { describe, expect, it, vi } from 'vitest';
import { CHANNEL_ID } from '../../worker/collect.js';
import { FOLLOWER_MINUTES_KST, isFollowerMinute, snapshotFollowers } from '../../worker/followers.js';
import { BACKFILL_EVERY_MIN, BACKFILL_PHASE_MIN } from '../../worker/run.js';
import { SAMPLE_EVERY_MIN, SAMPLE_PHASE_MIN } from '../../worker/viewers.js';
import { CARD_EVERY_MIN } from '../../worker/card.js';

const at = (kst) => Date.parse(kst.replace(' ', 'T') + '+09:00');
const respond = (content, status = 200) => vi.fn(async () => new Response(JSON.stringify({ code: 200, content }), { status }));

// follower_snapshots만 흉내 낸다. INSERT OR IGNORE라 날짜마다 처음 값만 남는다
function fakeDb() {
  const rows = new Map();
  return {
    rows,
    prepare: (sql) => ({
      bind: (date, takenAt, count) => ({
        run: async () => {
          expect(sql).toBe('INSERT OR IGNORE INTO follower_snapshots (date, taken_at, count) VALUES (?, ?, ?)');
          if (!rows.has(date)) rows.set(date, { takenAt, count });
          return { meta: { changes: 1 } };
        },
      }),
    }),
  };
}

describe('팔로워 기록', () => {
  it('KST 00:01과 12:01에만 찍는다', () => {
    expect(isFollowerMinute(at('2026-10-02 00:01:00'))).toBe(true);
    expect(isFollowerMinute(at('2026-10-02 12:01:30'))).toBe(true);
    expect(isFollowerMinute(at('2026-10-02 00:02:00'))).toBe(false);
    expect(isFollowerMinute(at('2026-10-02 01:01:00'))).toBe(false);
  });

  it('링크 카드·다시보기 보충·시청자 표본과 같은 분에 돌지 않는다 (한 실행의 CPU를 10ms 안에 두려고)', () => {
    for (const m of FOLLOWER_MINUTES_KST) {
      // 매시 분은 UTC든 KST든 같다 (9시간 차이)
      expect(m % CARD_EVERY_MIN).not.toBe(0);
      expect(m % BACKFILL_EVERY_MIN).not.toBe(BACKFILL_PHASE_MIN);
      expect(m % SAMPLE_EVERY_MIN).not.toBe(SAMPLE_PHASE_MIN);
    }
  });

  it('찍을 시각이 아니면 호출하지 않는다', async () => {
    const fetchImpl = respond({ followerCount: 1 });
    expect(await snapshotFollowers({ DB: fakeDb() }, { fetchImpl, now: at('2026-10-02 00:03:00') })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('날짜마다 처음 찍은 값만 남는다 (00:01이 성공하면 12:01 값은 버린다)', async () => {
    const env = { DB: fakeDb() };
    const fetchImpl = respond({ followerCount: 1167 });
    expect(await snapshotFollowers(env, { fetchImpl, now: at('2026-10-02 00:01:00'), serviceBase: 'http://svc' })).toEqual({ date: '2026-10-02', count: 1167 });
    expect(fetchImpl).toHaveBeenCalledWith(`http://svc/v1/channels/${CHANNEL_ID}`, expect.anything());
    await snapshotFollowers(env, { fetchImpl: respond({ followerCount: 1170 }), now: at('2026-10-02 12:01:00') });
    expect(env.DB.rows.get('2026-10-02')).toEqual({ takenAt: '2026-10-02 00:01:00', count: 1167 });
  });

  it('형식이 이상하거나 조회에 실패하면 throw하고 아무것도 남기지 않는다', async () => {
    const now = at('2026-10-02 00:01:00');
    for (const [fetchImpl, msg] of [
      [respond({ followerCount: '1167' }), '형식 이상'],
      [respond({ followerCount: -1 }), '형식 이상'],
      [respond({}, 503), '503'],
    ]) {
      const env = { DB: fakeDb() };
      await expect(snapshotFollowers(env, { fetchImpl, now })).rejects.toThrow(msg);
      expect(env.DB.rows.size).toBe(0);
    }
  });
});
