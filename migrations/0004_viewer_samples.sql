-- 방송 중 5분마다 찍은 시청자 수 (시청자 그래프용). at은 찍은 분(KST 'YYYY-MM-DD HH:MM:00'), open_date는 그 방송의 시작 시각
CREATE TABLE IF NOT EXISTS viewer_samples (
  at TEXT PRIMARY KEY,
  open_date TEXT NOT NULL,
  viewers INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS viewer_samples_open_date ON viewer_samples (open_date);
