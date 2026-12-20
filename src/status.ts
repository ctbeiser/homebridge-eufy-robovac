import { isRecord } from './config';

export enum StatusDps {
    DEFAULT = '1',
    RUNNING = '2',
    DIRECTION = '3',
    WORK_MODE = '5',
    WORK_STATUS = '15',
    GO_HOME = '101',
    CLEAN_SPEED = '102',
    FIND_ROBOT = '103',
    BATTERY_LEVEL = '104',
    ERROR_CODE = '106'
}

export type DeviceErrorCode = string | number;

export enum Direction {
    FORWARD = 'forward',
    BACKWARD = 'backward',
    LEFT = 'left',
    RIGHT = 'right'
}

export enum WorkMode {
    AUTO = 'auto',
    SMALL_ROOM = 'SmallRoom',
    SPOT = 'Spot',
    EDGE = 'Edge',
    NO_SWEEP = 'Nosweep'
}

export enum WorkStatus {
    // Cleaning
    RUNNING = 'Running',
    // Not in the dock, paused
    STAND_BY = 'standby',
    PAUSED = 'Paused',
    // Not in the dock - goes into this state after being paused for a while
    SLEEPING = 'Sleeping',
    // In the dock, charging
    CHARGING = 'Charging',
    // In the dock, full charged
    CHARGING_COMPLETED = 'completed',
    // Going home because battery is depleted or home was pressed
    RECHARGE_NEEDED = 'Recharge'
}

export enum CleanSpeed {
    STANDARD = 'Standard',
    BOOST_IQ = 'Boost_IQ',
    MAX = 'Max',
    NO_SUCTION = 'No_suction'
}

export enum ErrorCode {
    NO_ERROR = 'no_error',
    STUCK_5_MIN = 'Stuck_5_min',
    CRASH_BAR_STUCK = 'Crash_bar_stuck',
    SENSOR_DIRTY = 'sensor_dirty',
    NOT_ENOUGH_POWER = 'N_enough_pow',
    WHEEL_STUCK = 'Wheel_stuck',
    S_BRUSH_STUCK = 'S_brush_stuck',
    FAN_STUCK = 'Fan_stuck',
    R_BRUSH_STUCK = 'R_brush_stuck'
}

export const errorCodeFriendlyNames = new Map<string, string>([
    [ErrorCode.NO_ERROR, "No Error"],
    [ErrorCode.STUCK_5_MIN, "Stuck (5 Minutes)"],
    [ErrorCode.CRASH_BAR_STUCK, "Crash Bar Stuck"],
    [ErrorCode.SENSOR_DIRTY, "Sensor Dirty"],
    [ErrorCode.NOT_ENOUGH_POWER, "Not Enough Power"],
    [ErrorCode.WHEEL_STUCK, "Wheel Stuck"],
    [ErrorCode.S_BRUSH_STUCK, "Brush Stuck"],
    [ErrorCode.FAN_STUCK, "Fan Stuck"],
    [ErrorCode.R_BRUSH_STUCK, "Brush Stuck"]
]
);

export function isDeviceError(errorCode: DeviceErrorCode): boolean {
    // G30 DPS 106 maps 0 to "No error":
    // https://github.com/damacus/robovac/blob/34871448da074edd6504fb0f54e209039970acda/custom_components/robovac/vacuums/T2250.py
    return errorCode !== ErrorCode.NO_ERROR && errorCode !== 0 && errorCode !== '0';
}

export function getErrorCodeFriendlyName(errorCode: DeviceErrorCode): string {
    return errorCodeFriendlyNames.get(String(errorCode)) ?? String(errorCode);
}

