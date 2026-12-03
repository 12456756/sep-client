module.exports = async context => {
  await (await import('./office-assets.mjs')).afterOfficeSign(context)
  await (await import('./openmotion-assets.mjs')).afterOpenMotionSign(context)
}
