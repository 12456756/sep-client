import { lstatSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { applicationResourcesDirectory } from '../data/application-resources'
import { ConnectorAssetStore } from '../data/connector-asset-store'
import { connectorDependenciesSchema, connectorDependencySchema, type ConnectorDependencyPort } from '../domain/connector-dependencies'
import { ConnectorDependencies } from './connector-dependencies'

let manifest: ReturnType<typeof connectorDependenciesSchema.parse> | undefined

export function createCadgenAssets(userDataDir: string, request?: typeof fetch, platform = process.platform, arch = process.arch) {
  const resources = applicationResourcesDirectory()
  const development = !process.versions.electron || process.defaultApp
  const directory = development ? join(dirname(resources), 'node_modules', '.cache', 'csep-cadgen', 'connector-assets') : resources
  try {
    if (!manifest) {
      const path = join(directory, development ? 'cadgen-component.json' : 'connector-dependencies.json')
      const info = lstatSync(path)
      if (!info.isFile() || info.isSymbolicLink() || info.size > 8 * 1024 * 1024) throw new Error('Invalid CAD component manifest')
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      manifest = development ? { schemaVersion: 1, components: [connectorDependencySchema.parse(parsed)] } : connectorDependenciesSchema.parse(parsed)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const component = manifest.components.find(item => item.id === 'cad-toolbox' && item.platform === platform && item.arch === arch)
  if (!component) return undefined
  const store = new ConnectorAssetStore(userDataDir, component)
  const dependency: ConnectorDependencyPort = development ? {
    ensure: async signal => {
      signal.throwIfAborted()
      if (!await store.ready()) await store.install(await readFile(join(directory, component.archive)), signal)
    },
  } : new ConnectorDependencies(store, request)
  return { binary: store.path(component.binary), store, dependency }
}
