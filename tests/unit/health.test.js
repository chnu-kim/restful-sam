import { describe, expect, it } from 'vitest';
import { LIVE_STALE_MS, healthProblems } from '../../scripts/check-health.mjs';

// 2026-12-12 09:00 KST
const NOW = Date.parse('2026-12-12T00:00:00Z');
const base = { since: '2026-09-24', streams: [], live: false, checkedDays: ['2026-12-11', '2026-12-12'] };

describe('수집 상태 점검', () => {
  it('오늘(KST) 수집했으면 정상', () => {
    expect(healthProblems(base, NOW)).toEqual([]);
  });

  it('오늘 수집 기록이 없으면 알린다 (KST 자정을 넘긴 직후 UTC로는 전날이어도 KST로 본다)', () => {
    expect(healthProblems({ ...base, checkedDays: ['2026-12-11'] }, NOW)).toEqual(['오늘(2026-12-12) 수집 기록이 없습니다. 마지막 수집일: 2026-12-11']);
    expect(healthProblems({ ...base, checkedDays: [] }, NOW)[0]).toContain('없음');
    expect(healthProblems({ ...base, checkedDays: ['2026-12-12'] }, Date.parse('2026-12-11T15:30:00Z'))).toEqual([]);
  });

  it('방송 중인데 마지막 확인이 오래됐거나 없으면 알린다', () => {
    const live = (at) => ({ ...base, live: true, liveCheckedAt: at });
    expect(healthProblems(live(new Date(NOW - 60_000).toISOString()), NOW)).toEqual([]);
    expect(healthProblems(live(new Date(NOW - LIVE_STALE_MS - 1).toISOString()), NOW)).toHaveLength(1);
    expect(healthProblems(live(undefined), NOW)[0]).toContain('없음');
  });
});
