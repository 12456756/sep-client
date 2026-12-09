import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { CadInlinePreview, ResultFilePreview } from '../../shared/result-files'
import '../../styles/cadgen-inline-preview.css'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function CadgenFrame({ url, app, origin, name, fallback }: { url: string; app: CadInlinePreview; origin: string; name: string; fallback: ReactNode }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [failed, setFailed] = useState(false)
  const [source, setSource] = useState<string>()

  useEffect(() => {
    let active = true
    let initialized = false
    const onMessage = (event: MessageEvent<unknown>) => {
      const target = frame.current?.contentWindow
      if (!target || event.source !== target || event.origin !== origin || !isRecord(event.data)) return
      const { jsonrpc, method, params, id } = event.data
      if (jsonrpc !== '2.0' || typeof method !== 'string') return
      const send = (message: Record<string, unknown>) => { if (active) target.postMessage({ jsonrpc: '2.0', ...message }, origin) }
      if (method === 'ui/notifications/initialized' && !initialized) {
        initialized = true
        window.clearTimeout(deadline)
        send({ method: 'ui/notifications/tool-result', params: app.toolResult })
        return
      }
      if (typeof id !== 'number' && typeof id !== 'string') return
      const result = (value: unknown) => send({ id, result: value })
      const error = (code: number, message: string) => send({ id, error: { code, message } })
      if (method === 'ui/initialize') {
        const container = frame.current
        const dark = Boolean(container?.closest('.dark, [data-theme="dark"]'))
        result({ protocolVersion: '2026-01-26', hostInfo: { name: 'CSEP', version: '1' }, hostCapabilities: { serverTools: {} },
          hostContext: { displayMode: 'inline', availableDisplayModes: ['inline'], theme: dark ? 'dark' : 'light',
            containerDimensions: { height: container?.clientHeight ?? 420 } } })
        return
      }
      if (method === 'ping') { result({}); return }
      if (method === 'ui/request-display-mode') { result({ mode: 'inline' }); return }
      if (initialized && method === 'tools/call' && isRecord(params) && (params.name === 'cad_sync' || params.name === 'cad_http') && isRecord(params.arguments)) {
        void window.electronAPI.requestCadPreviewTool({ url, name: params.name, arguments: params.arguments }).then(response => {
          if (response.success && response.data) result(response.data)
          else error(-32000, 'CAD preview request failed')
        }).catch(() => error(-32000, 'CAD preview request failed'))
        return
      }
      error(-32601, 'Method unavailable')
    }
    const deadline = window.setTimeout(() => setFailed(true), 12_000)
    window.addEventListener('message', onMessage)
    setSource(app.url)
    return () => {
      active = false
      window.clearTimeout(deadline)
      window.removeEventListener('message', onMessage)
    }
  }, [url, app, origin])

  return failed ? fallback : <iframe ref={frame} className="cadgen-inline-preview" src={source} sandbox="allow-scripts allow-same-origin"
    referrerPolicy="no-referrer" title={`${name} 的三维预览`} onError={() => setFailed(true)} />
}

export default function CadgenInlinePreview({ preview, name, fallback }: { preview: ResultFilePreview; name: string; fallback: ReactNode }) {
  const token = /^sep-result:\/\/preview\/([a-f0-9]{64})$/.exec(preview.url)?.[1]
  const origin = `sep-result://${token}.cad-app`
  if (!token || preview.cadApp?.url !== `${origin}/index.html`) return fallback
  return <CadgenFrame key={preview.url} url={preview.url} app={preview.cadApp} origin={origin} name={name} fallback={fallback} />
}
