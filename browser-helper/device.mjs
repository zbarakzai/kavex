const safari = 'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0'
const ios = model => `Mozilla/5.0 (${model}; CPU ${model === 'iPhone' ? 'iPhone OS' : 'OS'} 26_0 like Mac OS X) ${safari} Mobile/15E148 Safari/604.1`
const mac = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${safari} Safari/605.1.15`
const iphone = ios('iPhone')
const android = (platform, major) =>
  `Mozilla/5.0 (Linux; ${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`

// The shipped Browser sends only a preset ID, never UA text or CDP arguments.
const profiles = new Map([
  ['none', ''],
  ['android-mobile', major => android('Android 10; K', major)],
  ['pixel-10', major => android('Android 16; Pixel 10', major)],
  ['galaxy-s25-ultra', major => android('Android 16; SM-S938B', major)],
  ['iphone-16e', iphone],
  ['iphone-17', iphone],
  ['iphone-17-pro-max', iphone],
  ['iphone-duo', iphone],
  ['ipad-mini', ios('iPad')],
  ['ipad-air-11', mac],
  ['ipad-pro-13', mac],
])

export function userAgentProfile(id) {
  if (!profiles.has(id)) throw new Error('Unknown responsive user agent profile.')
  return id
}

export async function deviceUserAgent(id, cdp) {
  const profile = profiles.get(id)
  if (typeof profile !== 'function') return profile
  const { product } = await cdp.send('Browser.getVersion')
  const major = /\/(\d+)/.exec(product)?.[1]
  if (!major) throw new Error('Chromium did not report its major version.')
  return profile(major)
}
