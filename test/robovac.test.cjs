const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate: flush } = require('node:timers/promises');
const hap = require('hap-nodejs');
const TuyAPI = require('tuyapi');
const { EufyRobovacAccessory } = require('../dist/accessory');

// Exercise the plugin's HomeKit handlers without opening a socket.
function setup(t, snapshot, discover = async () => true) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  let connected = false;
  const mock = (name, fn) => t.mock.method(TuyAPI.prototype, name, fn).mock;
  const finds = mock('find', discover);
  mock('isConnected', () => connected);
  mock('connect', async function () {
    connected = true;
    this.emit('connected');
  });
  mock('disconnect', function () {
    connected = false;
    this.emit('disconnected');
  });
  const reads = mock('get', async function () {
    const data = { dps: { ...snapshot } };
    this.emit('data', data);
    return data;
  });
  const writes = mock('set', async () => ({}));
  const accessory = new hap.Accessory('Vacuum', hap.uuid.generate('test'));
  const plugin = new EufyRobovacAccessory(
    { ...hap, api: { hap } }, accessory,
    { name: 'Vacuum', deviceId: 'test', localKey: 'x'.repeat(16), useSwitchService: false,
      findButtonEnabled: true, batteryInformationEnabled: true, errorSensorEnabled: true },
    { debug() {}, info() {}, warn() {}, error() {} },
  );
  const vac = plugin.roboVac;
  const on = accessory.getService('Vacuum').getCharacteristic(hap.Characteristic.On);
  const find = accessory.getService('FindRobot').getCharacteristic(hap.Characteristic.On);
  return { vac, on, find, plugin, reads, writes, finds };
}

test('a sleeping vacuum with a latched start flag and no locate field is off', async t => {
  const { on, find, plugin, reads, finds } = setup(t, { 1: true, 2: true, 15: 'Sleeping', 104: 42, 106: 2 },
    () => new Promise(resolve => setTimeout(resolve, 3900)));
  const result = Promise.all([on.handleGetRequest(), find.handleGetRequest(), plugin.getErrorStatus()]);
  t.mock.timers.tick(3900);
  assert.deepEqual(await result, [false, false, true]);
  assert.equal(finds.callCount(), 1);
  assert.equal(reads.callCount(), 1);
});

test('pushes and reads use the same activity and respect later boolean-only updates', async t => {
  const { vac, on, find, plugin } = setup(t, { 2: false, 15: 'Running', 103: true, 106: 0 });
  assert.equal(await on.handleGetRequest(), true);
  assert.equal(await find.handleGetRequest(), true);
  assert.equal(await plugin.getErrorStatus(), false);
  for (const activity of ['Sleeping', 'standby', 'Charging', 'completed', 'Recharge']) {
    vac.api.emit('dp-refresh', { dps: { 15: activity } });
    assert.equal(on.value, false);
    assert.equal(await on.handleGetRequest(), false);
    vac.api.emit('data', { dps: { 2: true } });
    assert.equal(on.value, true);
    assert.equal(await on.handleGetRequest(), true);
  }
  vac.api.emit('data', { dps: { 2: false, 15: 'unknown', 106: '0' } });
  assert.equal(on.value, false);
  assert.equal(await plugin.getErrorStatus(), false);
});

test('a partial poll does not revive a stale Off value or suppress docking', async t => {
  const { vac, on, reads, writes } = setup(t, { 104: 54 });
  await flush();
  vac.api.emit('data', { dps: { 2: false } });
  await on.handleSetRequest(true);
  t.mock.timers.tick(61_000);
  vac.api.emit('dp-refresh', { dps: { 104: 55 } });
  await assert.rejects(vac.getRunning(), /Missing or invalid/);
  await assert.rejects(vac.getRunning(), /Missing or invalid/);
  assert.equal(reads.callCount(), 1);
  await on.handleSetRequest(false);
  assert.deepEqual(writes.calls.map(c => c.arguments[0]), [{ dps: 2, set: true }, { dps: 101, set: true }]);
});

test('an acknowledged start without an activity update cannot swallow an immediate Off', async t => {
  const { on, writes } = setup(t, { 2: true, 15: 'Sleeping' });
  assert.equal(await on.handleGetRequest(), false);
  await on.handleSetRequest(true);
  await on.handleSetRequest(false);
  assert.deepEqual(writes.calls.map(c => c.arguments[0]), [{ dps: 2, set: true }, { dps: 101, set: true }]);
});

test('disconnect clears cached On and interrupts a pending read', async t => {
  const { vac, on, reads } = setup(t, { 2: true, 15: 'Sleeping' });
  await flush();
  vac.api.emit('data', { dps: { 2: true } });
  assert.equal(await on.handleGetRequest(), true);
  vac.api.disconnect();
  assert.equal(vac.getRunningCached(), null);
  reads.mockImplementationOnce(() => new Promise(() => {}));
  const pending = vac.getRunning();
  await flush();
  vac.api.disconnect();
  const next = on.handleGetRequest();
  await assert.rejects(pending, /disconnected/);
  assert.equal(await next, false);
  assert.equal(vac.api.isConnected(), true);
  assert.equal(reads.callCount(), 2);
});

