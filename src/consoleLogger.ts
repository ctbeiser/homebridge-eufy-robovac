export interface Logger {
    info(message: string, ...parameters: unknown[]): void;
    warn(message: string, ...parameters: unknown[]): void;
    error(message: string, ...parameters: unknown[]): void;
    debug(message: string, ...parameters: unknown[]): void;
}

export class ConsoleLogger implements Logger {
    constructor(public readonly logLevel = 0, public readonly prefix = '') {}

    log(message: string, ...parameters: unknown[]): void {
        console.log(this.prefix === '' ? message : `${this.prefix} ${message}`, ...parameters);
    }

    debug(message: string, ...parameters: unknown[]): void {
        if (this.logLevel <= 1) this.log(message, ...parameters);
    }

    info(message: string, ...parameters: unknown[]): void {
        if (this.logLevel <= 2) this.log(message, ...parameters);
    }

    warn(message: string, ...parameters: unknown[]): void {
        if (this.logLevel <= 3) this.log(message, ...parameters);
    }

    error(message: string, ...parameters: unknown[]): void {
        if (this.logLevel <= 4) this.log(message, ...parameters);
    }
}
