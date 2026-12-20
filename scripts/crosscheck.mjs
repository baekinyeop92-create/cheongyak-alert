#!/usr/bin/env node
// 누락 점검: 청약홈 '청약캘린더'(홈페이지가 쓰는 일정 원본)와 이번 수집 결과를 공고번호로 대조한다.
//
//  matched    — 수집됨
//  excluded   — 의도적 제외(공공지원 민간임대·민간임대·생활숙박)
//  pending    — 캘린더엔 있고 API 엔 아직 없음(API 는 보통 다음 날 새벽 반영) → 화면·알림에 '막 올라온 공고'로 먼저 보여준다
//  missing    — API 가 돌려줬는데 수집 결과에 없음 → 수집 로직 결함. validate 가 경고(⚠ 이슈)한다
//  unverified — 그 유형의 소스가 이번에 실패해서 판단 보류
//
// 부가 점검이다 — 어떤 실패도 갱신을 막지 않는다(항상 exit 0). fetch.mjs 다음, validate.mjs 전에 돈다.
import path from 'node:path';
import * as L from './lib.mjs';

const URL_ = process.env.CALENDAR_URL || 'https://www.applyhome.co.kr/ai/aib/selectSubscrptCalender.do';
const TODAY = process.env.TODAY || L.kstToday();
const WINDOW_DAYS = 45;   // fetch 와 같은 수집 기간
const REGIONS = ['서울', '경기'];
const HOME = 'https://www.applyhome.co.kr/ai/aia';

// 캘린더의 HOUSE_SECD → 이 사이트의 소스
const SECD = {
  '01': { source: 'apt', label: '아파트', url: (h, p) => `${HOME}/selectAPTLttotPblancDetail.do?houseManageNo=${h}&pblancNo=${p}` },
  '02': { source: 'urbty', label: '오피스텔·도시형', url: (h, p) => `${HOME}/selectPRMOLttotPblancDetailView.do?houseManageNo=${h}&pblancNo=${p}&houseSecd=02` },
  '04': { source: 'remndr', label: '무순위·잔여', url: (h, p) => `${HOME}/selectAPTRemndrLttotPblancDetailView.do?houseManageNo=${h}&pblancNo=${p}` },
  '06': { source: 'remndr', label: '불법행위 재공급', url: (h, p) => `${HOME}/selectAPTRemndrLttotPblancDetailView.do?houseManageNo=${h}&pblancNo=${p}` },
  '11': { source: 'opt', label: '임의공급', url: (h, p) => `${HOME}/selectAPTRemndrLttotPblancDetailView.do?houseManageNo=${h}&pblancNo=${p}` },
};
const EXCLUDED_SECD = { '03': '공공지원 민간임대' };

/** TODAY 기준 지난달·이번 달·다음 달·다다음 달 'YYYYMM' */
export function calendarMonths(todayIso) {
  const [y, m] = todayIso.split('-').map(Number);
  return [-1, 0, 1, 2].map((d) => {
    const t = new Date(Date.UTC(y, m - 1 + d, 1));
    return `${t.getUTCFullYear()}${String(t.getUTCMonth() + 1).padStart(2, '0')}`;
  });
}

async function fetchMonth(ym) {
  return L.withRetry(`캘린더 ${ym}`, async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Number(process.env.HTTP_TIMEOUT_MS || 30000));
    let res;
    try {
      res = await fetch(URL_, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (cheongyak-alert)', Accept: 'application/json' },
        body: JSON.stringify({ reqData: { inqirePd: ym } }),
      });
    } catch (e) {
      throw new L.ApiError(`캘린더 접속 실패: ${e.cause?.code || e.name || e.message}`);
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new L.ApiError(`캘린더 응답이 JSON 아님 (HTTP ${res.status})`);
    }
    if (!Array.isArray(json.schdulList)) throw new L.ApiError('캘린더 응답에 schdulList 없음 — 형식 변경 의심', { fatal: true });
    return json.schdulList;
  }, { attempts: 3 });
}

/** 일정 행들 → 공고번호별 한 건(접수 첫날·마지막 날) */
export function collectCalendar(rows, todayIso) {
  const out = new Map();
  for (const x of rows) {
    const p = L.str(x.PBLANC_NO);
    const region = L.str(x.SUBSCRPT_AREA_CODE_NM);
    const d = L.toIso(x.IN_DATE);
    if (!p || !REGIONS.includes(region) || !d) continue;
    const o = out.get(p) ?? { pblancNo: p, houseManageNo: L.str(x.HOUSE_MANAGE_NO) ?? p, name: L.str(x.HOUSE_NM) ?? `공고 ${p}`, region, secd: L.str(x.HOUSE_SECD), start: d, end: d };
    if (d < o.start) o.start = d;
    if (d > o.end) o.end = d;
    out.set(p, o);
  }
  const from = L.addDays(todayIso, -WINDOW_DAYS);
  return [...out.values()].filter((o) => o.end >= from);
}

