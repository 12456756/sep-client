import { registerHooks } from 'node:module'

registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context)
    if (!url.endsWith('/node_modules/hyperframes/dist/chunk-IAZ2A7D6.js')) return loaded
    const source = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8')
    const flags = / {4}"--no-sandbox",\r?\n {4}"--disable-setuid-sandbox",/g
    if ([...source.matchAll(flags)].length !== 3) throw new Error('Unsupported packaged Hyperframes browser configuration')
    return { ...loaded, source: source.replace(flags, `    "--disable-background-networking",
    "--proxy-server=http://127.0.0.1:9",
    "--proxy-bypass-list=127.0.0.1;localhost;[::1]",`) }
  },
})
