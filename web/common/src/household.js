'use strict';
/**
 * 세대(동·호수)와 공용 엘리베이터 규칙
 *  - 세대 = 동 + 호수. 기기는 사용자 한 명이 아니라 세대에 속한다 (같은 동·호수로 가입한 가족은 기기를 같이 씀)
 *  - 엘리베이터는 동마다 한 대인 공용 기기. 세대는 "사용 / 미사용"만 정하고, 사용하는 세대끼리 같은 엘리베이터를 호출한다
 *  - 호수 앞자리가 층: 803호 → 8층, 1203호 → 12층 (끝 두 자리는 라인 번호)
 *
 * MQTT homeId (토픽 home/{homeId}/...)
 *   세대 기기       : <동>-<호>      예) 101-1203
 *   공용 엘리베이터 : <동>-common    예) 101-common
 * 순수 함수만 둔다 (외부 의존성 없음 → 단위 테스트 쉬움)
 */
const { Errors } = require('./errors');

const DONG_RE = /^[1-9][0-9]{0,3}$/;   // 1 ~ 9999동
const HO_RE = /^[1-9][0-9]{2,3}$/;     // 101 ~ 9999호 (앞자리 층 + 뒤 두 자리 라인)
const HOME_KEY_RE = /^([1-9][0-9]{0,3})-([1-9][0-9]{2,3}|common)$/;

/** "101동", " 101 ", 101 → "101" (숫자만 남김) */
function normalizeNumber(v) {
  if (typeof v === 'number' && Number.isInteger(v)) return String(v);
  if (typeof v !== 'string') return '';
  return v.trim().replace(/\s*(동|호)$/, '').trim();
}

/** 호수 → 층. 803 → 8, 1203 → 12 */
function floorOf(ho) {
  return Math.floor(Number(ho) / 100);
}

/**
 * 동·호수 검사. 맞으면 { dong, ho } (문자열), 틀리면 400 (details 에 field 별 메시지)
 */
function validateHousehold(dongInput, hoInput) {
  const dong = normalizeNumber(dongInput);
  const ho = normalizeNumber(hoInput);
  const details = [];
  if (!DONG_RE.test(dong)) details.push({ field: 'dong', message: '동은 숫자로 입력하세요 (예: 101).' });
  if (!HO_RE.test(ho) || Number(ho) % 100 === 0) details.push({ field: 'ho', message: '호수는 층+라인 숫자로 입력하세요 (예: 803, 1203).' });
  if (details.length) throw Errors.invalid('동·호수를 확인하세요.', details);
  return { dong, ho };
}

const homeKey = (dong, ho) => `${dong}-${ho}`;
const elevatorHomeKey = (dong) => `${dong}-common`;
const elevatorDeviceId = (dong) => `elevator-${dong}`;
const householdLabel = (dong, ho) => (ho ? `${dong}동 ${ho}호` : `${dong}동 공용`);

/** homeId 해석: { dong, ho(공용이면 null), shared } 또는 null */
function parseHomeKey(key) {
  const m = HOME_KEY_RE.exec(String(key ?? ''));
  if (!m) return null;
  return m[2] === 'common' ? { dong: m[1], ho: null, shared: true } : { dong: m[1], ho: m[2], shared: false };
}

module.exports = {
  validateHousehold, floorOf, homeKey, elevatorHomeKey, elevatorDeviceId, householdLabel, parseHomeKey,
};
