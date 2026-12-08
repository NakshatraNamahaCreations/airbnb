import winston from 'winston';
import DailyRotateFile from 'winston-daily-rotate-file';
import path from 'path';

const logDir = path.join(process.cwd(), 'logs');

// Errors become their message; anything unserialisable becomes a note, never a crash.
const safeJson = (obj) => {
  try {
    return JSON.stringify(obj, (k, v) => (v instanceof Error ? v.message : v));
  } catch {
    return '[unserialisable details]';
  }
};

const createLogger = (label) =>
  winston.createLogger({
    level: 'info',
    format: winston.format.combine(
      winston.format.label({ label }),
      winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
      // Extra fields (booking id, payment id, error) go after the message, so
      // "needs manual refund" says which booking.
      winston.format.printf(({ timestamp, level, message, label, ...meta }) => {
        const extra = Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== undefined));
        const tail = Object.keys(extra).length ? ` ${safeJson(extra)}` : '';
        return `[${timestamp}] [${label}] ${level.toUpperCase()}: ${message}${tail}`;
      }),
    ),
    transports: [
      new DailyRotateFile({
        // filename: `${label}-%DATE%.log`,
        dirname: logDir,
        datePattern: 'YYYY-MM-DD',
        zippedArchive: true,
        maxSize: '20m',
        maxFiles: '14d',
      }),
      new winston.transports.Console({
        format: winston.format.colorize({ all: true }),
      }),
    ],
  });

const apiLogger = createLogger('api');
const errorLogger = createLogger('error');


export { apiLogger, errorLogger };