// GET replies and unsolicited updates can both omit fields. Null marks an
// explicitly invalid value, which must not be mistaken for an absent switch.
export interface StatusValues {
    [StatusDps.DEFAULT]: boolean;
    [StatusDps.RUNNING]: boolean;
    [StatusDps.DIRECTION]: Direction;
    [StatusDps.WORK_MODE]: WorkMode;
    [StatusDps.WORK_STATUS]: WorkStatus;
    [StatusDps.GO_HOME]: boolean;
    [StatusDps.CLEAN_SPEED]: CleanSpeed;
    [StatusDps.FIND_ROBOT]: boolean;
    [StatusDps.BATTERY_LEVEL]: number;
    [StatusDps.ERROR_CODE]: DeviceErrorCode;
}

type StatusFields = { [K in StatusDps]?: StatusValues[K] | null };

export interface StatusResponse {
    readonly devId?: string;
    readonly dps: Readonly<StatusFields>;
}

export const statusDpsFriendlyNames: Readonly<Record<StatusDps, string>> = {
    [StatusDps.DEFAULT]: 'Default Property (ignore)',
    [StatusDps.RUNNING]: 'Running',
    [StatusDps.DIRECTION]: 'Direction',
    [StatusDps.WORK_MODE]: 'Work Mode',
    [StatusDps.WORK_STATUS]: 'Work Status',
    [StatusDps.GO_HOME]: 'Go Home',
    [StatusDps.CLEAN_SPEED]: 'Clean Speed',
    [StatusDps.FIND_ROBOT]: 'Find Robot',
    [StatusDps.BATTERY_LEVEL]: 'Battery Level',
    [StatusDps.ERROR_CODE]: 'Error Code',
};

function booleanValue(value: unknown): boolean | null {
    return typeof value === 'boolean' ? value : null;
}

function enumParser<T extends string>(values: T[]): (value: unknown) => T | null {
    // Different firmware versions use e.g. "Completed" and "completed".
    const byName = new Map(values.map(value => [value.toLowerCase(), value]));
    return value => typeof value === 'string' ? byName.get(value.toLowerCase()) ?? null : null;
}

const parsers: { [K in StatusDps]: (raw: unknown) => StatusValues[K] | null } = {
    [StatusDps.DEFAULT]: booleanValue,
    [StatusDps.RUNNING]: booleanValue,
    [StatusDps.DIRECTION]: enumParser(Object.values(Direction)),
    [StatusDps.WORK_MODE]: enumParser(Object.values(WorkMode)),
    [StatusDps.WORK_STATUS]: enumParser(Object.values(WorkStatus)),
    [StatusDps.GO_HOME]: booleanValue,
    [StatusDps.CLEAN_SPEED]: enumParser(Object.values(CleanSpeed)),
    [StatusDps.FIND_ROBOT]: booleanValue,
    [StatusDps.BATTERY_LEVEL]: value =>
        typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100 ? value : null,
    [StatusDps.ERROR_CODE]: value => {
        if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
        return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
    },
};

function parseField<K extends StatusDps>(dps: StatusFields, key: K, raw: unknown): void {
    dps[key] = parsers[key](raw);
}

export function parseStatus(data: unknown): StatusResponse | undefined {
    if (!isRecord(data) || !isRecord(data['dps'])) return undefined;
    const raw = data['dps'];
    const dps: StatusFields = {};
    for (const key of Object.values(StatusDps)) {
        if (Object.prototype.hasOwnProperty.call(raw, key)) parseField(dps, key, raw[key]);
    }
    if (Object.keys(dps).length === 0) return undefined;

    // DPS 2 can stay true while asleep. Only compare values from this report.
    const activity = dps[StatusDps.WORK_STATUS];
    if (activity !== undefined && activity !== null) {
        dps[StatusDps.RUNNING] = activity === WorkStatus.RUNNING;
    }
    const devId = data['devId'];
    return typeof devId === 'string' ? { devId, dps } : { dps };
}

export function formatStatusResponse({ dps }: StatusResponse): string {
    const lines = ['-- Status Start --'];
    for (const key of Object.values(StatusDps)) {
        if (key in dps) lines.push(`- ${statusDpsFriendlyNames[key]}: ${String(dps[key])}`);
    }
    return [...lines, '-- Status End --'].join('\n');
}
