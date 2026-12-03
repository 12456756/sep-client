import { extname } from 'node:path'

const textExtensions = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.xml', '.html', '.css', '.svg', '.yaml', '.yml', '.js', '.ts', '.py'])
export const managedTextMaxBytes = 128 * 1024
export const isManagedTextPath = (path: string) => textExtensions.has(extname(path).toLowerCase())
