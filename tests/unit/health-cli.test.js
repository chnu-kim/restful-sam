import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { todayKst } from '../../worker/collect.js';

// 백업 워크플로가 이 스크립트의 종료 코드로 수집 멈춤을 알리므로, 실제로 실행해 본다
const SCRIPT = join(import.meta.dirname, '../../scripts/check-health.mjs');
const dir = mkdtempSync(join(tmpdir(), 'health-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function check(data) {
  const file = join(dir, `${Math.random()}.json`);
  writeFileSync(file, JSON.stringify(data));
  return spawnSync(process.execPath, [SCRIPT, file], { encoding: 'utf8' });
}

describe('check-health.mjs 실행', () => {
  it('오늘 수집했으면 0으로 끝난다', () => {
    const r = check({ since: '2026-09-24', streams: [], live: false, checkedDays: [todayKst()] });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('수집 정상');
  });

  it('문제가 있으면 GitHub 오류 주석을 남기고 1로 끝난다', () => {
    const r = check({ since: '2026-09-24', streams: [], live: false, checkedDays: [] });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^::error::.*수집 기록이 없습니다/m);
    expect(r.stdout).not.toContain('수집 정상');
  });
});
