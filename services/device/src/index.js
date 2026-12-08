'use strict';
/**
 * device-service : 기기 등록 · 조회 · 삭제 + 세대(동·호수) · 공용 엘리베이터 사용 설정 (포트 3002)
 *   GET    /api/v1/devices                      US-04 (type, status 필터, 현재 상태 포함) 우리 세대 기기 + 사용 중인 동 공용 엘리베이터
 *   POST   /api/v1/devices                      US-03 기기 등록 (우리 세대에 등록, 엘리베이터는 등록하지 않음)
 *   GET    /api/v1/devices/household            내 세대 (동 · 호수 · 층 · 엘리베이터 사용 여부). 없으면 data: null
 *   PUT    /api/v1/devices/household            동 · 호수 등록/변경 { dong, ho }
 *   PUT    /api/v1/devices/household/elevator   공용 엘리베이터 사용 / 미사용 { use: true | false }
 *   GET    /api/v1/devices/:deviceId            US-05
 *   GET    /api/v1/devices/:deviceId/state      US-05
 *   DELETE /api/v1/devices/:deviceId            US-06 (공용 엘리베이터는 삭제하지 않고 "미사용"으로 바꿈)
 *
 * 세대 규칙 (common/src/household.js)
 *  - 기기는 세대(동+호수)에 속한다. 같은 동·호수로 가입한 가족은 같은 기기를 보고 제어한다
 *  - 엘리베이터는 동마다 한 대(elevator-<동>)인 공용 기기. "사용"으로 설정한 세대만 목록에 보이고 호출할 수 있다
 *  - household 주소는 Gateway 라우트(/api/v1/devices 접두사)를 그대로 쓰려고 /devices 아래에 둔다
 *
 * 기기 등록/삭제 시 MQTT meta 토픽(retained)을 발행해서 시뮬레이터가 가상 기기를 만들고 지우게 한다.
 * 상태(device_states)와 연결 상태(devices.status)는 telemetry-service 가 MQTT 를 받아 갱신한다.
 */
const {
  createService, createPool, requireUser, connectMqtt, express, envInt,
  Errors, ok, wrap, tx, topics, DEVICE_TYPES, initialState,
  validateHousehold, floorOf, homeKey, elevatorHomeKey, elevatorDeviceId,
} = require('@homeiot/common');

const svc = createService('device-service');
const { logger } = svc;
const pool = createPool(logger);
const mqtt = connectMqtt('device-service', logger);

const DEVICE_ID_RE = /^[a-z0-9][a-z0-9-]{2,49}$/;
const RESERVED_IDS = new Set(['household']); // /devices/household 주소와 겹치지 않게

const SELECT_DEVICE = `
  SELECT d.device_id, d.user_id, d.household_id, d.dong, h.ho, d.home_id,
         d.name, d.type, d.location, d.status, d.last_seen_at, d.created_at,
         s.power, s.state, s.updated_at AS state_updated_at
  FROM devices d
  LEFT JOIN households h ON h.household_id = d.household_id
  LEFT JOIN device_states s ON s.device_id = d.device_id`;

const toDevice = (row) => ({
  deviceId: row.device_id,
  userId: row.user_id === null ? null : Number(row.user_id),
  householdId: row.household_id === null ? null : Number(row.household_id),
  homeId: row.home_id,          // MQTT 토픽 home/{homeId}/... (control-service 가 명령 발행에 씀)
  dong: row.dong,
  ho: row.ho ?? null,           // 공용 엘리베이터는 null
  shared: row.type === 'elevator',
  name: row.name,
  type: row.type,
  location: row.location,
  status: row.status,
  lastSeenAt: row.last_seen_at,
  createdAt: row.created_at,
  power: row.power,
  state: row.state ?? {},
  updatedAt: row.state_updated_at,
});

const publishMeta = (row) =>
  mqtt.publish(topics.meta(row.home_id, row.device_id), {
    deviceId: row.device_id, type: row.type, name: row.name, location: row.location,
    dong: row.dong, ho: row.ho ?? null, shared: row.type === 'elevator',
  }, { retain: true });

// ---------------- 세대 ----------------
/** 사용자의 세대. 없으면 null */
async function findHousehold(userId, db = pool) {
  const { rows } = await db.query(
    `SELECT h.household_id, h.dong, h.ho, h.use_elevator
     FROM users u JOIN households h ON h.household_id = u.household_id WHERE u.user_id = $1`, [userId]);
  return rows[0] ?? null;
}

