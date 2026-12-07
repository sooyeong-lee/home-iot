'use strict';
/**
 * 가전 기기 시뮬레이터 (포트 3005, 화면: /simulator)
 *  - 별도 Node.js 서비스, MQTT 클라이언트로만 동작 (서버 DB 에 접근하지 않음)
 *  - meta(retained) 를 받아 가상 기기 생성 → command 구독 → state 발행
 *  - SIM_INTERVAL_SEC 마다 모든 기기 state 재발행 (heartbeat, 오프라인 판정 기준)
 *  - 세대별: meta 의 동·호수(dong, ho)로 가상 기기를 세대마다 묶어 보여 준다 (homeId = <동>-<호>)
 *  - 엘리베이터: 동마다 한 대인 공용 기기 (homeId = <동>-common). 같은 동 여러 세대의 호출을 대기열에 쌓아
 *    차례대로 처리한다: call 수신 → (대기) → arriving → 층 이동 → arrived → 다음 호출
 *  - 화면: 세대 선택, 기기 상태, 상태 직접 변경(손으로 조작한 경우 재현), 도착 처리, 연결 끊기, 이벤트 로그(SSE)
 */
const path = require('node:path');
const {
  createService, connectMqtt, express, envInt,
  Errors, ok, wrap, topics, ALL_TOPICS, parseTopic, initialState, applyCommand, TYPE_LABELS,
  parseHomeKey, householdLabel, floorOf,
} = require('@homeiot/common');

const svc = createService('simulator');
const { logger, app } = svc;
const INTERVAL_SEC = envInt('SIM_INTERVAL_SEC', 5);
const FLOOR_MOVE_MS = envInt('SIM_FLOOR_MOVE_MS', 1500);
const DOOR_MS = envInt('SIM_DOOR_MS', 3000); // 도착 후 문이 열려 있는 시간. 지나면 다음 호출로 출발
const BASE = '/simulator';

/** key = `${homeId}/${deviceId}` */
const devices = new Map();
const eventLog = [];
const sseClients = new Set();

