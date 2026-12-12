// 방송 중 시청자 기록. 공개 문서(/data/streams.json)와 그 백업에 넣지 않고 D1 별도 테이블에만 둔다 (내부용).
// - viewer_stats: 방송별 요약 (최고·평균용 합계와 횟수·누적). 매분 읽지 않고 upsert 한 번으로 쌓는다
// - viewer_samples: 그래프용으로 5분마다 찍은 시청자 수
import { formatKst, liveAccumulated, liveViewers } from './collect.js';

// 링크 카드(짝수 분)와는 반쯤 겹칠 수밖에 없지만, 다시보기 보충(5·15·25…분)과는 겹치지 않게 3·8·13…분에 찍는다
export const SAMPLE_EVERY_MIN = 5;
export const SAMPLE_PHASE_MIN = 3;
export const isSampleMinute = (now) => Math.floor(now / 60000) % SAMPLE_EVERY_MIN === SAMPLE_PHASE_MIN;

// 표본은 찍은 분(at)이 키라 겹친 실행이 같이 넣어도 하나만 남는다
export const SAMPLE_SQL = 'INSERT OR IGNORE INTO viewer_samples (at, open_date, viewers) VALUES (?, ?, ?)';

// 요약은 같은 batch의 기록 저장이 받아들여졌을 때만 쓴다. 저장이 거절돼도(0행 UPDATE) batch는 실패하지 않으므로,
// 방금 쓴 기록 문서가 D1에 그대로 있는지로 확인한다. 겹친 실행 중 늦게 끝난 옛 실행이 종료 뒤 최종값을 덮지 않도록
const SAVED = "EXISTS (SELECT 1 FROM docs WHERE key = 'streams' AND value = ?)";

// SET의 오른쪽은 모두 갱신 전 값으로 계산되므로 peak_at이 peak보다 먼저 와도 옛 peak와 비교한다.
// 같은 분에 다시 돌면(last_at이 같으면) 평균이 치우치지 않도록 건너뛴다. 누적은 모를 때 알던 값을 지우지 않는다
export const STATS_SQL = `INSERT INTO viewer_stats (open_date, peak, peak_at, sum, count, accumulated, last_at) SELECT ?, ?, ?, ?, 1, ?, ? WHERE ${SAVED}
ON CONFLICT(open_date) DO UPDATE SET
  peak_at = CASE WHEN excluded.peak > viewer_stats.peak THEN excluded.peak_at ELSE viewer_stats.peak_at END,
  peak = MAX(viewer_stats.peak, excluded.peak),
  sum = viewer_stats.sum + excluded.sum,
  count = viewer_stats.count + 1,
  accumulated = COALESCE(excluded.accumulated, viewer_stats.accumulated),
  last_at = excluded.last_at
WHERE excluded.last_at > viewer_stats.last_at`;

// 방송이 끝난 뒤 처음 저장할 때 최종 누적 시청자를 채운다. 방송 중에 본 적 없는 방송이면 고칠 행이 없어 아무 일도 없다
export const FINAL_SQL = `UPDATE viewer_stats SET accumulated = ? WHERE open_date = ? AND ${SAVED}`;

// 이번 실행의 시청자 쓰기. withSave는 기록 저장과 같은 batch로 넣고(savedRaw: 그 batch가 쓸 기록 문서 원문), sample은 기록이 그대로여도 넣는다.
// 표본은 그 분의 값이라 겹친 실행이 넣어도 틀리지 않는다.
// batch는 한 트랜잭션이라 여기서 실패하면 기록도 저장되지 않으므로, bind할 값이 모두 있을 때만 만든다 (D1은 undefined를 거부한다)
export function viewerWrites(db, live, now, savedRaw) {
  const minute = Math.floor(now / 60000);
  const at = formatKst(minute * 60000);
  const viewers = liveViewers(live);
  const accumulated = liveAccumulated(live);
  const withSave = [];
  let sample = null;
  if (live.openDate && viewers !== null) {
    withSave.push(db.prepare(STATS_SQL).bind(live.openDate, viewers, at, viewers, accumulated, at, savedRaw));
    if (isSampleMinute(now)) sample = db.prepare(SAMPLE_SQL).bind(at, live.openDate, viewers);
  } else if (live.openDate && live.status !== 'OPEN' && accumulated !== null) {
    withSave.push(db.prepare(FINAL_SQL).bind(accumulated, live.openDate, savedRaw));
  }
  return { viewers, withSave, sample };
}
