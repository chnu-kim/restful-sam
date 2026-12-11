// D1에 저장된 방송 기록 읽기·쓰기와 한 번의 수집. Worker 진입 파일(index.js)은 핸들러만 export해야 해서 여기 둔다
import { applyLiveStatus, backfillFromReplays, fetchLiveStatus, formatKst, liveViewers, todayKst, validateData } from './collect.js';

const DOC_KEY = 'streams';
// 다시보기 보충은 보조 수단이라 10분에 한 번만 한다 (비공식 API 호출을 줄이려고)
export const BACKFILL_EVERY_MIN = 10;
// 짝수 분의 링크 카드 확인(card.js)과 한 실행에 겹치면 CPU 10ms 한도를 넘기 쉬워, 5·15·25…분에 돈다
export const BACKFILL_PHASE_MIN = 5;
// 시청자 그래프용 표본은 5분에 한 번 남긴다. 보충(5·15·25…분)과 겹치지 않게 3·8·13…분에 찍는다
export const SAMPLE_EVERY_MIN = 5;
export const SAMPLE_PHASE_MIN = 3;

// 저장된 원문(raw)도 함께 돌려줘, 저장할 때 그 사이 다른 실행이 바꿨는지 비교한다.
// 가장 최근 링크 카드의 key(cardKey)도 같은 쿼리로 읽는다. cron 한 번의 D1 호출을 줄여 CPU 10ms 한도 안에 두려고
export async function loadDoc(db) {
  const row = await db
    .prepare('SELECT value, (SELECT key FROM og_cards ORDER BY rendered_at DESC LIMIT 1) AS card_key FROM docs WHERE key = ?')
    .bind(DOC_KEY)
    .first();
  return row ? { raw: row.value, data: validateData(JSON.parse(row.value)), cardKey: row.card_key ?? null } : null;
}

// 시청자 표본은 찍은 분(at)이 키라 겹친 실행이 같이 넣어도 하나만 남는다
const insertSample = (db, { at, openDate, viewers }) =>
  db.prepare('INSERT OR IGNORE INTO viewer_samples (at, open_date, viewers) VALUES (?, ?, ?)').bind(at, openDate, viewers);

// 읽은 뒤 바뀌지 않았을 때만 쓴다 (1분 cron이 겹쳐 옛 결과가 새 결과를 덮어쓰지 않도록). 썼으면 true.
// 시청자 표본(sample)이 있으면 같은 batch로 넣어 D1 호출을 늘리지 않는다
export async function saveDoc(db, doc, prevRaw, sample = null) {
  const update = db.prepare('UPDATE docs SET value = ? WHERE key = ? AND value = ?').bind(JSON.stringify(doc), DOC_KEY, prevRaw);
  if (!sample) return (await update.run()).meta.changes === 1;
  const [res] = await db.batch([update, insertSample(db, sample)]);
  return res.meta.changes === 1;
}

// 한 번의 수집. 조회를 먼저 해서 실패하면 저장된 기록을 건드리지 않고, 바뀐 게 있을 때만 쓴다.
// 기록이 없으면 빈 기록을 새로 만들지 않는다 (D1을 잘못 비웠을 때 지난 기록을 덮어쓰고 백업까지 번지지 않도록 시드가 먼저다)
export async function collect(env, { fetchImpl = fetch, now = Date.now(), serviceBase, log = console.log, warn = console.warn } = {}) {
  const today = todayKst(now);
  const live = await fetchLiveStatus(fetchImpl);
  const doc = await loadDoc(env.DB);
  if (!doc) throw new Error('D1에 방송 기록이 없습니다. data/streams.json으로 먼저 시드하세요');
  let next = applyLiveStatus(doc.data, live, today, new Date(now).toISOString());
  if (Math.floor(now / 60000) % BACKFILL_EVERY_MIN === BACKFILL_PHASE_MIN) {
    try {
      next = await backfillFromReplays(next, { fetchImpl, serviceBase });
    } catch (e) {
      // 보충은 부가 기능이라 실패해도 live-status 결과는 저장한다
      warn(JSON.stringify({ message: '다시보기 보충 실패', error: e.message }));
    }
  }
  const viewers = liveViewers(live);
  const minute = Math.floor(now / 60000);
  // batch는 한 트랜잭션이라 표본이 실패하면 기록도 저장되지 않는다. 그래서 NOT NULL 칸을 채울 수 있을 때만 찍는다
  const sample =
    viewers !== null && live.openDate && minute % SAMPLE_EVERY_MIN === SAMPLE_PHASE_MIN
      ? { at: formatKst(minute * 60000), openDate: live.openDate, viewers }
      : null;
  let changed = JSON.stringify(next) !== doc.raw;
  if (changed && !(await saveDoc(env.DB, next, doc.raw, sample))) {
    warn(JSON.stringify({ message: '그 사이 다른 실행이 기록을 바꿔 이번 결과는 저장하지 않습니다' }));
    changed = false;
  } else if (!changed && sample) {
    await insertSample(env.DB, sample).run();
  }
  // 대시보드에서 검색·필터할 수 있도록 구조화된 JSON으로 남긴다
  log(JSON.stringify({ message: changed ? '갱신됨' : '변경 없음', status: live.status, openDate: live.openDate, live: next.live, viewers }));
  return { changed, data: next, cardKey: doc.cardKey };
}
