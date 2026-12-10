import { createHash } from 'node:crypto'
import type { ConnectorId } from '../../src/shared/connectors'

export function scheduledMcpServerName(connectorId: ConnectorId, serverName: string): string {
  const digest = createHash('sha256').update(`${connectorId}:${serverName}`).digest('hex').slice(0, 18)
  return `c${digest}`
}

export function scheduledMcpServers<T extends { name: string }>(connectorId: ConnectorId, servers: readonly T[]): Array<T & { name: string }> {
  const names = new Set<string>()
  return servers.map(server => {
    const name = scheduledMcpServerName(connectorId, server.name)
    if (names.has(name)) throw new Error('Ambiguous connector MCP server namespace.')
    names.add(name)
    return { ...server, name }
  })
}
