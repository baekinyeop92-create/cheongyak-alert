#!/usr/bin/env node
// 매일 11:53 KST 예약 실행은 '재시도 슬롯'이다. 새벽(04:23) 실행이 정상으로 끝났으면 건너뛴다.
// 새벽 실행이 실패·지연됐으면 이 슬롯이 같은 날 다시 수집한다(먼저 돌아도 무해 — 정규 실행이 다시 확인한다).
import path from 'node:path';
import * as L from './lib.mjs';

const RETRY_CRON = '53 2 * * *';   // weekly.yml 의 두 번째 cron 과 같아야 한다

const meta = await L.readJson(path.join(L.DATA_DIR, 'meta.json'), {});
const delivery = await L.readJson(path.join(L.DATA_DIR, 'delivery.json'), {});
let run = true;
let reason = '정규 실행';
if (process.env.EVENT_NAME === 'workflow_dispatch') reason = '수동 실행';
if (process.env.EVENT_NAME === 'schedule' && (process.env.EVENT_SCHEDULE || '').trim() === RETRY_CRON) {
  const age = Date.now() - Date.parse(meta.runAt ?? 0);
  // 수집 정상 + 배포·알림까지 끝난(delivery) 경우에만 건너뛴다
  if (meta.status === 'ok' && delivery.lastDeliveredRunAt === meta.runAt && age < 20 * 3600 * 1000) {
    run = false;
    reason = `건너뜀 — ${meta.runAt} 실행이 수집·배포·알림까지 정상 완료`;
  } else {
    reason = '재시도 실행 (직전 실행 실패·경고·배포 미완료)';
  }
}
console.log(`${run ? '▶' : '⏭'} ${reason}`);

// 청약홈 API 갱신 시간대(자정~01시)에 떨어진 예약 실행은 건너뛰지 않고 01:30 까지 기다렸다 수집한다(lib.refreshWaitMs).
const wait = run ? L.refreshWaitMs(process.env.NOW ? new Date(process.env.NOW) : new Date()) : 0;
if (wait > 0) {
  console.log(`⏸ 청약홈 API 갱신 시간대(23:50~01:30 KST) — ${Math.ceil(wait / 60000)}분 기다렸다 수집합니다`);
  if (process.env.NO_WAIT !== '1') await L.sleep(wait);   // NO_WAIT: 테스트용
}
await L.setOutput({ run, waited_min: Math.ceil(wait / 60000) });
