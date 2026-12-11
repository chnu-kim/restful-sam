-- 삼덕이 채널 팔로워 수를 KST 날짜마다 한 번 찍어 둔다. 00:01에 찍으면 사실상 전날 끝의 값이고, 실패하면 12:01 값이 남는다
CREATE TABLE IF NOT EXISTS follower_snapshots (
  date TEXT PRIMARY KEY,
  taken_at TEXT NOT NULL,
  count INTEGER NOT NULL
);