/** 대조. seen = fetch 가 남긴 {공고번호: kept|old|excluded:…}, failed = 이번에 실패한 소스 집합 */
export function classify(cal, storePblancs, seen, failed) {
  const r = { matched: 0, excluded: [], pending: [], missing: [], unverified: [] };
  for (const c of cal) {
    const meta = SECD[c.secd];
    const item = { ...c, kind: meta?.label ?? EXCLUDED_SECD[c.secd] ?? c.secd, source: meta?.source ?? null, url: meta ? meta.url(c.houseManageNo, c.pblancNo) : null };
    if (storePblancs.has(c.pblancNo)) r.matched += 1;
    else if (EXCLUDED_SECD[c.secd]) r.excluded.push({ ...item, why: EXCLUDED_SECD[c.secd] });
    else if (seen[c.pblancNo]?.startsWith('excluded')) r.excluded.push({ ...item, why: seen[c.pblancNo].slice(9) });
    else if (meta && failed.has(meta.source)) r.unverified.push(item);
    else if (seen[c.pblancNo]) r.missing.push({ ...item, why: seen[c.pblancNo] === 'old' ? '수집 기간 밖으로 판단됨' : 'API 에 있으나 저장 안 됨' });
    else r.pending.push(item);
  }
  return r;
}

async function main() {
  const metaPath = path.join(L.NEXT_DIR, 'meta.json');
  let meta;
  let seenFile;
  try {
    meta = await L.readJson(metaPath);
    seenFile = await L.readJson(path.join(L.NEXT_DIR, 'seen.json'));
  } catch {
    console.error('crosscheck: data/next 가 없습니다 — fetch.mjs 먼저 실행하세요 (건너뜀)');
    return;
  }
  const prev = (await L.readJson(path.join(L.DATA_DIR, 'meta.json'), {})).crosscheck ?? null;
  const { notices } = await L.readStore(L.NEXT_DIR);
  const storePblancs = new Set(Object.values(notices).map((n) => n.pblancNo).filter(Boolean));
  const failed = new Set(Object.entries(seenFile.sources ?? {}).filter(([, s]) => !['ok', 'disabled', 'not-enabled'].includes(s)).map(([k]) => k));
  const months = calendarMonths(TODAY);
  console.log(`── 청약홈 캘린더 대조 (${months[0]}~${months.at(-1)}) ──`);
  try {
    const rows = [];
    for (const ym of months) rows.push(...await fetchMonth(ym));
    const cal = collectCalendar(rows, TODAY);
    const r = classify(cal, storePblancs, seenFile.seen ?? {}, failed);
    meta.crosscheck = {
      status: r.unverified.length ? 'partial' : 'ok', asOf: TODAY, lastOkToday: TODAY, months,
      checked: cal.length, matched: r.matched, excluded: r.excluded.length,
      pending: r.pending, missing: r.missing, unverified: r.unverified.length,
    };
    console.log(`  확인 ${cal.length}건 = 수집 ${r.matched} + 제외 ${r.excluded.length} + API 반영 대기 ${r.pending.length} + 누락 ${r.missing.length}${r.unverified.length ? ` + 판단 보류 ${r.unverified.length}` : ''}`);
    for (const m of r.missing) console.error(`  ✗ 누락: ${m.region} ${m.kind} ${m.name} (${m.pblancNo}) — ${m.why}`);
    for (const p of r.pending) console.log(`  · 반영 대기: ${p.region} ${p.kind} ${p.name} 접수 ${p.start}~${p.end}`);
  } catch (e) {
    const note = L.redact(e.message);
    // 대조를 못 했을 뿐 — 지난번 '반영 대기' 중 아직 수집 안 된 것은 계속 보여준다
    meta.crosscheck = {
      status: 'error', asOf: TODAY, lastOkToday: prev?.lastOkToday ?? null, months, error: note,
      checked: 0, matched: 0, excluded: 0, missing: [], unverified: 0,
      pending: (prev?.pending ?? []).filter((p) => !storePblancs.has(p.pblancNo) && p.end >= TODAY),
    };
    console.error(`  ✗ 캘린더 대조 실패(무시하고 계속): ${note}`);
  }
  await L.writeJson(metaPath, meta);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => console.error(`crosscheck 실패(무시하고 계속): ${L.redact(e.stack || e.message)}`));
}
