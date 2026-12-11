// 삼덕이 채널 팔로워 수를 KST 날짜마다 한 번 D1(follower_snapshots)에 남긴다. 사이트에는 내보내지 않는다.
// 부가 기능이라 방송 수집과 따로 돌고, 실패해도 수집에 영향을 주지 않는다. 부수효과(fetch, 현재 시각)는 주입받는다
import { CHANNEL_ID, DEFAULT_SERVICE_BASE, fetchContent, formatKst, todayKst } from './collect.js';

const KST_OFFSET_MIN = 9 * 60;
// 하루 두 번(KST 00:01, 12:01) 찍고 날짜마다 처음 성공한 값만 남긴다. 00:01이 실패하면 12:01에 다시 찍는 셈이다.
// 링크 카드(짝수 분), 다시보기 보충(5·15·25…분), 시청자 표본(3·8·13…분)과 같은 분에 돌지 않도록 끝자리 1인 분을 쓴다
export const FOLLOWER_MINUTES_KST = [1, 12 * 60 + 1];

export const isFollowerMinute = (now) => FOLLOWER_MINUTES_KST.includes((Math.floor(now / 60000) + KST_OFFSET_MIN) % 1440);

// 찍었으면 { date, count }, 찍을 시각이 아니면 null. 응답 형식이 이상하면 throw한다 (호출한 쪽에서 경고만 남긴다)
export async function snapshotFollowers(env, { fetchImpl = fetch, now = Date.now(), serviceBase = DEFAULT_SERVICE_BASE } = {}) {
  if (!isFollowerMinute(now)) return null;
  const channel = await fetchContent(fetchImpl, `${serviceBase}/v1/channels/${CHANNEL_ID}`, 'channel');
  const count = channel.followerCount;
  if (!Number.isInteger(count) || count < 0) throw new Error(`followerCount 형식 이상: ${JSON.stringify(count)}`);
  const date = todayKst(now);
  await env.DB.prepare('INSERT OR IGNORE INTO follower_snapshots (date, taken_at, count) VALUES (?, ?, ?)')
    .bind(date, formatKst(now), count)
    .run();
  return { date, count };
}
