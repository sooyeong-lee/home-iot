'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateHousehold, floorOf, homeKey, elevatorHomeKey, elevatorDeviceId, parseHomeKey,
} = require('../common/src/household');
const { parseTopic, topics } = require('../common/src/topics');

test('동·호수 검사: 숫자만 남기고 문자열로 돌려준다', () => {
  assert.deepEqual(validateHousehold('101동', '1203호'), { dong: '101', ho: '1203' });
  assert.deepEqual(validateHousehold(101, 803), { dong: '101', ho: '803' });
});

test('동·호수 형식이 틀리면 400 과 field 별 메시지', () => {
  assert.throws(() => validateHousehold('', '1203'), (e) => e.status === 400 && e.details[0].field === 'dong');
  assert.throws(() => validateHousehold('101', '12'), (e) => e.status === 400 && e.details[0].field === 'ho');
  assert.throws(() => validateHousehold('101', '1200'), { status: 400 }); // 라인 번호 00 없음
  assert.throws(() => validateHousehold('0101', '803'), { status: 400 });
});

test('호수 앞자리가 층', () => {
  assert.equal(floorOf('803'), 8);
  assert.equal(floorOf('1203'), 12);
  assert.equal(floorOf('101'), 1);
});

test('세대 · 공용 엘리베이터 homeId', () => {
  assert.equal(homeKey('101', '1203'), '101-1203');
  assert.equal(elevatorHomeKey('101'), '101-common');
  assert.equal(elevatorDeviceId('101'), 'elevator-101');
  assert.deepEqual(parseHomeKey('101-1203'), { dong: '101', ho: '1203', shared: false });
  assert.deepEqual(parseHomeKey('101-common'), { dong: '101', ho: null, shared: true });
  assert.equal(parseHomeKey('7'), null); // 세대 구조 이전(사용자 번호) homeId
});

test('같은 동 세대는 같은 엘리베이터 토픽으로 호출', () => {
  assert.equal(topics.elevatorCall(elevatorHomeKey('101')), 'home/101-common/elevator/call');
  assert.deepEqual(parseTopic(topics.state(homeKey('101', '803'), 'light-101-803-01')),
    { homeId: '101-803', deviceId: 'light-101-803-01', channel: 'state' });
});
