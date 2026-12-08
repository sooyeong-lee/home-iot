'use client';
/**
 * 기기 현황 (대시보드) — 디자인 v8
 *  - GET /devices 를 3초마다 조회 (상태 갱신 방식: 주기적 조회)
 *  - 위쪽 요약 카드: 켜진 기기 · 전체 · 온라인 · 오프라인 대수 (목록에서 계산)
 *  - 조명·에어컨·난방기기·공기청정기: 카드를 누르면 상세 화면에서 제어 (켜진 기기는 블루 아이콘)
 *  - 커튼: 여기서 바로 열기/닫기, 엘리베이터: 여기서 바로 호출 (같은 동 공용, 우리 세대 층으로 호출)
 *  - 세대(동·호수): 기기는 세대에 속한다. 동·호수가 없는 계정은 먼저 동·호수 입력 창이 나온다
 *  - 기기 등록: 오른쪽 위 + · 하단 탭 → 이 화면 위에 등록 창이 열림 (별도 페이지 없음)
 *      기기 종류는 아이콘 타일로 선택, 기기 ID 는 서버가 <종류>-<동>-<호>-<순번> 으로 자동 생성 (예: light-101-1203-01)
 *      엘리베이터는 등록하지 않는다 (동 공용)
 *  - 공용 엘리베이터 사용 / 미사용: 기기 등록 창과 따로, 기기 현황 화면의 별도 카드에서 설정
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import TopBar from '../../components/TopBar';
import { CloudHomeIcon, DeviceIcon, LogoIcon, PlusIcon, PowerIcon, UnlinkIcon } from '../../components/Icons';
import { api, sendCommand, tokens, goLogin, currentUser } from '../../lib/api';
import { summary, REGISTER_TYPES, cleanNo, householdErrors } from '../../lib/devices';

const POLL_MS = 3000;

function CurtainActions({ device, onDone, onError }) {
  const [busy, setBusy] = useState(false);
  const run = async (command) => {
    setBusy(true);
    try { await sendCommand(device.deviceId, command); onDone(); } catch (e) { onError(e); } finally { setBusy(false); }
  };
  return (
    <div className="actions">
      <button className="gray" disabled={busy} onClick={() => run('OPEN')}>열기</button>
      <button className="gray" disabled={busy} onClick={() => run('CLOSE')}>닫기</button>
    </div>
  );
}

// 같은 동 공용 엘리베이터: 우리 세대 층으로 호출 (다른 세대 호출이 있으면 차례를 기다림)
function ElevatorActions({ device, household, onDone, onError, onNotice }) {
  const [busy, setBusy] = useState(false);
  const floor = household?.floor;
  const call = async () => {
    setBusy(true);
    try {
      const r = await api('/elevator/calls', { method: 'POST', body: { deviceId: device.deviceId } });
      onNotice(r.waitingAhead ? `${r.floor}층으로 호출했습니다 · 앞에 다른 세대 호출 ${r.waitingAhead}건` : `${r.floor}층으로 호출했습니다`);
      onDone();
    } catch (e) { onError(e); } finally { setBusy(false); }
  };
  return (
    <div className="actions">
      <button className="primary" disabled={busy || !floor} onClick={call}>{floor ? `${floor}층으로 호출` : '호출'}</button>
    </div>
  );
}

function DeviceCard({ d, household, onDone, onError, onNotice }) {
  const offline = d.status !== 'online';
  const on = !offline && d.power === 'on';
  const cls = `card${on ? ' on' : ''}`;
  const body = (
    <>
      <span className="pic"><DeviceIcon type={d.type} /></span>
      <span className="corner" title={offline ? '오프라인' : on ? '켜짐' : ''}>
        {offline ? <UnlinkIcon /> : on ? <PowerIcon /> : null}
      </span>
      <span className="name">{d.name}</span>
      <span className="meta">
        {d.shared ? `${d.dong}동 공용` : (d.location || '-')}<i />
        {offline ? <span className="offline">오프라인 상태</span> : <span className={on ? 'on' : ''}>{summary(d)}</span>}
      </span>
    </>
  );
  // 커튼·엘리베이터는 카드 안에 버튼이 있어서 카드 전체를 링크로 만들지 않는다 (상세는 이름을 눌러 이동)
  if (d.type === 'curtain' || d.type === 'elevator') {
    return (
      <div className={cls}>
        <Link href={`/devices/${d.deviceId}`} style={{ display: 'contents' }}>{body}</Link>
        {d.type === 'curtain'
          ? <CurtainActions device={d} onDone={onDone} onError={onError} />
          : <ElevatorActions device={d} household={household} onDone={onDone} onError={onError} onNotice={onNotice} />}
      </div>
    );
  }
  return <Link href={`/devices/${d.deviceId}`} className={cls}>{body}</Link>;
}

// ---------------- 기기 등록 창 ----------------
// ---------------- 동·호수 입력 (세대가 없는 계정) ----------------
function HouseholdForm({ onSaved }) {
  const [dong, setDong] = useState('');
  const [ho, setHo] = useState('');
  const [errors, setErrors] = useState({});
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    const errs = householdErrors(dong, ho);
    setErrors(errs);
    setFormError('');
    if (Object.keys(errs).length) return;
    setBusy(true);
    try {
      onSaved(await api('/devices/household', { method: 'PUT', body: { dong: cleanNo(dong), ho: cleanNo(ho) } }));
    } catch (err) {
      if (err.details) setErrors(Object.fromEntries(err.details.map((x) => [x.field, x.message])));
      else setFormError(err.message);
      setBusy(false);
    }
  }

  return (
    <form className="row-card household-form" onSubmit={submit} noValidate>
      <div className="rh"><b>우리 집 동·호수</b></div>
      <p className="hint">기기는 세대(동·호수)마다 등록하고 제어합니다. 같은 동·호수 가족은 기기를 함께 씁니다.</p>
      <div className="two-col">
        <div>
          <label htmlFor="hh-dong">동</label>
          <input id="hh-dong" placeholder="101" value={dong} className={errors.dong ? 'invalid' : ''} onChange={(e) => setDong(e.target.value)} />
          {errors.dong && <div className="field-error">{errors.dong}</div>}
        </div>
        <div>
          <label htmlFor="hh-ho">호수</label>
          <input id="hh-ho" placeholder="1203" value={ho} className={errors.ho ? 'invalid' : ''} onChange={(e) => setHo(e.target.value)} />
          {errors.ho && <div className="field-error">{errors.ho}</div>}
        </div>
      </div>
      {formError && <div className="form-error">{formError}</div>}
      <div className="stack"><button className="primary" type="submit" disabled={busy}>{busy ? '저장 중…' : '저장하기'}</button></div>
    </form>
  );
}

// 공용 엘리베이터 사용 / 미사용 카드 (기기 등록 창과 따로, 기기 현황 화면에 둠. 누르면 바로 저장)
function ElevatorUsage({ household, onChanged }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const use = Boolean(household?.useElevator);
  async function set(next) {
    if (next === use || busy) return;
    setBusy(true);
    setError('');
    try {
      onChanged(await api('/devices/household/elevator', { method: 'PUT', body: { use: next } }));
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  }
  return (
    <section className="row-card elevator-usage" aria-labelledby="elev-usage-title">
      <div className="rh">
        <b id="elev-usage-title">공용 엘리베이터</b>
        <small>{household.dong}동 세대 공용 · {use ? '사용 중' : '미사용'}</small>
      </div>
      <div className="seg" role="radiogroup" aria-labelledby="elev-usage-title" style={{ gridTemplateColumns: '1fr 1fr' }}>
        <button type="button" role="radio" aria-checked={use} className={use ? 'selected' : ''} disabled={busy} onClick={() => set(true)}>사용</button>
        <button type="button" role="radio" aria-checked={!use} className={!use ? 'selected' : ''} disabled={busy} onClick={() => set(false)}>미사용</button>
      </div>
      <p className="hint">
        {use
          ? `아래 기기 목록의 엘리베이터 카드에서 우리 층(${household.floor}층)으로 호출할 수 있습니다.`
          : `사용으로 바꾸면 ${household.dong}동 엘리베이터가 기기 목록에 나타나고 우리 층(${household.floor}층)으로 호출할 수 있습니다.`}
      </p>
      {error && <div className="field-error">{error}</div>}
    </section>
  );
}

function RegisterDialog({ household, onClose, onRegistered }) {
  const [type, setType] = useState('');
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [location, setLocation] = useState('');
  const [errors, setErrors] = useState({});
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);

  // Esc 로 닫기
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const selected = REGISTER_TYPES.find((t) => t.value === type);

  // 종류를 고르면 이름을 직접 바꾸기 전까지 "<위치> <종류>" 로 채워 둔다
  function pick(value) {
    const t = REGISTER_TYPES.find((x) => x.value === value);
    setType(value);
    setErrors((e) => ({ ...e, type: undefined }));
    if (!nameTouched && t) setName(`${location ? `${location} ` : ''}${t.label}`);
  }
  function changeLocation(v) {
    setLocation(v);
    if (!nameTouched && selected) setName(`${v ? `${v} ` : ''}${selected.label}`);
  }

  async function submit(e) {
    e.preventDefault();
    const errs = {};
    if (!type) errs.type = '기기 종류를 선택하세요.';
    if (!name.trim()) errs.name = '기기 이름을 입력하세요.';
    setErrors(errs);
    setFormError('');
    if (Object.keys(errs).length) return;

    setBusy(true);
    try {
      const d = await api('/devices', { method: 'POST', body: { type, name: name.trim(), location: location.trim() || null } });
      onRegistered(d);
    } catch (err) {
      if (err.details) setErrors(Object.fromEntries(err.details.map((x) => [x.field, x.message])));
      else setFormError(err.message);
      setBusy(false);
    }
  }

  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <form className="sheet" onSubmit={submit} noValidate role="dialog" aria-modal="true" aria-labelledby="reg-title">
        <div className="grab" />
        <div className="head">
          <h2 id="reg-title">기기 등록</h2>
          <button type="button" className="close" onClick={onClose} disabled={busy} aria-label="닫기">✕</button>
        </div>
        <p className="hint">새 가전 기기를 우리 집({household.dong}동 {household.ho}호)에 연결합니다</p>

        <label id="reg-type-label">기기 종류</label>
        <div className={`type-grid${errors.type ? ' invalid' : ''}`} role="radiogroup" aria-labelledby="reg-type-label">
          {REGISTER_TYPES.map((t, i) => (
            <button key={t.value} type="button" role="radio" aria-checked={type === t.value}
              className={type === t.value ? 'selected' : ''} onClick={() => pick(t.value)} autoFocus={i === 0}>
              <DeviceIcon type={t.value} />{t.label}
            </button>
          ))}
        </div>
        {errors.type && <div className="field-error">{errors.type}</div>}

        <label htmlFor="reg-location">설치 위치</label>
        <input id="reg-location" placeholder="거실" value={location} onChange={(e) => changeLocation(e.target.value)} />
        {errors.location && <div className="field-error">{errors.location}</div>}

        <label htmlFor="reg-name">기기 이름</label>
        <input id="reg-name" placeholder="거실 조명" value={name} className={errors.name ? 'invalid' : ''}
          onChange={(e) => { setName(e.target.value); setNameTouched(true); }} />
        {errors.name && <div className="field-error">{errors.name}</div>}

        <label>기기 ID</label>
        <div className="auto-id">
          자동 생성 · {selected ? `${type}-${household.dong}-${household.ho}-01` : '<종류>-<동>-<호>-<순번>'} 형식
        </div>

        {formError && <div className="form-error">{formError}</div>}
        <div className="row-btns">
          <button type="button" className="gray" onClick={onClose} disabled={busy}>취소</button>
          <button className="primary" type="submit" disabled={busy}>{busy ? '등록 중…' : '등록하기'}</button>
        </div>
      </form>
    </div>
  );
}

// ---------------- 기기 현황 ----------------
export default function DevicesPage() {
  const [devices, setDevices] = useState(null);
  const [household, setHousehold] = useState(undefined); // undefined = 불러오는 중, null = 동·호수 없음
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [registering, setRegistering] = useState(false);
  const [userName, setUserName] = useState('');

  const load = useCallback(async () => {
    try {
      const hh = await api('/devices/household');
      setHousehold(hh);
      if (!hh) { setDevices([]); return; }
      setDevices(await api('/devices'));
    } catch (e) {
      if (e.code === 'HOUSEHOLD_REQUIRED') setHousehold(null);
      else if (e.status !== 401) setError(e.message);
    }
  }, []);

  useEffect(() => {
    if (!tokens.access) { goLogin(); return; }
    setUserName(currentUser()?.name ?? '');
    // 상세 화면의 하단 탭 "기기 등록"으로 들어오면 (/devices?register=1) 등록 창을 연다
    if (new URLSearchParams(window.location.search).get('register') === '1') {
      setRegistering(true);
      window.history.replaceState(null, '', '/devices');
    }
    load();
    const t = setInterval(load, POLL_MS);
    return () => clearInterval(t);
  }, [load]);

  const onError = (e) => setError(e.message);
  const onNotice = (msg) => { setError(''); setNotice(msg); };
  // 동·호수가 없으면 등록 창 대신 동·호수 입력부터
  const openRegister = useCallback(() => { if (household) setRegistering(true); }, [household]);
  const onHouseholdSaved = (hh) => {
    setHousehold(hh);
    setNotice(`우리 집이 ${hh.dong}동 ${hh.ho}호로 등록되었습니다`);
    load();
  };
  const onHouseholdChanged = (hh) => {
    setHousehold(hh);
    setNotice(hh.useElevator ? `${hh.dong}동 공용 엘리베이터를 사용합니다` : '공용 엘리베이터를 사용하지 않습니다');
    load();
  };
  const closeRegister = useCallback(() => setRegistering(false), []);
  const onRegistered = (d) => {
    setRegistering(false);
    setNotice(`등록되었습니다 · ${d.name} (기기 ID: ${d.deviceId})`);
    load();
  };

  // 요약 카드 숫자 (목록에서 계산)
  const total = devices?.length;
  const online = devices?.filter((d) => d.status === 'online').length;
  const poweredOn = devices?.filter((d) => d.status === 'online' && d.power === 'on').length;
  const n = (v) => (v ?? '-');

  return (
    <>
      <main className="page">
        <div className="topbar">
          <span className="home">{household ? `${household.dong}동 ${household.ho}호` : '홈'}</span>
          <button type="button" className="plus-btn" onClick={openRegister} aria-label="기기 등록"><PlusIcon /></button>
        </div>

        <section className="summary" aria-label="우리 집 요약">
          <div className="main"><CloudHomeIcon /><b>{n(poweredOn)}<small>대 켜짐</small></b></div>
          <div className="stats">
            <div><b>{n(total)}대</b><span>전체 기기</span></div>
            <div><b>{n(online)}대</b><span>온라인</span></div>
            <div><b>{total === undefined ? '-' : total - online}대</b><span>오프라인</span></div>
          </div>
        </section>

        {household && <ElevatorUsage household={household} onChanged={onHouseholdChanged} />}

        <div className="list-head"><b>모든 기기</b><span>{userName ? `${userName}님` : ''}</span></div>

        {error && <div className="error-bar" onClick={() => setError('')}>{error}</div>}
        {notice && <div className="error-bar ok" onClick={() => setNotice('')}>{notice}</div>}

        {household === null ? <HouseholdForm onSaved={onHouseholdSaved} /> : devices === null ? <p className="hint" style={{ margin: '0 4px' }}>불러오는 중…</p> : devices.length === 0 ? (
          <div className="empty">
            <div className="logo lg"><LogoIcon /></div>
            <p className="title">등록된 기기가 없습니다.</p>
            <p className="hint">오른쪽 위 + 버튼으로 기기를 등록하세요</p>
            <button className="primary" onClick={openRegister}>기기 등록하기</button>
          </div>
        ) : (
          <div className="grid">
            {devices.map((d) => <DeviceCard key={d.deviceId} d={d} household={household} onDone={load} onError={onError} onNotice={onNotice} />)}
          </div>
        )}
      </main>
      <TopBar onRegister={openRegister} />
      {registering && household && (
        <RegisterDialog household={household} onClose={closeRegister} onRegistered={onRegistered} />
      )}
    </>
  );
}
