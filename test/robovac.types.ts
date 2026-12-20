import type { RoboVac, StatusResponse, StatusDps, WorkMode, CleanSpeed } from '../src/robovac-api';
import type { DeviceConfig } from '../src/config';

// Compiled only. Each expected error must continue to fail type checking.
declare const vacuum: RoboVac;
declare const report: StatusResponse;
declare const devices: readonly DeviceConfig[];
declare const mode: WorkMode;
declare const speed: CleanSpeed;
declare const battery: StatusDps.BATTERY_LEVEL;

void vacuum.setWorkMode(mode);
void vacuum.setCleanSpeed(speed);
// @ts-expect-error Modes and fan speeds are distinct commands.
void vacuum.setCleanSpeed(mode);
// @ts-expect-error A string is not a switch state.
void vacuum.setFindRobot('false');
// @ts-expect-error A partial response may omit the battery or mark it invalid.
report.dps[battery].toFixed();
// @ts-expect-error Callers cannot mutate a shared status snapshot.
report.dps[battery] = 42;
// @ts-expect-error A device lookup can be out of bounds.
devices[0].name.toUpperCase();
// @ts-expect-error Cached state can be unavailable.
vacuum.getRunningCached().valueOf();
