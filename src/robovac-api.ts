import TuyAPI from 'tuyapi';
import { ConsoleLogger, type Logger } from './consoleLogger';
import type { ConnectionConfig } from './config';
import {
    formatStatusResponse, parseStatus, StatusDps, statusDpsFriendlyNames,
    type CleanSpeed, type DeviceErrorCode, type Direction, type StatusResponse,
    type StatusValues, type WorkMode, type WorkStatus,
} from './status';

export * from './status';
export type RobovacStatus = StatusResponse;

type WritableDps = StatusDps.RUNNING | StatusDps.DIRECTION | StatusDps.WORK_MODE |
    StatusDps.GO_HOME | StatusDps.CLEAN_SPEED | StatusDps.FIND_ROBOT;

export class RoboVac {
    private readonly api: TuyAPI;
    private readonly directConnect: boolean;
    private cache: { readonly status: StatusResponse; readonly updatedAt: number } | null = null;
    private ongoingStatusUpdate: Promise<StatusResponse> | null = null;
    private connecting: Promise<void> | undefined;

    constructor(config: ConnectionConfig, dataReceivedCallback: (status: StatusResponse) => void,
        private readonly cachingDuration: number, private readonly log: Logger = new ConsoleLogger()) {
        const ip = config.deviceIp?.trim();
        this.directConnect = ip !== undefined && ip !== '';
        this.api = new TuyAPI({
            id: config.deviceId,
            key: config.localKey,
            ...(ip === undefined || ip === '' ? {} : { ip }),
            version: '3.3',
            issueRefreshOnConnect: true,
        });

        this.api.on('connected', () => {
            log.info('Connected to device!');
        });

        this.api.on('disconnected', () => {
            this.cache = null;
            this.ongoingStatusUpdate = null;
            log.info('Disconnected from device.');
        });

        this.api.on('error', (error: unknown) => {
            log.error('Error!', error);
            this.disconnect();
        });

        const receive = (data: unknown, refresh: boolean): void => {
            const status = parseStatus(data);
            if (status === undefined) return;
            log.debug('Received data from device:', log instanceof ConsoleLogger ? formatStatusResponse(status) : status);

            if (this.cache !== null) {
                // Unrelated pushes must not extend the lifetime of the entire snapshot.
                const { status: previous, updatedAt } = this.cache;
                this.cache = {
                    updatedAt,
                    status: { ...previous, dps: { ...previous.dps, ...status.dps } },
                };
            } else if (!refresh) {
                this.cache = { status, updatedAt: Date.now() };
            }
            dataReceivedCallback(status);
        };
        this.api.on('dp-refresh', data => { receive(data, true); });
        this.api.on('data', data => { receive(data, false); });

        this.connect().catch((error: unknown) => {
            log.error('Error during initial connect:', error);
        });
    }

    // Discovery can take several seconds. Leave margin before HomeKit's
    // nine-second deadline and keep the connected path short.
    get requestTimeout(): number {
        return this.api.isConnected() ? 3000 : 7000;
    }

    async connect(): Promise<void> {
        if (this.connecting === undefined) {
            this.connecting = this.openConnection().finally(() => {
                this.connecting = undefined;
            });
        }
        return this.connecting;
    }

    private async openConnection(): Promise<void> {
        if (!this.directConnect) {
            // Find device on network if there is no ip specified in config
            await this.api.find();
        }

        // Connect to device
        await this.api.connect();
    }

    private async prepareRequest(): Promise<number> {
        const deadline = Date.now() + this.requestTimeout;
        if (!this.api.isConnected()) await this.connect();
        // In particular, don't start a cleaning cycle after HomeKit gave up.
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("Device connection timed out");
        return remaining;
    }

    disconnect(): void {
        this.ongoingStatusUpdate = null;
        this.cache = null;
        if (this.api.isConnected()) this.api.disconnect();
    }

    getStatusCached(): StatusResponse | null {
        if (this.cache === null) return null;
        const age = Date.now() - this.cache.updatedAt;
        return age >= 0 && age <= this.cachingDuration ? this.cache.status : null;
    }

    async getStatus(): Promise<StatusResponse> {
        return this.getStatusCached() ?? this.getStatusFromDeviceSynchronized();
    }

    async getStatusFromDeviceSynchronized(): Promise<StatusResponse> {
        if (this.ongoingStatusUpdate !== null) {
            this.log.debug("Duplicate status update request detected");
            return this.ongoingStatusUpdate;
        }

        const update = this.getStatusFromDevice();
        this.ongoingStatusUpdate = update;
        try {
            return await update;
        } catch (e) {
            // An interrupted request may settle after a new connection starts.
            if (this.ongoingStatusUpdate === update) {
                this.log.error("An error occurred (during GET status update)!", e);
                this.disconnect();
            }
            throw e;
        } finally {
            if (this.ongoingStatusUpdate === update) this.ongoingStatusUpdate = null;
        }
    }

    async getStatusFromDevice(): Promise<StatusResponse> {
        this.log.info("Fetching status update...");
        const remaining = await this.prepareRequest();
        const status = parseStatus(await this.queryStatus(remaining));
        if (status === undefined) throw new Error("Invalid status response from device");
        this.cache = { status, updatedAt: Date.now() };
        this.log.debug("Status update retrieved.");
        return status;
    }

