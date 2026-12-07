import { createRequire } from 'node:module';
import { pino, type Logger, type TransportSingleOptions } from 'pino';

export type { Logger };

function prettyTransport(): TransportSingleOptions | undefined {
  if (process.env.NODE_ENV === 'production' || !process.stdout.isTTY) return undefined;
  try {
    createRequire(import.meta.url).resolve('pino-pretty');
    return {
      target: 'pino-pretty',
      options: { colorize: true, translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' },
    };
  } catch {
    return undefined; // pino-pretty is a dev dependency; fall back to JSON logs
  }
}

export function createLogger(level = 'info'): Logger {
  return pino({
    level,
    transport: prettyTransport(),
    redact: {
      paths: ['privateKey', 'apiKey', 'token', '*.privateKey', '*.apiKey', '*.token', 'headers.authorization'],
      censor: '[redacted]',
    },
  });
}
