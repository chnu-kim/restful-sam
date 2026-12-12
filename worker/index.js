// Cloudflare Worker 진입 파일: 정적 페이지와 방송 기록(/data/streams.json)을 내보내고, 1분마다 방송 상태를 수집해 D1에 저장한다.
// 첫 페이지(/)에는 링크 카드 메타와 canonical을 넣고 /sitemap.xml도 내보내며, 카드 이미지(/og.png)는 수집 뒤 내용이 바뀌었을 때 다시 찍는다.
// 방송 중에는 시청자 요약과 5분마다의 시청자 표본을, 하루 한 번 팔로워 수를 D1 내부용 테이블에 남긴다.
// 런타임은 이 파일의 export를 모두 핸들러로 보므로 default 외에는 export하지 않는다
import { updateCard } from './card.js';
import { snapshotFollowers } from './followers.js';
import { serveCardImage, servePage, serveSitemap } from './page.js';
import { collect, loadDoc } from './run.js';

// Worker가 먼저 처리하는 응답에는 public/_headers가 붙지 않으므로 nosniff를 직접 단다
const json = (body, status = 200) =>
  new Response(body, {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });

export default {
  async fetch(request, env) {
    const { origin, pathname, searchParams } = new URL(request.url);
    if (pathname === '/data/streams.json') {
      const doc = await loadDoc(env.DB);
      return doc ? json(doc.raw) : json('{"error":"no data"}', 404);
    }
    if (pathname === '/' && request.method === 'GET') return servePage(request, env);
    if (pathname === '/og.png') return serveCardImage(env, searchParams.get('k'));
    if (pathname === '/sitemap.xml') return serveSitemap(origin);
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx) {
    const collected = collect(env, { now: event.scheduledTime });
    ctx.waitUntil(collected);
    // 링크 카드는 방금 수집한 기록으로 그린다. 수집이 실패해도 날짜가 바뀌는 등 카드는 갱신될 수 있어 저장된 기록으로 그린다
    ctx.waitUntil(
      collected
        .then(({ data, cardKey }) => ({ data, storedKey: cardKey }), () => ({}))
        .then((got) => updateCard(env, { now: event.scheduledTime, ...got }))
        .catch((e) => console.warn(JSON.stringify({ message: '링크 카드 갱신 실패', error: e.message }))),
    );
    // 팔로워 기록은 부가 기능이라 방송 수집(live-status) 성공 여부와 섞이지 않게 따로 잡는다
    ctx.waitUntil(
      snapshotFollowers(env, { now: event.scheduledTime })
        .then((got) => got && console.log(JSON.stringify({ message: '팔로워 기록', ...got })))
        .catch((e) => console.warn(JSON.stringify({ message: '팔로워 기록 실패', error: e.message }))),
    );
  },
};