    // TuyAPI can leave a GET pending if the reply is lost. Expire the shared
    // request so later HomeKit reads can start a new one.
    private async queryStatus(timeout: number) {
        let timer: NodeJS.Timeout | undefined;
        let onDisconnect: (() => void) | undefined;
        const interrupted = new Promise<never>((_, reject) => {
            onDisconnect = () => { reject(new Error("Device disconnected during status request")); };
            this.api.once('disconnected', onDisconnect);
            timer = setTimeout(() => { reject(new Error("Device status request timed out")); }, timeout);
        });
        try {
            return await Promise.race([this.api.get({ schema: true }), interrupted]);
        } finally {
            clearTimeout(timer);
            if (onDisconnect !== undefined) this.api.off('disconnected', onDisconnect);
        }
    }

    private async set<K extends WritableDps>(dps: K, newValue: StatusValues[K]): Promise<void> {
        const name = statusDpsFriendlyNames[dps];
        this.log.debug("Setting", name, "to", newValue, "...");
        try {
            await this.prepareRequest();
            await this.api.set({ dps: Number(dps), set: newValue });
            // An acknowledgement can omit the new activity. Invalidate the
            // pre-command snapshot before the next Off request.
            if (dps === StatusDps.RUNNING || dps === StatusDps.GO_HOME) {
                this.cache = null;
            }
            this.log.info("Setting", name, "to", newValue, "successful.");
        } catch (error) {
            this.log.error("Failed to set", name, error);
            this.disconnect();
            throw error;
        }
    }

    private async read<K extends StatusDps>(key: K): Promise<StatusValues[K]> {
        const { dps } = await this.getStatus();
        const value = dps[key];
        if (value === undefined || value === null) {
            throw new Error(`Missing or invalid ${statusDpsFriendlyNames[key]} (DPS ${key}) in device status`);
        }
        return value;
    }

    getRunning(): Promise<boolean> {
        return this.read(StatusDps.RUNNING);
    }

    getDirection(): Promise<Direction> {
        return this.read(StatusDps.DIRECTION);
    }

    getWorkMode(): Promise<WorkMode> {
        return this.read(StatusDps.WORK_MODE);
    }

    getWorkStatus(): Promise<WorkStatus> {
        return this.read(StatusDps.WORK_STATUS);
    }

    getGoHome(): Promise<boolean> {
        return this.read(StatusDps.GO_HOME);
    }

    getCleanSpeed(): Promise<CleanSpeed> {
        return this.read(StatusDps.CLEAN_SPEED);
    }

    async getFindRobot(): Promise<boolean> {
        const { dps } = await this.getStatus();
        const value = dps[StatusDps.FIND_ROBOT];
        // Some models support the locate command but omit its switch state.
        if (value === undefined && typeof dps[StatusDps.RUNNING] === 'boolean') return false;
        if (typeof value !== 'boolean') throw new Error('Missing or invalid Find Robot (DPS 103) in device status');
        return value;
    }

    getBatteryLevel(): Promise<number> {
        return this.read(StatusDps.BATTERY_LEVEL);
    }

    getErrorCode(): Promise<DeviceErrorCode> {
        return this.read(StatusDps.ERROR_CODE);
    }

    getRunningCached(): boolean | null {
        return this.getStatusCached()?.dps[StatusDps.RUNNING] ?? null;
    }

    getDirectionCached(): Direction | null {
        return this.getStatusCached()?.dps[StatusDps.DIRECTION] ?? null;
    }

    getWorkModeCached(): WorkMode | null {
        return this.getStatusCached()?.dps[StatusDps.WORK_MODE] ?? null;
    }

    getWorkStatusCached(): WorkStatus | null {
        return this.getStatusCached()?.dps[StatusDps.WORK_STATUS] ?? null;
    }

    getGoHomeCached(): boolean | null {
        return this.getStatusCached()?.dps[StatusDps.GO_HOME] ?? null;
    }

    getCleanSpeedCached(): CleanSpeed | null {
        return this.getStatusCached()?.dps[StatusDps.CLEAN_SPEED] ?? null;
    }

    getFindRobotCached(): boolean | null {
        return this.getStatusCached()?.dps[StatusDps.FIND_ROBOT] ?? null;
    }

    getBatteryLevelCached(): number | null {
        return this.getStatusCached()?.dps[StatusDps.BATTERY_LEVEL] ?? null;
    }

    getErrorCodeCached(): DeviceErrorCode | null {
        return this.getStatusCached()?.dps[StatusDps.ERROR_CODE] ?? null;
    }

    setPlayPause(newValue: boolean): Promise<void> {
        return this.set(StatusDps.RUNNING, newValue);
    }

    setDirection(newValue: Direction): Promise<void> {
        return this.set(StatusDps.DIRECTION, newValue);
    }

    setWorkMode(newValue: WorkMode): Promise<void> {
        return this.set(StatusDps.WORK_MODE, newValue);
    }

    setGoHome(newValue: boolean): Promise<void> {
        return this.set(StatusDps.GO_HOME, newValue);
    }

    setCleanSpeed(newValue: CleanSpeed): Promise<void> {
        return this.set(StatusDps.CLEAN_SPEED, newValue);
    }

    setFindRobot(newValue: boolean): Promise<void> {
        return this.set(StatusDps.FIND_ROBOT, newValue);
    }
}
