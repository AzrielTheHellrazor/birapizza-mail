/** Output of a CLI command: friendly text for people, one JSON document for scripts and agents. */
export interface Out {
  json: boolean
  /** A line for people (stderr in JSON mode, so stdout stays one JSON document). */
  say(line?: string): void
  /** The command's result: printed as JSON in JSON mode. */
  result(value: unknown): void
}

export function createOut(json: boolean): Out {
  return {
    json,
    say(line = '') {
      ;(json ? process.stderr : process.stdout).write(`${line}\n`)
    },
    result(value) {
      if (json) process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
    },
  }
}

const tty = process.stdout.isTTY && !process.env.NO_COLOR
const paint = (code: number) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s)
export const bold = paint(1)
export const dim = paint(2)
export const green = paint(32)
export const yellow = paint(33)
export const red = paint(31)
export const cyan = paint(36)
