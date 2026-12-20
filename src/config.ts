import type { Logger } from './consoleLogger';

export interface ConnectionConfig {
  readonly deviceId: string;
  readonly localKey: string;
  readonly deviceIp?: string;
}

export interface DeviceConfig extends ConnectionConfig {
  readonly name: string;
  readonly useSwitchService: boolean;
  readonly findButtonEnabled: boolean;
  readonly batteryInformationEnabled: boolean;
  readonly errorSensorEnabled: boolean;
}

export interface RobovacConfig {
  readonly debugLogEnabled: boolean;
  readonly devices: readonly DeviceConfig[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseDevice(value: unknown): DeviceConfig | string {
  if (!isRecord(value)) return 'expected a device object';

  const { name, deviceId, localKey, deviceIp, useSwitchService, findButtonEnabled,
    batteryInformationEnabled, errorSensorEnabled } = value;
  if (typeof name !== 'string' || name.trim() === '') return 'missing name';
  if (typeof deviceId !== 'string' || deviceId.trim() === '') return 'missing deviceId';
  if (typeof localKey !== 'string' || localKey.length !== 16 || localKey.trim() === '') {
    return 'expected a 16-character localKey';
  }
  if (deviceIp !== undefined && typeof deviceIp !== 'string') return 'invalid deviceIp';

  const flags = { useSwitchService, findButtonEnabled, batteryInformationEnabled, errorSensorEnabled };
  for (const [key, flag] of Object.entries(flags)) {
    if (flag !== undefined && typeof flag !== 'boolean') return `expected a boolean for ${key}`;
  }

  const ip = deviceIp?.trim();
  return {
    name: name.trim(),
    deviceId: deviceId.trim(),
    localKey,
    ...(ip === undefined || ip === '' ? {} : { deviceIp: ip }),
    useSwitchService: useSwitchService === true,
    findButtonEnabled: findButtonEnabled === true,
    batteryInformationEnabled: batteryInformationEnabled === true,
    errorSensorEnabled: errorSensorEnabled === true,
  };
}

// Homebridge's PlatformConfig permits arbitrary values for plugin-specific keys.
export function parseConfig(input: unknown, log: Logger): RobovacConfig {
  const devices: DeviceConfig[] = [];
  if (!isRecord(input) || !Array.isArray(input['devices'])) {
    log.error('Expected a devices array in the EufyRobovac configuration.');
    return { devices, debugLogEnabled: false };
  }

  const ids = new Set<string>();
  const entries: readonly unknown[] = input['devices'];
  for (const [index, entry] of entries.entries()) {
    const device = parseDevice(entry);
    if (typeof device === 'string' || ids.has(device.deviceId)) {
      const reason = typeof device === 'string' ? device : 'duplicate deviceId';
      log.error(`Skipping devices[${String(index)}] (${reason}).`);
      continue;
    }
    ids.add(device.deviceId);
    devices.push(device);
  }

  const debug = input['debugLogEnabled'];
  if (debug !== undefined && typeof debug !== 'boolean') {
    log.warn('Ignoring invalid debugLogEnabled option. Expected a boolean.');
  }
  return { devices, debugLogEnabled: debug === true };
}
