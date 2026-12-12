// 백업 워크플로가 받아 온 기록으로 1분 수집이 살아 있는지 본다. 멈췄으면 0이 아닌 코드로 끝나 워크플로가 실패하고, GitHub이 메일로 알린다.
// 사용: node scripts/check-health.mjs <streams.json 경로>
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const KST_OFFSET = 9 * 60 * 60 * 1000;
// 방송 중인데 마지막 확인이 이보다 오래됐으면 수집이 멈춘 것이다 (1분마다 확인하므로 넉넉히 둔다)
export const LIVE_STALE_MS = 30 * 60 * 1000;

// 문제가 있으면 사람이 읽을 문장들을, 없으면 빈 배열을 돌려준다
export function healthProblems(data, now = Date.now()) {
  const problems = [];
  const today = new Date(now + KST_OFFSET).toISOString().slice(0, 10);
  // 수집에 한 번이라도 성공한 날이 남으므로, 오늘(KST)이 없으면 오늘은 한 번도 성공하지 못한 것이다
  const last = data.checkedDays?.at(-1);
  if (last !== today) problems.push(`오늘(${today}) 수집 기록이 없습니다. 마지막 수집일: ${last ?? '없음'}`);
  if (data.live) {
    const at = Date.parse(data.liveCheckedAt ?? '');
    if (!(now - at <= LIVE_STALE_MS)) problems.push(`방송 중인데 마지막 확인이 오래됐습니다: ${data.liveCheckedAt ?? '없음'}`);
  }
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problems = healthProblems(JSON.parse(readFileSync(process.argv[2], 'utf8')));
  for (const p of problems) console.log(`::error::${p}`);
  if (problems.length) process.exit(1);
  console.log('수집 정상');
}
