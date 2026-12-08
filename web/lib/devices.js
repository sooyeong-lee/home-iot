export const TYPES = [
  { value: 'light', label: '조명', icon: '💡' },
  { value: 'aircon', label: '에어컨', icon: '❄️' },
  { value: 'heater', label: '난방기기', icon: '🔥' },
  { value: 'purifier', label: '공기청정기', icon: '🌀' },
  { value: 'curtain', label: '커튼', icon: '🪟' },
  { value: 'elevator', label: '엘리베이터 호출', icon: '🛗' },
];

/** 기기 등록 창에서 고르는 종류. 엘리베이터는 동 공용이라 등록하지 않고, 기기 현황 화면의 별도 카드에서 "사용 / 미사용"으로 설정 */
export const REGISTER_TYPES = TYPES.filter((t) => t.value !== 'elevator');

/** 동·호수 형식 (서버 common/src/household.js 와 같은 규칙) */
export const DONG_RE = /^[1-9][0-9]{0,3}$/;
export const HO_RE = /^[1-9][0-9]{2,3}$/;
export const cleanNo = (v) => String(v ?? '').trim().replace(/\s*(동|호)$/, '').trim();
export function householdErrors(dong, ho) {
  const errs = {};
  if (!DONG_RE.test(cleanNo(dong))) errs.dong = '동은 숫자로 입력하세요 (예: 101).';
  const h = cleanNo(ho);
  if (!HO_RE.test(h) || Number(h) % 100 === 0) errs.ho = '호수는 층+라인 숫자로 입력하세요 (예: 803, 1203).';
  return errs;
}

export const typeInfo = (type) => TYPES.find((t) => t.value === type) ?? { label: type, icon: '•' };

export const FAN = { low: '약', mid: '중', high: '강', auto: '자동' };
export const MODE = { cool: '냉방', dry: '제습', fan: '송풍' };

/** 대시보드 카드에 보여줄 한 줄 상태 (와이어프레임 기준) */
export function summary(d) {
  const s = d.state ?? {};
  const p = d.power === 'on' ? '켜짐' : '꺼짐';
  switch (d.type) {
    case 'light': return d.power === 'on' ? `켜짐 · 밝기 ${s.brightness}%` : '꺼짐';
    case 'aircon': return `${p} · 희망 ${s.temperature}℃`;
    case 'heater': return `${p} · 희망 ${s.temperature}℃`;
    case 'purifier': return d.power === 'on' ? `켜짐 · 풍량 ${FAN[s.fanSpeed] ?? s.fanSpeed}` : '꺼짐';
    case 'curtain': return s.position > 0 ? `열림 ${s.position}%` : '닫힘';
    case 'elevator': {
      const wait = s.waitingFloors?.length ? ` · 대기 ${s.waitingFloors.length}건` : '';
      if (s.callStatus === 'arriving') return `${s.targetFloor}층으로 이동 중 · 현재 ${s.currentFloor}층${wait}`;
      if (s.callStatus === 'arrived') return `도착 · ${s.currentFloor}층${wait}`;
      return `대기 중 · 현재 층 ${s.currentFloor ?? '-'}층`;
    }
    default: return '';
  }
}