function broadcast(kind, data) {
  const line = `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) res.write(line);
}

function log(direction, topic, payload) {
  const e = { at: new Date().toISOString(), direction, topic, payload };
  eventLog.unshift(e);
  if (eventLog.length > 200) eventLog.pop();
  broadcast('log', e);
}

const callView = (c) => ({ callId: c.callId, floor: c.floor, dong: c.dong ?? null, ho: c.ho ?? null });

const view = (d) => ({
  key: `${d.homeId}/${d.deviceId}`, homeId: d.homeId, deviceId: d.deviceId, type: d.type,
  typeLabel: d.type === 'elevator' ? '공용 엘리베이터' : TYPE_LABELS[d.type],
  dong: d.dong, ho: d.ho, shared: d.shared, homeLabel: householdLabel(d.dong, d.ho), floor: d.ho ? floorOf(d.ho) : null,
  name: d.name, location: d.location, power: d.power, state: d.state, connected: d.connected,
  lastCommandAt: d.lastCommandAt,
  // 타이머 객체(call.timer)는 JSON으로 바꿀 수 없으므로 화면에 필요한 값만 보낸다
  call: d.call ? callView(d.call) : null,
  queue: (d.queue ?? []).map(callView),
});

async function publish(topic, payload, opts) {
  await mqtt.publish(topic, payload, opts);
  log('out', topic, payload);
}

async function publishState(d, extra = {}) {
  if (!d.connected) return;
  await publish(topics.state(d.homeId, d.deviceId), {
    ...extra, power: d.power, state: d.state, reportedAt: new Date().toISOString(),
  });
  broadcast('device', view(d));
}

// ---------------- MQTT 메시지 처리 ----------------
async function onMeta(t, payload) {
  const key = `${t.homeId}/${t.deviceId}`;
  if (!payload) { // retained 삭제 = 기기 삭제
    const old = devices.get(key);
    if (old?.call) clearInterval(old.call.timer);
    if (devices.delete(key)) broadcast('removed', { key });
    return;
  }
  // 세대 구조 이전에 등록된 기기(브로커에 남은 옛 meta: homeId 가 사용자 번호)는 만들지 않는다
  const home = parseHomeKey(t.homeId);
  if (!home) { logger.warn('legacy meta ignored', { topic: `${t.homeId}/${t.deviceId}` }); return; }
  let d = devices.get(key);
  if (!d) {
    const init = initialState(payload.type);
    d = {
      homeId: t.homeId, deviceId: t.deviceId, type: payload.type, power: init.power, state: init.state,
      connected: true, lastCommandAt: null, call: null, queue: [],
    };
    devices.set(key, d);
    logger.info('virtual device created', { key, type: payload.type });
  }
  d.dong = home.dong;
  d.ho = home.ho;
  d.shared = home.shared;
  d.name = payload.name;
  d.location = payload.location;
  await publish(topics.status(d.homeId, d.deviceId), { status: 'online' });
  await publishState(d);
}

async function onCommand(t, msg) {
  const d = devices.get(`${t.homeId}/${t.deviceId}`);
  if (!d || !d.connected || !msg) return; // 연결 끊긴 기기는 응답하지 않음 → 504 재현
  d.lastCommandAt = new Date().toISOString();
  try {
    const next = applyCommand(d.type, { power: d.power, state: d.state }, msg.command, msg.params ?? {});
    d.power = next.power;
    d.state = next.state;
    await publishState(d, { commandId: msg.commandId });
  } catch (e) {
    await publish(topics.state(d.homeId, d.deviceId), { commandId: msg.commandId, error: { code: e.code ?? 'COMMAND_FAILED', message: e.message } });
  }
}

// ---------------- 공용 엘리베이터 (대기열) ----------------
const waitingFloors = (d) => d.queue.map((c) => c.floor);

async function elevatorStatus(d, call, status, extra = {}) {
  await publish(topics.elevatorStatus(d.homeId), {
    callId: call.callId, deviceId: d.deviceId, status, currentFloor: d.state.currentFloor, ...extra,
  });
}

/** 대기열 맨 앞 호출로 출발. 대기열이 비면 호출 대기(idle) */
async function startNext(d) {
  if (d.call) return;
  const next = d.queue.shift();
  if (!next) {
    d.state = { ...d.state, callStatus: 'idle', targetFloor: null, waitingFloors: [] };
    await publishState(d);
    return;
  }
  d.call = next;
  d.state = { ...d.state, callStatus: 'arriving', targetFloor: next.floor, waitingFloors: waitingFloors(d) };
  await elevatorStatus(d, next, 'arriving');
  await publishState(d);
  next.timer = setInterval(() => {
    if (d.call !== next) return;
    const cur = d.state.currentFloor;
    if (cur === next.floor) { arrive(d).catch(() => {}); return; }
    let step = cur + (next.floor > cur ? 1 : -1);
    if (step === 0) step += next.floor > cur ? 1 : -1; // 0층은 없음
    d.state = { ...d.state, currentFloor: step };
    publishState(d).catch(() => {});
  }, FLOOR_MOVE_MS);
}

async function arrive(d) {
  const call = d.call;
  if (!call) return;
  clearInterval(call.timer);
  d.state = { ...d.state, currentFloor: call.floor, callStatus: 'arrived', targetFloor: null, waitingFloors: waitingFloors(d) };
  await elevatorStatus(d, call, 'arrived');
  await publishState(d);
  d.call = null;
  // 문이 열려 있는 동안 기다렸다가 다음 세대 호출로 출발 (없으면 호출 대기)
  setTimeout(() => { if (!d.call) startNext(d).catch(() => {}); }, DOOR_MS);
}

async function onElevatorCall(t, msg) {
  const d = devices.get(`${t.homeId}/${msg?.deviceId}`);
  if (!d || d.type !== 'elevator' || !d.connected) return;
  d.lastCommandAt = new Date().toISOString();
  const call = { callId: msg.callId, floor: msg.floor, dong: msg.dong ?? d.dong, ho: msg.ho ?? null };
  // 같은 층으로 가는 호출이 이미 있으면 실패 보고 (서버도 막지만 기기 쪽에서 한 번 더 확인)
  if (d.call?.floor === call.floor || d.queue.some((c) => c.floor === call.floor)) {
    await elevatorStatus(d, call, 'failed', { reason: 'duplicate-floor' });
    return;
  }
  d.queue.push(call);
  logger.info('elevator call queued', { deviceId: d.deviceId, callId: call.callId, floor: call.floor, ho: call.ho, queue: d.queue.length });
  if (d.call || d.state.callStatus === 'arrived') {
    // 이동 중이거나 문이 열려 있으면 대기열에서 기다린다 (requested 상태 그대로)
    d.state = { ...d.state, waitingFloors: waitingFloors(d) };
    await publishState(d);
    return;
  }
  await startNext(d);
}

const mqtt = connectMqtt('simulator', logger, {
  subscriptions: [ALL_TOPICS.meta, ALL_TOPICS.command, ALL_TOPICS.elevatorCall],
  onMessage: async (topic, payload) => {
    const t = parseTopic(topic);
    if (!t) return;
    if (t.channel !== 'meta') log('in', topic, payload);
    if (t.channel === 'meta') await onMeta(t, payload);
    else if (t.channel === 'command') await onCommand(t, payload);
    else if (t.channel === 'elevator/call') await onElevatorCall(t, payload);
  },
});
mqtt.client.on('connect', () => broadcast('mqtt', { connected: true }));
mqtt.client.on('close', () => broadcast('mqtt', { connected: false }));

// heartbeat
setInterval(() => {
  for (const d of devices.values()) publishState(d).catch(() => {});
}, INTERVAL_SEC * 1000);

// ---------------- 화면 + 화면용 API ----------------
const r = express.Router();
r.use(express.static(path.join(__dirname, '..', 'public')));

r.get('/api/devices', (req, res) => ok(res, { mqttConnected: mqtt.isConnected(), devices: [...devices.values()].map(view), log: eventLog.slice(0, 100) }));

// 세대 목록 (동 → 호수). 화면의 세대 선택용
function households() {
  const map = new Map();
  for (const d of devices.values()) {
    if (!d.ho) continue;
    const k = `${d.dong}-${d.ho}`;
    const h = map.get(k) ?? { homeId: k, dong: d.dong, ho: d.ho, floor: floorOf(d.ho), label: householdLabel(d.dong, d.ho), devices: 0 };
    h.devices += 1;
    map.set(k, h);
  }
  return [...map.values()].sort((a, b) => Number(a.dong) - Number(b.dong) || Number(a.ho) - Number(b.ho));
}

r.get('/api/households', (req, res) => ok(res, households()));

const find = (req) => {
  const d = devices.get(`${req.params.homeId}/${req.params.deviceId}`);
  if (!d) throw Errors.deviceNotFound();
  return d;
};

// 상태 직접 변경 (사용자가 기기를 손으로 조작한 경우)
r.post('/api/devices/:homeId/:deviceId/state', wrap(async (req, res) => {
  const d = find(req);
  const { power, state } = req.body ?? {};
  if (power !== undefined && d.power !== null) {
    if (!['on', 'off'].includes(power)) throw Errors.invalid('power 는 on | off');
    d.power = power;
  }
  if (state && typeof state === 'object') d.state = { ...d.state, ...state };
  await publishState(d);
  ok(res, view(d));
}));

// 엘리베이터 도착 처리
r.post('/api/devices/:homeId/:deviceId/arrive', wrap(async (req, res) => {
  const d = find(req);
  if (!d.call) throw Errors.invalid('이동 중인 호출이 없습니다.');
  await arrive(d);
  ok(res, view(d));
}));

// 연결 끊기/다시 연결 (오프라인·타임아웃 테스트)
r.post('/api/devices/:homeId/:deviceId/connection', wrap(async (req, res) => {
  const d = find(req);
  d.connected = Boolean(req.body?.connected);
  await publish(topics.status(d.homeId, d.deviceId), { status: d.connected ? 'online' : 'offline' });
  if (d.connected) await publishState(d);
  broadcast('device', view(d));
  ok(res, view(d));
}));

r.get('/api/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write(`event: mqtt\ndata: ${JSON.stringify({ connected: mqtt.isConnected() })}\n\n`);
  sseClients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
});

app.use(BASE, r);
app.get('/', (req, res) => res.redirect(BASE + '/'));

svc.start({
  port: envInt('PORT', 3005),
  readiness: async () => { if (!mqtt.isConnected()) throw new Error('mqtt not connected'); },
  onShutdown: async () => mqtt.client.end(),
});
