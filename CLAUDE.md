# restful-sam 작업 지침

## D1 batch에 부가 쓰기를 더할 때

`worker/run.js`의 `saveDoc`은 낙관적 잠금이다 (`UPDATE docs … WHERE value = 이전값`). 다른 실행이 먼저 쓰면 0행으로 끝날 뿐 예외가 나지 않는다. 그래서 같은 `db.batch`에 넣은 다른 쓰기는 기록 저장이 거절돼도 커밋된다. 반대로 그 쓰기가 예외를 내면 batch 전체가 롤백되어 그 분의 방송 수집이 저장되지 않는다.

batch에 쓰기를 더할 때는 두 가지를 확인한다.

1. 기록 저장이 거절된 경우에도 써도 되는 값인지. 안 되면 `worker/viewers.js`의 `SAVED` 조건처럼, 방금 쓴 기록 문서가 D1에 그대로 있을 때만 쓰게 막는다.
2. batch가 실패하지 않는지. D1은 `undefined` bind를 거부하므로 값이 모두 있을 때만 문장을 만들고, 키가 겹칠 수 있으면 `INSERT OR IGNORE`나 upsert를 쓴다.

테스트(`tests/unit/d1.js`)는 실제 마이그레이션을 적용한 SQLite로 batch를 한 트랜잭션처럼 돌리므로, 겹친 실행 경쟁도 재현해 확인할 수 있다.
