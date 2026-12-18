/**
 * The following is modified based on source found in
 * https://github.com/react/create-react-app
 *
 * MIT Licensed
 * Copyright (c) 2015-present, Facebook, Inc.
 * https://github.com/react/create-react-app/blob/main/LICENSE
 *
 */

import { exec } from 'node:child_process'
import type { ExecOptions } from 'node:child_process'
import { join } from 'node:path'
import open from 'open'
import type { Options } from 'open'
import colors from 'picocolors'
import { x } from 'tinyexec'
import { VITE_PACKAGE_DIR } from '../constants'
import type { CommonServerOptions, ServerOpenApp } from '../http'
import type { Logger } from '../logger'

/**
 * Resolves the URL to open and the browser to open it with from the
 * `server.open` / `preview.open` option.
 */
export function resolveOpenBrowserTarget(
  open: CommonServerOptions['open'],
  url: string,
): { url: string; browser: ServerOpenApp | true } {
  const options = typeof open === 'object' ? open : undefined
  const path = typeof open === 'string' ? open : options?.path
  return {
    url: path ? new URL(path, url).href : url,
    browser: options?.app ?? true,
  }
}

/**
 * Reads the BROWSER environment variable and decides what to do with it.
 */
export function openBrowser(
  url: string,
  opt: string | true | ServerOpenApp,
  logger: Logger,
): void {
  if (typeof opt === 'object') {
    // An explicit app from the config takes precedence over BROWSER / BROWSER_ARGS
    startBrowserProcess(opt.name, opt.arguments ?? [], url, logger)
    return
  }
  // The browser executable to open.
  // See https://github.com/sindresorhus/open#app for documentation.
  const browser = typeof opt === 'string' ? opt : process.env.BROWSER || ''
  if (browser.toLowerCase().endsWith('.js')) {
    executeNodeScript(browser, url, logger)
  } else if (browser.toLowerCase() !== 'none') {
    const browserArgs = process.env.BROWSER_ARGS
      ? process.env.BROWSER_ARGS.split(' ')
      : []
    startBrowserProcess(browser, browserArgs, url, logger)
  }
}

function executeNodeScript(scriptPath: string, url: string, logger: Logger) {
  const extraArgs = process.argv.slice(2)
  x(process.execPath, [scriptPath, ...extraArgs, url], {
    nodeOptions: { stdio: 'inherit' },
  }).then(({ exitCode }) => {
    if (exitCode !== 0) {
      logger.error(
        colors.red(
          `\nThe script specified as BROWSER environment variable failed.\n\n${colors.cyan(
            scriptPath,
          )} exited with code ${exitCode}.`,
        ),
        { error: null },
      )
    }
  })
}

const supportedChromiumBrowsers = [
  'Google Chrome Canary',
  'Google Chrome Dev',
  'Google Chrome Beta',
  'Google Chrome',
  'Microsoft Edge',
  'Brave Browser',
  'Vivaldi',
  'Chromium',
]

async function startBrowserProcess(
  browser: string | readonly string[] | undefined,
  browserArgs: string[],
  url: string,
  logger: Logger,
) {
  // If we're on OS X, the user hasn't specifically
  // requested a different browser, we can try opening
  // a Chromium browser with JXA. This lets us reuse an
  // existing tab when possible instead of creating a new one.
  const preferredOSXBrowser =
    browser === 'google chrome'
      ? 'Google Chrome'
      : typeof browser === 'string'
        ? browser
        : undefined
  const shouldTryOpenChromeWithJXA =
    process.platform === 'darwin' &&
    (preferredOSXBrowser
      ? supportedChromiumBrowsers.includes(preferredOSXBrowser)
      : !browser)

  if (shouldTryOpenChromeWithJXA) {
    try {
      const ps = await execAsync('ps cax')
      const openedBrowser =
        preferredOSXBrowser && ps.includes(preferredOSXBrowser)
          ? preferredOSXBrowser
          : supportedChromiumBrowsers.find((b) => ps.includes(b))
      if (openedBrowser) {
        // Try our best to reuse existing tab with JXA
        await execAsync(`osascript openChrome.js "${url}" "${openedBrowser}"`, {
          cwd: join(VITE_PACKAGE_DIR, 'bin'),
        })
        return true
      }
    } catch {
      // Ignore errors
    }
  }

  // Another special case: on OS X, check if BROWSER has been set to "open".
  // In this case, instead of passing the string `open` to `open` function (which won't work),
  // just ignore it (thus ensuring the intended behavior, i.e. opening the system browser):
  // https://github.com/react/create-react-app/pull/1690#issuecomment-283518768
  if (process.platform === 'darwin' && browser === 'open') {
    browser = undefined
  }

  // Fallback to open
  // (It will always open new tab)
  try {
    const options: Options = browser
      ? { app: { name: browser, arguments: browserArgs } }
      : {}

    new Promise((_, reject) => {
      open(url, options)
        .then((subprocess) => {
          subprocess.on('error', reject)
        })
        .catch(reject)
    }).catch((err) => {
      logger.error(err.stack || err.message)
    })

    return true
  } catch {
    return false
  }
}

function execAsync(command: string, options?: ExecOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    exec(command, options, (error, stdout) => {
      if (error) {
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- ExecError does not extend Error but quite similar
        reject(error)
      } else {
        resolve(stdout.toString())
      }
    })
  })
}
