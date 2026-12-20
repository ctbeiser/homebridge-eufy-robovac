import type { Service, PlatformAccessory, CharacteristicValue } from 'homebridge';

import type { EufyRobovacPlatform } from './platform';
import type { DeviceConfig } from './config';
import type { Logger } from './consoleLogger';
import { RoboVac } from './robovac-api';
import { StatusDps, type StatusResponse, WorkStatus, getErrorCodeFriendlyName, isDeviceError } from './status';

export class EufyRobovacAccessory {
  private readonly vacuumService: Service;
  private readonly findRobotService?: Service;
  private readonly batteryService?: Service;
  private readonly errorSensorService?: Service;
  private readonly roboVac: RoboVac;
  private readonly name: string;
  private readonly cachingDuration = 60000;
  private readonly lowBatteryThreshold = 10;

  constructor(
    private readonly platform: EufyRobovacPlatform,
    accessory: PlatformAccessory,
    config: DeviceConfig,
    private readonly log: Logger,
  ) {
    this.name = accessory.displayName;
    const { Service, Characteristic } = platform;
    const information = accessory.getService(Service.AccessoryInformation)
      ?? accessory.addService(Service.AccessoryInformation);
    information.getCharacteristic(Characteristic.Identify).onSet(this.setIdentify.bind(this));
    information.setCharacteristic(Characteristic.Manufacturer, 'Eufy');
    information.setCharacteristic(Characteristic.Model, 'RoboVac');
    information.setCharacteristic(Characteristic.Name, this.name);
    information.setCharacteristic(Characteristic.SerialNumber, config.deviceId);
    information.setCharacteristic(Characteristic.FirmwareRevision, 'unknown');

    this.vacuumService = accessory.getService('Vacuum') ?? (config.useSwitchService
      ? accessory.addService(Service.Switch, 'Vacuum', 'VACUUM')
      : accessory.addService(Service.Fan, 'Vacuum'));
    this.vacuumService.getCharacteristic(Characteristic.On)
      .onGet(this.getRunning.bind(this))
      .onSet(this.setRunning.bind(this));

    if (config.findButtonEnabled) {
      this.findRobotService = accessory.getService('FindRobot') ?? accessory.addService(Service.Switch, 'FindRobot', 'FIND_ROBOT');
      this.findRobotService.getCharacteristic(Characteristic.On)
        .onGet(this.getFindRobot.bind(this))
        .onSet(this.setFindRobot.bind(this));
    }

    if (config.batteryInformationEnabled) {
      this.batteryService = accessory.getService('Battery') ?? accessory.addService(Service.Battery, 'Battery', 'BATTERY');
      this.batteryService.getCharacteristic(Characteristic.StatusLowBattery).onGet(this.getLowBattery.bind(this));
      this.batteryService.getCharacteristic(Characteristic.BatteryLevel).onGet(this.getBatteryLevel.bind(this));
      this.batteryService.getCharacteristic(Characteristic.ChargingState).onGet(this.getCharging.bind(this));
    }

    if (config.errorSensorEnabled) {
      this.errorSensorService = accessory.getService('ErrorSensor') ?? accessory.addService(Service.MotionSensor, 'ErrorSensor', 'ERROR_SENSOR');
      this.errorSensorService.getCharacteristic(Characteristic.MotionDetected).onGet(this.getErrorStatus.bind(this));
    }

    this.roboVac = new RoboVac(config, this.updateCharacteristics.bind(this), this.cachingDuration, log);
    log.info('Finished initializing accessory:', this.name);
  }

