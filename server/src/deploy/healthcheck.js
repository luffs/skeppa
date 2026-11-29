// After a deploy starts a container: did the new version come up? With a
// port, up means an HTTP answer on it — any status, a 404 or a 500 is an
// app that runs (whether it works is the app's business). Not a TCP connect:
// rootless podman's port forwarder accepts connections before the app inside
// listens. Without a port, up means it is still running a few seconds in.
// Either way a container that stopped, or crashed and was restarted, has not
// come up.
const NO_PORT_SETTLE_MS = 3000

export async function waitUntilUp({
  engine, name, port = null, timeoutMs = 30_000,
  fetchFn = fetch, sleep = ms => new Promise(r => setTimeout(r, ms)), now = () => Date.now(),
}) {
  const start = now()
  for (;;) {
    const inspect = await engine.inspectContainer(name)
    const state = inspect?.State
    if (!state) return { up: false, reason: 'the container is gone' }
    if ((inspect.RestartCount ?? 0) > 0 || state.Restarting) return { up: false, reason: 'it crashed and was restarted' }
    if (!state.Running) return { up: false, reason: `it stopped (exit ${state.ExitCode ?? '?'})` }
    if (port) {
      try {
        await fetchFn(`http://127.0.0.1:${port}/`, { redirect: 'manual', signal: AbortSignal.timeout(2000) })
        return { up: true }
      } catch {
        // not yet
      }
    } else if (now() - start >= NO_PORT_SETTLE_MS) {
      return { up: true }
    }
    if (now() - start >= timeoutMs) {
      return { up: false, reason: `nothing answered on port ${port} within ${Math.round(timeoutMs / 1000)} s` }
    }
    await sleep(250)
  }
}
