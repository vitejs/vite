import * as mrmime from 'mrmime'
import type { Connect } from '#dep-types/connect'
import type { ViteDevServer } from '..'
import { cleanUrl } from '../../../shared/utils'
import { sendBytes } from '../sendFile'

export function memoryFilesMiddleware(
  server: ViteDevServer,
): Connect.NextHandleFunction {
  const bundledDev = server.environments.client.bundledDev
  const memoryFiles = bundledDev?.memoryFiles
  if (!bundledDev || !memoryFiles) {
    throw new Error('memoryFilesMiddleware can only be used for fullBundleMode')
  }
  const headers = server.config.server.headers

  return function viteMemoryFilesMiddleware(req, res, next) {
    const cleanedUrl = cleanUrl(req.url!)
    if (cleanedUrl.endsWith('.html')) {
      return next()
    }

    let pathname
    try {
      pathname = decodeURIComponent(cleanedUrl)
    } catch {
      // ignore malformed URI
      return next()
    }
    const filePath = pathname.slice(1) // remove first /

    const file = memoryFiles.get(filePath)
    if (!file) return next()

    sendBytes(
      req,
      res,
      file.source,
      file.etag,
      file.contentType ?? mrmime.lookup(filePath),
      headers,
    )
  }
}
