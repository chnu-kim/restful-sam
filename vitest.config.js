import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.js'],
    // vi.spyOn을 테스트마다 원래대로 되돌린다. 검증이 실패해 수동 복원 줄까지 못 가도 다음 테스트로 새지 않게
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      include: ['worker/**/*.js', 'public/src/**/*.js', 'scripts/check-health.mjs'],
      thresholds: { lines: 95, functions: 95, branches: 95, statements: 95 },
    },
  },
});
