import puppeteer from 'puppeteer'
import { access, mkdtemp, rm } from 'fs/promises'
import { exec } from 'child_process'
import { tmpdir } from 'os'
import path from 'path'
import { checkForConfigFile, waitForConfigFile, getValueFromConfigFile } from '@rent-scraper/utils/config'
import type { ListingsSource } from '@rent-scraper/api'

const nativeBrowserPaths: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: [
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ],
  linux: [
    '/usr/bin/brave-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
    '/snap/bin/chromium',
  ],
  win32: [
    'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ],
}

const findNativeBrowser = async (): Promise<string | null> => {
  const paths = nativeBrowserPaths[process.platform] ?? []
  for (const browserPath of paths) {
    try {
      await access(browserPath)
      return browserPath
    } catch {
      // not found, try next
    }
  }
  return null
}

const wsChromeEndpointurl = 'http://127.0.0.1:9222/json/version'

let _browser: Awaited<ReturnType<typeof puppeteer.connect>> | null = null
let _userDataDir: string | null = null

export const waitForBrowser = async (timeoutMs = 15000): Promise<void> => {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      await puppeteer.connect({ browserURL: wsChromeEndpointurl })
      return
    } catch {
      await new Promise(resolve => setTimeout(resolve, 500))
    }
  }
  throw new Error('timed out waiting for browser')
}

export const getBrowser = async () => {
  if (_browser?.connected) return _browser
  try {
    _browser = await puppeteer.connect({ browserURL: wsChromeEndpointurl })
    _browser.once('disconnected', () => {
      _browser = null
    })
    return _browser
  } catch {
    _browser = null
    return null
  }
}

export const closeBrowser = async () => {
  const browser = await getBrowser()
  const pages = await browser?.pages()
  if (pages) {
    if (process.platform === 'linux' && browser) {
      // on Linux, browsers exit when all windows close — open a fresh tab first to keep the process alive,
      // then close all old tabs
      await browser.newPage()
      await Promise.all(pages.map(page => page.close()))
    } else {
      await Promise.all(pages.map(page => page.close()))
    }
  }
}

export const launchBrowser = async (source = 'zillow' as ListingsSource) => {
  const browser = await getBrowser()
  if (browser) {
    return { status: 'already launched' }
  }
  if (!await checkForConfigFile(source)) {
    await waitForConfigFile(source)
  }
  const userDataDir = await mkdtemp(path.join(tmpdir(), 'chrome-remote-'))
  _userDataDir = userDataDir
  const browserPref = await getValueFromConfigFile(source, 'browser') as string | null
  const nativePath = browserPref
    ? (nativeBrowserPaths[process.platform] ?? []).find(p => p.toLowerCase().includes(browserPref.toLowerCase())) ?? await findNativeBrowser()
    : await findNativeBrowser()
  console.log(`launching browser: ${nativePath ?? 'bundled chromium'}`)
  if (nativePath) {
    const linuxArgs = process.platform === 'linux' ? ' --disable-dev-shm-usage --no-sandbox' : ''
    exec(`"${nativePath}" --remote-debugging-port=9222 --no-first-run --no-default-browser-check --user-data-dir="${userDataDir}"${linuxArgs}`, (error) => {
      if (error) console.error(`Error: ${error.message}`)
    })
  } else {
    const args = [
      '--remote-debugging-port=9222',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${userDataDir}`,
      ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    ]
    await puppeteer.launch({ headless: false, args, dumpio: false })
  }
  return { status: 'launched' }
}

export const getBrowserStatus = async () => {
  const browser = await getBrowser()
  if (browser) {
    const pages = await browser.pages()
    const page = pages?.[0]
    if (!page) return { status: 'navigated' }
    const pageTitle = await page.title()
    if (pageTitle.includes('denied')) {
      return { status: 'captcha' }
    }
    return { status: 'navigated' }
  } else {
    return { status: 'not connected' }
  }
}

export const openBrowser = async (url: string) => {
  const browser = await getBrowser()
  if (browser) {
    const pageUrl = url
    const pages = await browser.pages()
    const page = pages?.[0] ?? await browser.newPage()
    if (pages && pages.length > 1) {
      await Promise.all(pages.slice(1).map(p => p.close()))
    }
    const pageTitle = await page.title()
    // do not change page if captcha is showing
    if (pageTitle.includes('denied')) {
      return { status: 'captcha' }
    }
    if (process.platform === 'linux') {
      try {
        await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 60000 })
      } catch {
        // navigation error — page may still have content, fall through to title check
      }
    } else {
      await page.goto(pageUrl, { waitUntil: 'load' })
    }
    // check title after navigation — zillow may have shown a captcha as a result of the request
    const titleAfterNav = await page.title().catch(() => '')
    if (titleAfterNav.includes('denied')) {
      return { status: 'captcha' }
    }
    return { status: 'navigated' }
  } else {
    return { status: 'not connected' }
  }
}

export const shutdownBrowser = async () => {
  const browser = await getBrowser()
  if (browser) {
    try {
      // send Browser.close via CDP to actually terminate the browser process
      // (browser.close() on a connected browser only disconnects the session)
      const target = browser.target()
      const session = await target.createCDPSession()
      await session.send('Browser.close')
    } catch {
      await browser.disconnect()
    }
    // clean up the temp user data dir to prevent /tmp from filling up over time
    if (_userDataDir) {
      // eslint-disable-next-line @typescript-eslint/no-empty-function
      await rm(_userDataDir, { recursive: true, force: true }).catch(() => {})
      _userDataDir = null
    }
    return { status: 'closed' }
  } else {
    return { status: 'not connected' }
  }
}
