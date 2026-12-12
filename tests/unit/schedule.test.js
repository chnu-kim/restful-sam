import { describe, expect, it } from 'vitest';
import { isCardMinute } from '../../worker/card.js';
import { isFollowerMinute } from '../../worker/followers.js';
import { isBackfillMinute } from '../../worker/run.js';
import { isSampleMinute } from '../../worker/viewers.js';

// 무료 플랜 CPU 한도(10ms) 때문에 무거운 부가 작업이 한 실행에 겹치지 않도록 분을 나눠 둔다.
// 운영 코드의 판정 함수로 KST 하루 1440분을 모두 돌려 본다
const MIN = 60000;
const DAY = Array.from({ length: 1440 }, (_, i) => Date.parse('2026-10-02T00:00:00+09:00') + i * MIN);
const minutes = (is) => DAY.filter(is);

describe('부가 작업 실행 분', () => {
  it('다시보기 보충은 10분에 한 번, 링크 카드·시청자 표본과 같은 분에 돌지 않는다', () => {
    const backfill = minutes(isBackfillMinute);
    expect(backfill).toHaveLength(144);
    expect(backfill.filter(isCardMinute)).toEqual([]);
    expect(backfill.filter(isSampleMinute)).toEqual([]);
  });

  it('시청자 표본은 5분에 한 번 찍는다 (링크 카드와는 반쯤 겹칠 수밖에 없어 허용한다)', () => {
    expect(minutes(isSampleMinute)).toHaveLength(288);
    expect(minutes(isCardMinute)).toHaveLength(720);
  });

  it('팔로워 기록은 하루 두 번, 다른 부가 작업과 같은 분에 돌지 않는다', () => {
    const followers = minutes(isFollowerMinute);
    expect(followers).toHaveLength(2);
    expect(followers.filter((t) => isCardMinute(t) || isBackfillMinute(t) || isSampleMinute(t))).toEqual([]);
  });
});