/** 사용자의 세대. 없으면 409 HOUSEHOLD_REQUIRED (화면은 동·호수 입력 창을 띄운다) */
async function requireHousehold(userId) {
  const hh = await findHousehold(userId);
  if (!hh) throw Errors.householdRequired();
  return hh;
}

const toHousehold = (hh, elevator) => ({
  householdId: Number(hh.household_id),
  dong: hh.dong,
  ho: hh.ho,
  floor: floorOf(hh.ho),
  useElevator: hh.use_elevator,
  elevatorDeviceId: elevator?.device_id ?? null, // 동 공용 엘리베이터가 만들어져 있으면 그 ID
});

/** 이 세대가 볼 수 있는 기기인가: 우리 세대 기기 또는 (사용 중인) 같은 동 공용 엘리베이터 */
const canAccess = (row, hh) =>
  (row.household_id !== null && String(row.household_id) === String(hh.household_id))
  || (row.type === 'elevator' && row.dong === hh.dong && hh.use_elevator);

/** 볼 수 있는 기기만 조회. 없으면 404, 다른 세대 기기면 403 */
async function loadAccessible(deviceId, userId) {
  const hh = await requireHousehold(userId);
  const { rows } = await pool.query(`${SELECT_DEVICE} WHERE d.device_id = $1`, [deviceId]);
  if (!rows[0]) throw Errors.deviceNotFound();
  if (!canAccess(rows[0], hh)) throw Errors.forbidden();
  return { row: rows[0], hh };
}

