import type { JmapContext } from './types.js'

export type StateType = 'Mailbox' | 'Email' | 'Thread'

/**
 * Current state string of a data type. Placeholder until change tracking lands: it is constant,
 * so clients always refetch with /get and /query.
 */
export async function currentState(_ctx: JmapContext, _type: StateType): Promise<string> {
  return '0'
}
