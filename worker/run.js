// D1에 저장된 방송 기록 읽기·쓰기와 한 번의 수집. Worker 진입 파일(index.js)은 핸들러만 export해야 해서 여기 둔다
import { applyLiveStatus, backfillFromReplays, fetchLiveStatus, needsClose, todayKst, validateData } from './collect.js';
import { viewerWrites } from './viewers.js';

const DOC_KEY = 'streams';
// 다시보기 보충은 보조 수단이라 10분에 한 번만 한다 (비공식 API 호출을 줄이려고)
export const BACKFILL_EVERY_MIN = 10;
// 짝수 분의 링크 카드 확인(card.js)과 한 실행에 겹치면 CPU 10ms 한도를 넘기 쉬워, 5·15·25…분에 돈다
export const BACKFILL_PHASE_MIN = 5;
export const isBackfillMinute = (now) => Math.floor(now / 60000) % BACKFILL_EVERY_MIN === BACKFILL_PHASE_MIN;
// 방송 중에는 매분 기록을 써서 CPU 여유가 적다. 놓친 방송은 방송이 끝난 뒤 보충해도 되므로,
// 방송 중에는 종료 시각을 고칠 방송(끊겼다 다시 켠 방송)이 있을 때만 보충한다
export const needsBackfill = (data) => !data.live || data.streams.some(needsClose);

// 저장된 원문(raw)도 함께 돌려줘, 저장할 때 그 사이 다른 실행이 바꿨는지 비교한다.
// 가장 최근 링크 카드의 key(cardKey)도 같은 쿼리로 읽는다. cron 한 번의 D1 호출을 줄여 CPU 10ms 한도 안에 두려고
export async function loadDoc(db) {
  const row = await db
    .prepare('SELECT value, (SELECT key FROM og_cards ORDER BY rendered_at DESC LIMIT 1) AS card_key FROM docs WHERE key = ?')
    .bind(DOC_KEY)
    .first();
  return row ? { raw: row.value, data: validateData(JSON.parse(row.value)), cardKey: row.card_key ?? null } : null;
}

// 읽은 뒤 바뀌지 않았을 때만 쓴다 (1분 cron이 겹쳐 옛 결과가 새 결과를 덮어쓰지 않도록). 썼으면 true.
// 함께 쓸 문장(extra, 시청자 기록)이 있으면 같은 batch로 넣어 D1 호출을 늘리지 않는다
export async function saveDoc(db, doc, prevRaw, extra = []) {
  const update = db.prepare('UPDATE docs SET value = ? WHERE key = ? AND value = ?').bind(JSON.stringify(doc), DOC_KEY, prevRaw);
  if (!extra.length) return (await update.run()).meta.changes === 1;
  const [res] = await db.batch([update, ...extra]);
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
  if (isBackfillMinute(now) && needsBackfill(next)) {
    try {
      next = await backfillFromReplays(next, { fetchImpl, serviceBase });
    } catch (e) {
      // 보충은 부가 기능이라 실패해도 live-status 결과는 저장한다
      warn(JSON.stringify({ message: '다시보기 보충 실패', error: e.message }));
    }
  }
  const nextRaw = JSON.stringify(next);
  const { viewers, withSave, sample } = viewerWrites(env.DB, live, now, nextRaw);
  let changed = nextRaw !== doc.raw;
  if (changed && !(await saveDoc(env.DB, next, doc.raw, sample ? [...withSave, sample] : withSave))) {
    warn(JSON.stringify({ message: '그 사이 다른 실행이 기록을 바꿔 이번 결과는 저장하지 않습니다' }));
    changed = false;
  } else if (!changed && sample) {
    await sample.run();
  }
  // 대시보드에서 검색·필터할 수 있도록 구조화된 JSON으로 남긴다
  log(JSON.stringify({ message: changed ? '갱신됨' : '변경 없음', status: live.status, openDate: live.openDate, live: next.live, viewers }));
  return { changed, data: next, cardKey: doc.cardKey };
}
