import { CORE, type MethodDef } from '../types.js'

export const coreEcho: MethodDef = {
  capability: CORE,
  handler: async (args) => args,
}
