type Level = 'debug' | 'info' | 'warn' | 'error'
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export type Logger = Record<Level, (msg: string, fields?: Record<string, unknown>) => void>

/** Minimal structured JSON logger (one line per event on stdout/stderr). */
export function createLogger(level: Level = 'info'): Logger {
  const make =
    (l: Level) =>
    (msg: string, fields: Record<string, unknown> = {}) => {
      if (ORDER[l] < ORDER[level]) return
      const line = JSON.stringify({ time: new Date().toISOString(), level: l, msg, ...fields })
      if (ORDER[l] >= ORDER.warn) console.error(line)
      else console.log(line)
    }
  return { debug: make('debug'), info: make('info'), warn: make('warn'), error: make('error') }
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} }
