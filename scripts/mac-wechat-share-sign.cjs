// Builder skips Contents/PlugIns; osx-sign does not sign .appex bundles itself.
module.exports = async (options, { adhoc = false, sign } = {}) => {
  const { verifyMacWechatShareBundle, signMacWechatShareBundle, verifyMacWechatShareSignatures } = await import('./mac-wechat-share.mjs')
  const extension = await verifyMacWechatShareBundle(options.app, { optional: true })
  if (extension) {
    await signMacWechatShareBundle(extension, { identity: options.identity, keychain: options.keychain, adhoc })
  }
  const signApp = sign ?? (await import('@electron/osx-sign')).signAsync
  // The pinned osx-sign version normalizes a predicate but drops an array here.
  await signApp({ ...options, ignore: file =>
    Boolean(extension && (file === extension || file.startsWith(`${extension}/`))) || (options.ignore?.(file) ?? false),
  })
  if (extension) await verifyMacWechatShareSignatures(extension, options.app, { adhoc })
}
