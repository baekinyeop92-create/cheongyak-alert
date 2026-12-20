#!/usr/bin/env node
// 배포와 요약 이슈가 모두 성공한 뒤에만 호출한다. 이 표시가 있어야
//  - 다음 요약이 이번 신규를 다시 알리지 않고
//  - 12시 재시도 슬롯이 건너뛴다.
import path from 'node:path';
import * as L from './lib.mjs';

const runAt = (process.argv[2] || '').trim();
if (!/^\d{4}-\d{2}-\d{2}T/.test(runAt)) {
  console.error(`runAt 형식 오류: "${runAt}"`);
  process.exit(1);
}
const meta = await L.readJson(path.join(L.DATA_DIR, 'meta.json'), {});
// 이번 요약이 알린 '막 올라온 공고' — 다음 요약에서 반복하지 않는다(대기 목록에서 빠지면 함께 잊는다)
const pendingAnnounced = (meta.crosscheck?.pending ?? []).map((p) => p.pblancNo);
await L.writeJson(path.join(L.DATA_DIR, 'delivery.json'), { lastDeliveredRunAt: runAt, deliveredAt: new Date().toISOString(), pendingAnnounced });
console.log(`✓ 전달 완료 표시: ${runAt}`);
