import { describe, expect, it, vi } from 'vitest';
import { CHANNEL_ID } from '../../worker/collect.js';
import { isFollowerMinute, snapshotFollowers } from '../../worker/followers.js';
import { sqliteD1 } from './d1.js';

const at = (kst) => Date.parse(kst.replace(' ', 'T') + '+09:00');
const respond = (content, status = 200) => vi.fn(async () => new Response(JSON.stringify({ code: 200, content }), { status }));

const snapshots = (db) => db.all('SELECT * FROM follower_snapshots');

describe('팔로워 기록', () => {
  it('KST 00:01과 12:01에만 찍는다', () => {
    expect(isFollowerMinute(at('2026-10-02 00:01:00'))).toBe(true);
    expect(isFollowerMinute(at('2026-10-02 12:01:30'))).toBe(true);
    expect(isFollowerMinute(at('2026-10-02 00:02:00'))).toBe(false);
    expect(isFollowerMinute(at('2026-10-02 01:01:00'))).toBe(false);
  });

  it('찍을 시각이 아니면 호출하지 않는다', async () => {
    const fetchImpl = respond({ followerCount: 1 });
    expect(await snapshotFollowers({ DB: sqliteD1() }, { fetchImpl, now: at('2026-10-02 00:03:00') })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('날짜마다 처음 찍은 값만 남는다 (00:01이 성공하면 12:01 값은 버린다)', async () => {
    const env = { DB: sqliteD1() };
    const fetchImpl = respond({ followerCount: 1167 });
    expect(await snapshotFollowers(env, { fetchImpl, now: at('2026-10-02 00:01:00'), serviceBase: 'http://svc' })).toEqual({ date: '2026-10-02', count: 1167 });
    expect(fetchImpl).toHaveBeenCalledWith(`http://svc/v1/channels/${CHANNEL_ID}`, expect.anything());
    await snapshotFollowers(env, { fetchImpl: respond({ followerCount: 1170 }), now: at('2026-10-02 12:01:00') });
    expect(snapshots(env.DB)).toEqual([{ date: '2026-10-02', taken_at: '2026-10-02 00:01:00', count: 1167 }]);
  });

  it('형식이 이상하거나 조회에 실패하면 throw하고 아무것도 남기지 않는다', async () => {
    const now = at('2026-10-02 00:01:00');
    for (const [fetchImpl, msg] of [
      [respond({ followerCount: '1167' }), '형식 이상'],
      [respond({ followerCount: -1 }), '형식 이상'],
      [respond({}, 503), '503'],
    ]) {
      const env = { DB: sqliteD1() };
      await expect(snapshotFollowers(env, { fetchImpl, now })).rejects.toThrow(msg);
      expect(snapshots(env.DB)).toEqual([]);
    }
  });
});