  // Preserve the operation's result type. Timeouts only reject, and all eight
  // handlers must release their timers when an operation settles early.
  private async request<T>(operation: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { reject(new Error('Request timed out')); }, this.roboVac.requestTimeout);
    });
    try {
      return await Promise.race([operation(), timeout]);
    } catch (error) {
      this.log.debug(`Request failed for ${this.name}`, error);
      const { HapStatusError, HAPStatus } = this.platform.api.hap;
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    } finally {
      clearTimeout(timer);
    }
  }

  getRunning(): Promise<boolean> {
    return this.request(() => this.roboVac.getRunning());
  }

  getFindRobot(): Promise<boolean> {
    return this.request(() => this.roboVac.getFindRobot());
  }

  async getLowBattery(): Promise<number> {
    return this.lowBatteryStatus(await this.getBatteryLevel());
  }

  getBatteryLevel(): Promise<number> {
    return this.request(() => this.roboVac.getBatteryLevel());
  }

  async getCharging(): Promise<number> {
    const status = await this.request(() => this.roboVac.getWorkStatus());
    return this.workStatusToChargingState(status);
  }

  async getErrorStatus(): Promise<boolean> {
    return isDeviceError(await this.request(() => this.roboVac.getErrorCode()));
  }

  private switchValue(value: CharacteristicValue): boolean {
    if (typeof value === 'boolean') return value;
    if (value === 0 || value === 1) return value === 1;
    const { HapStatusError, HAPStatus } = this.platform.api.hap;
    throw new HapStatusError(HAPStatus.INVALID_VALUE_IN_REQUEST);
  }

  async setRunning(value: CharacteristicValue): Promise<void> {
    const running = this.switchValue(value);
    if (!running && this.roboVac.getRunningCached() === false) return;
    await this.request(() => running ? this.roboVac.setPlayPause(true) : this.roboVac.setGoHome(true));
  }

  async setFindRobot(value: CharacteristicValue): Promise<void> {
    const find = this.switchValue(value);
    await this.request(() => this.roboVac.setFindRobot(find));
  }

  setIdentify(value: CharacteristicValue): void {
    this.log.info('Triggered SET Identify:', value);
  }

  updateCharacteristics({ dps }: StatusResponse): void {
    const { Characteristic } = this.platform;
    const running = dps[StatusDps.RUNNING];
    const find = dps[StatusDps.FIND_ROBOT];
    const battery = dps[StatusDps.BATTERY_LEVEL];
    const activity = dps[StatusDps.WORK_STATUS];
    const error = dps[StatusDps.ERROR_CODE];

    if (typeof running === 'boolean') {
      this.vacuumService.updateCharacteristic(Characteristic.On, running);
    }
    if (typeof find === 'boolean') {
      this.findRobotService?.updateCharacteristic(Characteristic.On, find);
    }
    if (typeof battery === 'number') {
      this.batteryService?.updateCharacteristic(Characteristic.StatusLowBattery, this.lowBatteryStatus(battery));
      this.batteryService?.updateCharacteristic(Characteristic.BatteryLevel, battery);
    }
    if (activity !== undefined && activity !== null) {
      this.batteryService?.updateCharacteristic(Characteristic.ChargingState, this.workStatusToChargingState(activity));
    }
    if (this.errorSensorService !== undefined && error !== undefined && error !== null) {
      const hasError = isDeviceError(error);
      this.errorSensorService.updateCharacteristic(Characteristic.MotionDetected, hasError);
      if (hasError) this.log.info(`${this.name} reported a device error: ${getErrorCodeFriendlyName(error)}`);
    }
  }

  private lowBatteryStatus(level: number): number {
    const { StatusLowBattery } = this.platform.Characteristic;
    return level <= this.lowBatteryThreshold ? StatusLowBattery.BATTERY_LEVEL_LOW : StatusLowBattery.BATTERY_LEVEL_NORMAL;
  }

  private workStatusToChargingState(status: WorkStatus): number {
    const { ChargingState } = this.platform.Characteristic;
    switch (status) {
      case WorkStatus.CHARGING:
      case WorkStatus.CHARGING_COMPLETED:
        return ChargingState.CHARGING;
      case WorkStatus.RUNNING:
      case WorkStatus.STAND_BY:
      case WorkStatus.PAUSED:
      case WorkStatus.SLEEPING:
      case WorkStatus.RECHARGE_NEEDED:
        return ChargingState.NOT_CHARGING;
    }
  }
}
