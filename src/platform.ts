import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service, Characteristic } from 'homebridge';

import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import { EufyRobovacAccessory } from './accessory';
import { ConsoleLogger, type Logger } from './consoleLogger';
import { parseConfig, type RobovacConfig } from './config';

export class EufyRobovacPlatform implements DynamicPlatformPlugin {
  public readonly log: Logger;
  public readonly config: RobovacConfig;
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;
  private readonly accessories = new Map<string, PlatformAccessory>();

  constructor(log: Logging, config: PlatformConfig, public readonly api: API) {
    this.config = parseConfig(config, log);
    this.log = this.config.debugLogEnabled ? new ConsoleLogger(0, 'homebridge-eufy-robovac:') : log;
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    api.on('didFinishLaunching', () => {
      this.discoverDevices();
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.log.info('Loading accessory from cache:', accessory.displayName);
    this.accessories.set(accessory.UUID, accessory);
  }

  private discoverDevices(): void {
    for (const device of this.config.devices) {
      const uuid = this.api.hap.uuid.generate(device.deviceId);
      const existing = this.accessories.get(uuid);
      const accessory = existing ?? new this.api.platformAccessory(device.name, uuid);
      this.log.info(existing === undefined ? 'Adding new accessory:' : 'Restoring existing accessory:', accessory.displayName);

      // Read configuration directly on each launch. No connection details need
      // to be copied into the serialized accessory context.
      new EufyRobovacAccessory(this, accessory, device, this.log);
      if (existing === undefined) {
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }
    }
  }
}