/** 동 공용 엘리베이터가 없으면 만든다 (동마다 한 대). 만들었거나 이미 있는 기기 행을 돌려준다 */
async function ensureElevator(dong) {
  const deviceId = elevatorDeviceId(dong);
  await tx(pool, async (db) => {
    const { rowCount } = await db.query(
      `INSERT INTO devices (device_id, user_id, household_id, dong, home_id, name, type, location)
       VALUES ($1, NULL, NULL, $2, $3, $4, 'elevator', '공용') ON CONFLICT DO NOTHING`,
      [deviceId, dong, elevatorHomeKey(dong), `${dong}동 엘리베이터`]);
    if (rowCount) {
      const init = initialState('elevator');
      await db.query('INSERT INTO device_states (device_id, power, state) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [deviceId, init.power, init.state]);
      logger.info('shared elevator created', { deviceId, dong });
    }
  });
  const { rows } = await pool.query(`${SELECT_DEVICE} WHERE d.type = 'elevator' AND d.dong = $1`, [dong]);
  return rows[0];
}

async function findElevator(dong) {
  const { rows } = await pool.query("SELECT device_id FROM devices WHERE type = 'elevator' AND dong = $1", [dong]);
  return rows[0] ?? null;
}

const r = express.Router();
r.use(requireUser); // 사용자 식별: Gateway 가 넣어 준 x-user-id

// 내 세대 (없으면 null → 화면이 동·호수 입력 창을 띄움)
r.get('/devices/household', wrap(async (req, res) => {
  const hh = await findHousehold(req.user.id);
  ok(res, hh ? toHousehold(hh, await findElevator(hh.dong)) : null);
}));

// 동·호수 등록/변경. 같은 동·호수 세대가 이미 있으면 그 세대에 들어간다 (가족)
r.put('/devices/household', wrap(async (req, res) => {
  const { dong, ho } = validateHousehold(req.body?.dong, req.body?.ho);
  const hh = await tx(pool, async (db) => {
    const { rows } = await db.query(
      `INSERT INTO households (dong, ho) VALUES ($1, $2)
       ON CONFLICT (dong, ho) DO UPDATE SET dong = EXCLUDED.dong
       RETURNING household_id, dong, ho, use_elevator`, [dong, ho]);
    await db.query('UPDATE users SET household_id = $1 WHERE user_id = $2', [rows[0].household_id, req.user.id]);
    return rows[0];
  });
  if (hh.use_elevator) await ensureElevator(hh.dong).then(publishMeta).catch((err) => logger.warn('elevator meta failed', { err: err.message }));
  logger.info('household set', { userId: req.user.id, dong, ho });
  ok(res, toHousehold(hh, await findElevator(hh.dong)));
}));

// 공용 엘리베이터 사용 / 미사용 (기기 현황 화면의 공용 엘리베이터 카드)
r.put('/devices/household/elevator', wrap(async (req, res) => {
  const use = req.body?.use;
  if (typeof use !== 'boolean') throw Errors.invalid('use 는 true | false 여야 합니다.');
  const hh0 = await requireHousehold(req.user.id);
  const { rows } = await pool.query(
    'UPDATE households SET use_elevator = $1 WHERE household_id = $2 RETURNING household_id, dong, ho, use_elevator',
    [use, hh0.household_id]);
  const hh = rows[0];
  let elevator = null;
  if (use) {
    // 같은 동에서 처음 "사용"으로 바꾼 세대가 엘리베이터를 만든다. 이후 세대는 같은 엘리베이터를 같이 쓴다
    elevator = await ensureElevator(hh.dong);
    await publishMeta(elevator).catch((err) => logger.warn('meta publish failed', { err: err.message, deviceId: elevator.device_id }));
  } else {
    // 미사용: 이 세대 목록에서만 빠진다. 엘리베이터는 같은 동 다른 세대가 계속 쓰므로 지우지 않는다
    elevator = await findElevator(hh.dong);
  }
  logger.info('elevator usage set', { userId: req.user.id, householdId: hh.household_id, use });
  ok(res, toHousehold(hh, elevator));
}));

// ---------------- 기기 ----------------
r.get('/devices', wrap(async (req, res) => {
  const { type, status } = req.query;
  if (type && !DEVICE_TYPES.includes(type)) throw Errors.invalid(`type 은 ${DEVICE_TYPES.join(' | ')} 중 하나여야 합니다.`);
  if (status && !['online', 'offline'].includes(status)) throw Errors.invalid('status 는 online | offline 중 하나여야 합니다.');
  const hh = await requireHousehold(req.user.id);
  const { rows } = await pool.query(
    `${SELECT_DEVICE}
     WHERE (d.household_id = $1 OR (d.type = 'elevator' AND d.dong = $2 AND $3::boolean))
       AND ($4::text IS NULL OR d.type = $4) AND ($5::text IS NULL OR d.status = $5)
     ORDER BY d.created_at`,
    [hh.household_id, hh.dong, hh.use_elevator, type ?? null, status ?? null],
  );
  ok(res, rows.map(toDevice));
}));

/**
 * 기기 ID 자동 생성: <종류>-<동>-<호>-<순번 2자리>  예) light-101-1203-01, light-101-1203-02
 * 세대·종류별로 지금 있는 가장 큰 순번 + 1 (삭제된 번호는 다시 쓰지 않도록 최댓값 기준)
 */
async function nextDeviceId(db, type, hh) {
  const prefix = `${type}-${hh.dong}-${hh.ho}-`;
  const { rows } = await db.query('SELECT device_id FROM devices WHERE device_id LIKE $1', [`${prefix}%`]);
  const max = rows.reduce((m, r) => {
    const n = Number.parseInt(r.device_id.slice(prefix.length), 10);
    return Number.isInteger(n) && n > m ? n : m;
  }, 0);
  return `${prefix}${String(max + 1).padStart(2, '0')}`;
}

/**
 * 기기 등록 (US-03)
 *  - deviceId 를 보내지 않으면 서버가 자동 생성 (화면은 항상 자동 생성)
 *  - deviceId 를 보내면 그 값을 사용 (API 직접 호출·테스트용, 중복이면 409)
 */
r.post('/devices', wrap(async (req, res) => {
  const { deviceId: requestedId, name, type, location } = req.body ?? {};
  const details = [];
  const auto = requestedId === undefined || requestedId === null || requestedId === '';
  if (!auto && (typeof requestedId !== 'string' || !DEVICE_ID_RE.test(requestedId) || RESERVED_IDS.has(requestedId))) details.push({ field: 'deviceId', message: '기기 ID는 소문자·숫자·하이픈 3~50자 (예: light-living-01)' });
  if (typeof name !== 'string' || !name.trim() || name.length > 100) details.push({ field: 'name', message: '기기 이름을 입력하세요 (100자 이하).' });
  if (type === 'elevator') details.push({ field: 'type', message: '엘리베이터는 동 공용 기기라 등록하지 않습니다. 기기 현황 화면의 공용 엘리베이터 카드에서 "사용"을 누르세요.' });
  else if (!DEVICE_TYPES.includes(type)) details.push({ field: 'type', message: `기기 종류는 ${DEVICE_TYPES.filter((t) => t !== 'elevator').join(', ')} 중 하나` });
  if (location !== undefined && location !== null && (typeof location !== 'string' || location.length > 50)) details.push({ field: 'location', message: '설치 위치는 50자 이하' });
  if (details.length) throw Errors.invalid('입력값을 확인하세요.', details);

  const hh = await requireHousehold(req.user.id);
  const init = initialState(type);
  let row;
  // 자동 생성은 동시에 등록하면 같은 번호가 나올 수 있어 중복이면 다시 시도
  for (let attempt = 1; !row; attempt++) {
    try {
      row = await tx(pool, async (db) => {
        const deviceId = auto ? await nextDeviceId(db, type, hh) : requestedId;
        await db.query(
          `INSERT INTO devices (device_id, user_id, household_id, dong, home_id, name, type, location)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [deviceId, req.user.id, hh.household_id, hh.dong, homeKey(hh.dong, hh.ho), name.trim(), type, location?.trim() || null],
        );
        await db.query('INSERT INTO device_states (device_id, power, state) VALUES ($1, $2, $3)',
          [deviceId, init.power, init.state]);
        const { rows } = await db.query(`${SELECT_DEVICE} WHERE d.device_id = $1`, [deviceId]);
        return rows[0];
      });
    } catch (e) {
      if (e.code !== '23505') throw e;
      if (!auto || attempt >= 5) throw Errors.deviceDuplicated();
    }
  }
  await publishMeta(row).catch((err) => logger.warn('meta publish failed', { err: err.message, deviceId: row.device_id }));
  logger.info('device registered', { deviceId: row.device_id, type, userId: req.user.id, homeId: row.home_id, autoId: auto });
  ok(res, toDevice(row), 201);
}));

r.get('/devices/:deviceId', wrap(async (req, res) => {
  const { row } = await loadAccessible(req.params.deviceId, req.user.id);
  ok(res, toDevice(row));
}));

r.get('/devices/:deviceId/state', wrap(async (req, res) => {
  const { row: d } = await loadAccessible(req.params.deviceId, req.user.id);
  ok(res, { deviceId: d.device_id, type: d.type, status: d.status, power: d.power, state: d.state ?? {}, updatedAt: d.state_updated_at });
}));

r.delete('/devices/:deviceId', wrap(async (req, res) => {
  const { row: d } = await loadAccessible(req.params.deviceId, req.user.id);
  if (d.type === 'elevator') throw Errors.invalid('공용 엘리베이터는 삭제할 수 없습니다. 기기 현황 화면의 공용 엘리베이터 카드에서 "미사용"으로 바꾸세요.');
  await pool.query('DELETE FROM devices WHERE device_id = $1', [d.device_id]);
  // retained 메시지 지우기 = 빈 페이로드를 retain 으로 발행
  await mqtt.publish(topics.meta(d.home_id, d.device_id), null, { retain: true })
    .catch((err) => logger.warn('meta clear failed', { err: err.message }));
  logger.info('device deleted', { deviceId: d.device_id, userId: req.user.id });
  ok(res, { deviceId: d.device_id, deleted: true });
}));

svc.app.use('/api/v1', r);

// 브로커가 초기화돼도 시뮬레이터가 기기를 알 수 있도록, 연결될 때마다 등록 기기 meta 를 다시 발행
mqtt.client.on('connect', async () => {
  try {
    const { rows } = await pool.query(
      `SELECT d.device_id, d.home_id, d.dong, h.ho, d.type, d.name, d.location
       FROM devices d LEFT JOIN households h ON h.household_id = d.household_id`);
    await Promise.all(rows.map(publishMeta));
    logger.info('device meta republished', { count: rows.length });
  } catch (err) {
    logger.warn('meta republish failed', { err: err.message });
  }
});

svc.start({
  port: envInt('PORT', 3002),
  readiness: async () => {
    await pool.query('SELECT 1');
    if (!mqtt.isConnected()) throw new Error('mqtt not connected');
  },
  onShutdown: async () => { mqtt.client.end(); await pool.end(); },
});
