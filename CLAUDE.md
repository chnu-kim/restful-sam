# restful-sam 작업 지침

## D1 batch에 부가 쓰기를 더할 때

`worker/run.js`의 `saveDoc`은 낙관적 잠금이다 (`UPDATE docs … WHERE value = 이전값`). 다른 실행이 먼저 쓰면 0행으로 끝날 뿐 예외가 나지 않는다. 그래서 같은 `db.batch`에 넣은 다른 쓰기는 기록 저장이 거절돼도 커밋된다. 반대로 그 쓰기가 예외를 내면 batch 전체가 롤백되어 그 분의 방송 수집이 저장되지 않는다.

batch에 쓰기를 더할 때는 두 가지를 확인한다.

1. 기록 저장이 거절된 경우에도 써도 되는 값인지. 안 되면 `worker/viewers.js`의 `SAVED` 조건처럼, 방금 쓴 기록 문서가 D1에 그대로 있을 때만 쓰게 막는다.
2. batch가 실패하지 않는지. D1은 `undefined` bind를 거부하므로 값이 모두 있을 때만 문장을 만들고, 키가 겹칠 수 있으면 `INSERT OR IGNORE`나 upsert를 쓴다.

테스트(`tests/unit/d1.js`)는 실제 마이그레이션을 적용한 SQLite로 batch를 한 트랜잭션처럼 돌리므로, 겹친 실행 경쟁도 재현해 확인할 수 있다.

## 테스트를 쓸 때

- D1을 쓰는 코드는 손으로 만든 가짜 DB가 아니라 `tests/unit/d1.js`의 `sqliteD1`로 테스트한다. SQL을 JS로 흉내 내면 실제 SQL이 틀려도 통과한다.
- 운영 조건식을 테스트 안에서 다시 계산하지 않는다. `isCardMinute`처럼 판정 함수를 export해 운영 코드와 테스트가 같은 함수를 부르게 한다.
- 고친 테스트는 운영 코드를 일부러 망가뜨려 실패하는지 확인한다. 커버리지 수치보다 이것이 기준이다.
- e2e(`tests/e2e`)에는 CSS·레이아웃·포커스처럼 브라우저에서만 볼 수 있는 것만 둔다. 판정과 문구는 `tests/unit/app.test.js`에서 본다.
- 설계상 느린 경로(요약의 웹폰트 대기 등)의 e2e 대기 시간은 운영 상수(`FONT_TIMEOUT_MS`)로 계산한다. CI는 `retries: 1`이라 간헐 실패가 가려지므로 실행 로그의 `Retry #1`도 본다.

## 매분 도는 코드의 CPU

무료 플랜은 실행당 CPU 10ms가 한도이고, cron은 매분 새로 뜨는 실행이 많아 첫 호출 비용이 그대로 붙는다. `worker/`와 그것이 부르는 `public/src/calendar.js`에서는 `localeCompare`·`Intl`처럼 첫 호출에 큰 초기화를 하는 API를 쓰지 않는다(`localeCompare` 첫 호출은 Node 기준 약 13ms였다). 무거운 부가 작업은 `tests/unit/schedule.test.js`가 확인하는 대로 다른 작업과 같은 분에 겹치지 않게 둔다.
