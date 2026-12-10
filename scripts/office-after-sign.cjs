module.exports = async context => {
  await (await import('./office-assets.mjs')).afterOfficeSign(context)
  await (await import('./stable-native-script-build.mjs')).verifyStandardScriptPack(context)
}
