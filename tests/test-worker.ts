// Compiled only to dist/test-extension. This bundle never connects to a registered host.
import { bootstrap } from '../extension/bootstrap.js'
import { bridge } from '../extension/bridge.js'
import type { Args, Dispatch } from '../shared/types.js'

const session = bootstrap()
const outgoing: Args[] = []
const transport = bridge(session, msg => outgoing.push(msg))
const dispatch: Dispatch = (tool, args, signal) => session.dispatch(tool, args, signal || new AbortController().signal)

Object.assign(globalThis, {
  dreamTest: {
    dispatch,
    ui: (message: Args) => session.ui(message),
    hello: async () => { await session.ready; transport.hello() },
    receive: transport.receive,
    drain: () => outgoing.splice(0),
    disconnect: transport.disconnect
  }
})
