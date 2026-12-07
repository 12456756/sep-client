import { ConnectorAssetStore } from '../data/connector-asset-store'
import { ConnectorDependencies } from './connector-dependencies'

const origin = 'https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/'

export function createDouyinAssets(userDataDir: string, request?: typeof fetch, platform = process.platform, arch = process.arch) {
  if (platform !== 'win32' || arch !== 'x64') return undefined
  const binary = 'douyin-open-cli.exe'
  const store = new ConnectorAssetStore(userDataDir, {
    id: 'douyin', version: '1.0.12', platform, arch, binary,
    archive: 'douyin-open-cli-1.0.12-windows-amd64.zip', bytes: 10067051,
    sha256: '4b591df97558135e681aa449396fe9a629fae6fb9c3b1d02972c873ac85ce77b',
    files: [{ name: binary, bytes: 19665920, sha256: '9966f2c4e3ad347a84383c18e7009e090385babce2144546cdafd7846aa8f22c' }],
  }, true)
  return { binary: store.path(binary), dependency: new ConnectorDependencies(store, request, origin) }
}
