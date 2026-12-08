export function nativeScriptAdmission(options: {
  packaged: boolean
  platform: string
  arch: string
  candidate: boolean
  candidateOptIn?: string
  candidatePins: unknown
  standardPins: unknown
}): { imagePins: NonNullable<unknown>; scheduled: boolean } | undefined {
  if (!options.packaged || options.platform !== 'win32' || options.arch !== 'x64') return undefined
  if (options.standardPins != null) {
    if (options.candidate || options.candidatePins != null) return undefined
    return { imagePins: options.standardPins, scheduled: true }
  }
  if (options.candidatePins == null || options.candidateOptIn !== '1') return undefined
  return { imagePins: options.candidatePins, scheduled: options.candidate }
}
