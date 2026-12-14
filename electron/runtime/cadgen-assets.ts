import { ConnectorAssetStore } from '../data/connector-asset-store'
import { ConnectorDependencies } from './connector-dependencies'
import { cadgenUvAssets } from './cadgen-uv-assets'
import type { ConnectorDependency } from '../domain/connector-dependencies'

// Official PyPI uv 0.13.12 wheels, pinned together with each extracted binary and license.
export function createCadgenAssets(userDataDir: string, request?: typeof fetch, platform = process.platform, arch = process.arch) {
  const asset = cadgenUvAssets.find(item => item.component.platform === platform && item.component.arch === arch)
  if (!asset) return undefined
  const component = asset.component as Omit<ConnectorDependency, 'id'> & { id: 'cad-toolbox' }
  const store = new ConnectorAssetStore(userDataDir, component, true)
  return { binary: store.path(component.binary), store, dependency: new ConnectorDependencies(store, request, asset.origin) }
}
