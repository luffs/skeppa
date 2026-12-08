import { describe, expect, test } from 'bun:test'
import { appLogResponse } from '../src/containers/runtime.js'

// The engine's tail is over both streams together: an engine that is given
// `tail` answers with that many of the newest lines, whichever stream.
const engineWith = entries => ({
  async tailLogs(name, tail) {
    const newest = entries.slice(-tail)
    const of = stream => newest.filter(e => e[0] === stream).map(e => e[1]).join('\n')
    return { out: of('out'), err: of('err') }
  },
})

describe('appLogResponse', () => {
  test('a busy stderr does not empty the output', async () => {
    const entries = [['out', 'started'], ['out', 'listening']]
    for (let i = 0; i < 300; i++) entries.push(['err', `ENOENT ${i}`])
    const res = await appLogResponse(engineWith(entries), 'app', 100)
    expect(res.out.text).toBe('started\nlistening')
    expect(res.err.text.split('\n')).toHaveLength(100)
    expect(res.err.text.endsWith('ENOENT 299')).toBe(true)
    expect(res.err.truncated).toBe(true)
    expect(res.out.truncated).toBe(false)
  })

  test('a container that is not there reports missing streams', async () => {
    const engine = { async tailLogs() { throw Object.assign(new Error('no such container'), { status: 404 }) } }
    const res = await appLogResponse(engine, 'app', 100)
    expect(res.out.missing).toBe(true)
    expect(res.err.missing).toBe(true)
  })
})
