const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseConfig } = require('../dist/config');
const { parseStatus, isDeviceError, WorkStatus, WorkMode, Direction, CleanSpeed } = require('../dist/status');

test('rejects invalid envelopes, arrays, and messages without recognized fields', () => {
  for (const data of [null, [], 2, 'timeout', {}, { dps: null }, { dps: [] },
    { dps: false }, { dps: {} }, { dps: { 999: 1 } }, { dps: Object.create({ 2: true }) }]) {
    assert.equal(parseStatus(data), undefined);
  }
});

test('normalizes known enum values, ignores unknown keys and copies validated data', () => {
  const raw = { 2: true, 3: 'Forward', 5: 'Auto', 15: 'Completed', 101: false, 102: 'Boost_IQ', 104: 0, 999: 'unused' };
  const parsed = parseStatus({ devId: 'test', dps: raw });
  raw[104] = 99;
  assert.deepEqual(parsed, { devId: 'test', dps: {
    2: false, 3: Direction.FORWARD, 5: WorkMode.AUTO, 15: WorkStatus.CHARGING_COMPLETED,
    101: false, 102: CleanSpeed.BOOST_IQ, 104: 0,
  } });
  assert.deepEqual(parseStatus({ dps: { 2: true, 15: 'not-known' } }).dps, { 2: true, 15: null });
});

test('rejects malformed readings while retaining independent valid fields', () => {
  for (const value of [-1, 101, 0.5, Infinity, NaN, null, '5', true, {}, []]) {
    assert.deepEqual(parseStatus({ dps: { 2: false, 104: value } }).dps, { 2: false, 104: null });
  }
  for (const value of [false, {}, [], null, '  ', NaN, Infinity, 2.5]) {
    assert.equal(parseStatus({ dps: { 106: value } }).dps[106], null);
  }
  for (const value of ['0', 0, 'no_error', 2, 'Wheel_stuck']) {
    const code = parseStatus({ dps: { 106: value } }).dps[106];
    assert.equal(code, value);
    assert.equal(isDeviceError(code), value === 2 || value === 'Wheel_stuck');
  }
});

test('rejects malformed configuration without logging credentials or discarding valid devices', () => {
  const messages = [];
  const log = { error: msg => messages.push(msg), warn: msg => messages.push(msg) };
  const base = { name: 'Vacuum', deviceId: 'test', localKey: 'x'.repeat(16) };
  for (const input of [undefined, null, {}, { devices: 'wrong' }]) {
    assert.deepEqual(parseConfig(input, log).devices, []);
  }

  const config = parseConfig({ debugLogEnabled: 'false', devices: [
    null,
    { ...base, deviceId: 5 },
    { ...base, name: '   ' },
    { ...base, localKey: 'too-short' },
    { ...base, deviceIp: false },
    { ...base, findButtonEnabled: 'false' },
    { ...base, deviceIp: ' ', errorSensorEnabled: true },
    { ...base, deviceId: ' test ' },
    { ...base, deviceId: 'second', deviceIp: '192.0.2.7' },
  ] }, log);

  assert.equal(config.debugLogEnabled, false);
  assert.deepEqual(config.devices.map(d => d.deviceId), ['test', 'second']);
  assert.equal(config.devices[0].errorSensorEnabled, true);
  assert.equal(config.devices[0].findButtonEnabled, false);
  assert.equal('deviceIp' in config.devices[0], false);
  assert.equal(config.devices[1].deviceIp, '192.0.2.7');
  assert.match(messages.join(' '), /duplicate deviceId/);
  assert.doesNotMatch(messages.join(' '), /too-short|xxxxxxxxxxxxxxxx/);
});