test('lost replies cannot block the next poll or overwrite its result', async t => {
  const { vac, on, reads } = setup(t, { 2: false });
  await flush();
  let release;
  reads.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const pending = vac.getRunning();
  await flush();
  t.mock.timers.tick(3000);
  await assert.rejects(pending, /timed out/);
  assert.equal(await on.handleGetRequest(), false);
  release({ dps: { 2: true } });
  await flush();
  assert.equal(vac.getRunningCached(), false);
  assert.equal(reads.callCount(), 2);
});

test('slow discovery cannot dispatch a start after HomeKit has timed out', async t => {
  const { on, writes } = setup(t, {}, () => new Promise(resolve => setTimeout(resolve, 8000)));
  const result = on.handleSetRequest(true);
  t.mock.timers.tick(7000);
  await assert.rejects(result, code => code === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(writes.callCount(), 0);
});

test('invalid HomeKit writes cannot be mistaken for start or locate commands', async t => {
  const { plugin, writes } = setup(t, { 2: false });
  for (const value of ['false', 'true', '1', null, undefined, {}, 2, -1, NaN]) {
    for (const method of ['setRunning', 'setFindRobot']) {
      await assert.rejects(plugin[method](value), error => error.hapStatus === hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
    }
  }
  assert.equal(writes.callCount(), 0);
  await plugin.setFindRobot(0);
  await plugin.setRunning(1);
  assert.deepEqual(writes.calls.map(c => c.arguments[0]), [{ dps: 103, set: false }, { dps: 2, set: true }]);
});

test('invalid status does not publish false readings or trigger forced retries', async t => {
  const { plugin, vac, on, find, reads } = setup(t, { 2: true, 103: true, 104: 87, 15: 'Running', 106: 0 });
  const battery = plugin.batteryService.getCharacteristic(hap.Characteristic.BatteryLevel);
  const error = plugin.errorSensorService.getCharacteristic(hap.Characteristic.MotionDetected);
  assert.equal(await on.handleGetRequest(), true);
  assert.equal(battery.value, 87);
  vac.api.emit('dp-refresh', { dps: { 2: 'false', 103: 0, 104: -1, 15: '?', 106: {} } });
  assert.equal(on.value, true);
  assert.equal(find.value, true);
  assert.equal(battery.value, 87);
  assert.equal(error.value, false);
  for (const read of ['getRunning', 'getFindRobot', 'getBatteryLevel', 'getLowBattery', 'getCharging', 'getErrorStatus']) {
    await assert.rejects(plugin[read](), e => e.hapStatus === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }
  assert.equal(vac.getRunningCached(), null);
  assert.equal(vac.getBatteryLevelCached(), null);
  assert.equal(reads.callCount(), 1);
});

test('a partial report can update the switch without manufacturing battery, charging or error data', async t => {
  const { plugin, vac, reads } = setup(t, { 2: false });
  assert.equal(await plugin.getRunning(), false);
  for (const read of ['getBatteryLevel', 'getLowBattery', 'getCharging', 'getErrorStatus']) {
    await assert.rejects(plugin[read](), e => e.hapStatus === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }
  vac.api.emit('data', { dps: { 104: 0, 15: 'Charging', 106: 0 } });
  assert.equal(await plugin.getLowBattery(), hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW);
  assert.equal(await plugin.getCharging(), hap.Characteristic.ChargingState.CHARGING);
  assert.equal(await plugin.getErrorStatus(), false);
  assert.equal(reads.callCount(), 1);
});

test('unrelated events cannot keep an old activity or battery level fresh', async t => {
  const { vac, reads } = setup(t, { 15: 'Sleeping', 104: 50 });
  await flush();
  vac.api.emit('data', { dps: { 15: 'Running', 104: 60 } });
  t.mock.timers.tick(55_000);
  vac.api.emit('dp-refresh', { dps: { 106: 0 } });
  assert.equal(vac.getRunningCached(), true);
  t.mock.timers.tick(6_000);
  assert.equal(vac.getRunningCached(), null);
  assert.equal(vac.getBatteryLevelCached(), null);
  assert.equal(await vac.getRunning(), false);
  assert.equal(await vac.getBatteryLevel(), 50);
  assert.equal(reads.callCount(), 1);
});

test('platform restores existing accessories and registers each valid new device once', async t => {
  const { EventEmitter } = require('node:events');
  const { EufyRobovacPlatform } = require('../dist/platform');
  t.mock.method(TuyAPI.prototype, 'find', async () => true);
  t.mock.method(TuyAPI.prototype, 'connect', async () => true);
  const registration = [];
  const api = Object.assign(new EventEmitter(), {
    hap,
    platformAccessory: hap.Accessory,
    registerPlatformAccessories(plugin, platform, accessories) {
      registration.push(...accessories);
    },
  });
  const restored = new hap.Accessory('Restored', hap.uuid.generate('restored'));
  const first = { name: 'First', deviceId: 'restored', localKey: 'x'.repeat(16) };
  const second = { ...first, name: 'Second', deviceId: 'new', useSwitchService: true };
  const log = { error() {}, warn() {}, info() {}, debug() {} };
  const platform = new EufyRobovacPlatform(log, { devices: [first, null, second, second] }, api);
  platform.configureAccessory(restored);
  api.emit('didFinishLaunching');
  assert.ok(restored.getService(hap.Service.Fan));
  assert.equal(registration.length, 1);
  assert.equal(registration[0].displayName, 'Second');
  assert.ok(registration[0].getService(hap.Service.Switch));
  assert.equal(registration[0].getService('FindRobot'), undefined);
  assert.equal(registration[0].context?.device, undefined);
});
