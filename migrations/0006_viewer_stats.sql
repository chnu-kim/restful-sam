-- 방송별 시청자 요약 (내부용, 공개 문서에 넣지 않는다). 평균은 sum / count, 누적(accumulated)은 치지직 누적 시청자.
-- last_at은 마지막으로 센 분(KST)이라, 같은 분에 다시 돌아도 두 번 세지 않는다
CREATE TABLE IF NOT EXISTS viewer_stats (
  open_date TEXT PRIMARY KEY,
  peak INTEGER NOT NULL,
  peak_at TEXT NOT NULL,
  sum INTEGER NOT NULL,
  count INTEGER NOT NULL,
  accumulated INTEGER,
  last_at TEXT NOT NULL
);
