import { getCallSites } from 'node:util';
import { sanitizeText } from './sanitize.js';

const ORDER = { debug: 10, info: 20, success: 20, warn: 30, error: 40 };
export type LogLevel = keyof typeof ORDER;
export type LogFields = Record<string, string | number | boolean | null | undefined>;
type Writer = (message: string, fields?: LogFields) => void;
export type Logger = Record<LogLevel, Writer> & { child(fields: LogFields): Logger };
type Options = {
  level?: LogLevel;
  format?: 'pretty' | 'json';
  color?: boolean;
  sink?: (line: string) => void;
  base?: LogFields;
};

const colors = { debug: '37', info: '37', success: '92', warn: '38;5;208', error: '91' };

function caller() {
  const frames = getCallSites(8);
  const site = frames.find(frame => frame.scriptName !== frames[0].scriptName);
  const file = site?.scriptName.replaceAll('\\', '/').split(/\/(?:backend|dist\/server|test)\//).pop() ?? 'unknown';
  return { file, line: site?.lineNumber ?? 0, function: site?.functionName || '<anonymous>' };
}

export function logOptions(env: NodeJS.ProcessEnv): Options {
  const format = env.PULSE_LOG_FORMAT === 'pretty' || (!env.PULSE_LOG_FORMAT && process.stdout.isTTY) ? 'pretty' : 'json';
  return { format, color: format === 'pretty' && !env.NO_COLOR };
}

/** Keep redaction identical for the human-readable console and structured log collectors. */
export function createLogger(opts: Options = {}): Logger {
  const min = ORDER[opts.level ?? 'info'] ?? ORDER.info;
  const sink = opts.sink ?? ((line: string) => process.stdout.write(line + '\n'));
  const writer = (level: LogLevel): Writer => (message, fields) => {
    if (ORDER[level] < min) return;
    const ts = new Date().toISOString();
    const source = caller();
    const msg = sanitizeText(message, 1000);
    const data: LogFields = {};
    for (const [key, value] of Object.entries({ ...opts.base, ...fields })) {
      if (value === undefined || !/^[\w.-]+$/.test(key)) continue;
      data[key] = /password|secret|authorization|cookie|token|api[_-]?key/i.test(key)
        ? '[redacted]' : typeof value === 'string' ? sanitizeText(value) : value;
    }
    if (opts.format !== 'pretty') {
      sink(JSON.stringify({ ...data, ts, level, svc: 'orion-pulse', ...source, msg }));
      return;
    }
    const context = Object.entries(data).map(([key, value]) => key + '=' + JSON.stringify(value)).join(' ');
    const origin = source.file + ':' + source.line + ' › ' + source.function;
    const text = [ts, level.toUpperCase().padEnd(7), origin, msg, context].filter(Boolean).join('  │  ');
    sink(opts.color ? '\x1b[' + colors[level] + 'm' + text + '\x1b[0m' : text);
  };
  return {
    debug: writer('debug'), info: writer('info'), success: writer('success'),
    warn: writer('warn'), error: writer('error'),
    child: fields => createLogger({ ...opts, base: { ...opts.base, ...fields } }),
  };
}
