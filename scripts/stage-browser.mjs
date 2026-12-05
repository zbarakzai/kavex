// The bootstraps run this with the pinned Node binary, not a system runtime.
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const source = join(root, 'browser-helper')
const pins = join(root, 'distribution/browser-node.tsv')
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const helperFiles = () => ['package.json', 'package-lock.json', ...readdirSync(source)
  .filter(name => name.endsWith('.mjs') && !name.endsWith('.test.mjs'))]

function pin(target) {
  const line = readFileSync(pins, 'utf8').split(/\r?\n/).find(line => line.startsWith(`${target} `))
  if (!line) throw new Error(`unsupported browser runtime target ${target}`)
  return line.split(' ')[1].split('-')[1]
}

function checkedFile(path) {
  const stat = statSync(path, { throwIfNoEntry: false })
  if (!stat?.isFile() || !stat.size) throw new Error(`missing or empty ${path}`)
}

function nodeName(target) { return target === 'windows-x86_64' ? 'node.exe' : 'node' }

function verify(dir, target) {
  const version = pin(target)
  if (process.version !== version) throw new Error(`expected Node ${version}, got ${process.version}`)
  for (const name of ['main.mjs', ...helperFiles(), nodeName(target), 'NODE-LICENSE', 'BROWSER-NOTICES.txt']) checkedFile(join(dir, name))
  for (const name of helperFiles()) {
    if (!readFileSync(join(dir, name)).equals(readFileSync(join(source, name)))) {
      throw new Error(`packaged ${name} does not match this checkout`)
    }
  }
  const playwright = join(dir, 'node_modules/playwright-core')
  const locked = json(join(dir, 'package-lock.json')).packages['node_modules/playwright-core']
  if (locked.version !== json(join(dir, 'package.json')).dependencies['playwright-core'] ||
      locked.version !== json(join(playwright, 'package.json')).version) {
    throw new Error('Playwright package and lockfile versions do not match')
  }
  for (const name of ['LICENSE', 'NOTICE', 'ThirdPartyNotices.txt']) checkedFile(join(playwright, name))

  const builds = json(join(playwright, 'browsers.json')).browsers
  const shell = builds.find(browser => browser.name === 'chromium-headless-shell')
  const platform = {
    'windows-x86_64': 'win64', 'macos-aarch64': 'mac-arm64', 'macos-x86_64': 'mac-x64',
    'linux-x86_64': 'linux64', 'linux-aarch64': 'linux-arm64',
  }[target]
  const shellDir = join(dir, 'browsers', `chromium_headless_shell-${shell.revision}`, `chrome-headless-shell-${platform}`)
  checkedFile(join(shellDir, `chrome-headless-shell${platform === 'win64' ? '.exe' : ''}`))
  checkedFile(join(shellDir, 'LICENSE.headless_shell'))
  if (platform === 'win64') {
    const { revision } = builds.find(browser => browser.name === 'winldd')
    checkedFile(join(dir, 'browsers', `winldd-${revision}`, 'PrintDeps.exe'))
  }
  const cefDir = join(dir, 'cef')
  if (existsSync(cefDir)) {
    for (const name of ['libcef.so', 'icudtl.dat', 'v8_context_snapshot.bin', 'resources.pak', 'locales/en-US.pak', 'LICENSE.txt']) {
      checkedFile(join(cefDir, name))
    }
  }
  return { node: version, playwright: locked.version, chromium: shell.browserVersion }
}

function run(program, args, cwd, env = process.env) {
  const result = spawnSync(program, args, { cwd, env, stdio: 'inherit' })
  if (result.error || result.status !== 0) throw result.error ?? new Error(`${basename(program)} ${args[0]} exited ${result.status ?? result.signal}`)
}

function copyDirRecursive(src, dst) {
  mkdirSync(dst, { recursive: true })
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, entry.name)
    const d = join(dst, entry.name)
    if (entry.isDirectory()) copyDirRecursive(s, d)
    else copyFileSync(s, d)
  }
}

function stage(destination, target, nodeHome, targetNodeHome, cefStage) {
  if (process.version !== pin(target)) throw new Error(`the staging runtime must be Node ${pin(target)}`)
  const parent = dirname(destination)
  mkdirSync(parent, { recursive: true })
  const work = mkdtempSync(join(parent, '.browser-stage-'))
  const dir = join(work, 'browser-helper')
  const previous = join(work, 'previous')
  let cleanup = true
  try {
    mkdirSync(dir)
    for (const file of helperFiles()) copyFileSync(join(source, file), join(dir, file))
    const node = join(dir, nodeName(target))
    const cross = targetNodeHome !== nodeHome
    const targetNode = cross ? join(targetNodeHome, 'bin/node') : process.execPath
    copyFileSync(targetNode, node)
    if (process.platform !== 'win32') chmodSync(node, 0o755)
    copyFileSync(join(targetNodeHome, 'LICENSE'), join(dir, 'NODE-LICENSE'))

    const npm = join(nodeHome, target === 'windows-x86_64' ? 'node_modules' : 'lib/node_modules', 'npm/bin/npm-cli.js')
    run(process.execPath, [npm, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--no-bin-links'], dir, {
      ...process.env, npm_config_cache: join(work, 'npm-cache'),
    })
    const browsers = join(dir, 'browsers')
    const env = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsers }
    delete env.PLAYWRIGHT_HOST_PLATFORM_OVERRIDE
    if (cross) {
      env.PLAYWRIGHT_HOST_PLATFORM_OVERRIDE = `ubuntu22.04-${target === 'linux-aarch64' ? 'arm64' : 'x64'}`
      // The build host cannot validate a foreign browser's libraries.
      env.PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = '1'
    }
    run(process.execPath, [join(dir, 'node_modules/playwright-core/cli.js'), 'install', 'chromium', '--only-shell', '--no-progress'], dir, env)

    // Keep Windows' dependency checker, but not FFmpeg (Kavex doesn't record video).
    // Registry links point at the staging path and are not needed at runtime.
    for (const name of readdirSync(browsers)) {
      if (name === '.links' || name.startsWith('ffmpeg-')) rmSync(join(browsers, name), { recursive: true, force: true })
      else if (name.startsWith('chromium_headless_shell-') || name.startsWith('winldd-')) {
        // Host library checks must describe the machine running Kavex, not the builder.
        rmSync(join(browsers, name, 'DEPENDENCIES_VALIDATED'), { force: true })
      }
    }
    let hasCef = false
    if (cefStage && existsSync(cefStage)) {
      copyDirRecursive(cefStage, join(dir, 'cef'))
      hasCef = true
    }
    writeFileSync(join(dir, 'BROWSER-NOTICES.txt'), `Kavex Browser helper\n\n` +
      `Node.js: NODE-LICENSE\n` +
      `Playwright: node_modules/playwright-core/{LICENSE,NOTICE,ThirdPartyNotices.txt}\n` +
      `Chromium: browsers/chromium_headless_shell-*/chrome-headless-shell-*/LICENSE.headless_shell\n` +
      (hasCef ? `CEF (Chromium Embedded Framework): cef/LICENSE.txt\n` : '') +
      (target.startsWith('linux-') ? `\nLinux requires glibc, Chromium's system libraries, and a working sandbox.\n` +
        `On Debian/Ubuntu, use the bundled runtime to check or install the matching dependencies:\n` +
        `  ./node node_modules/playwright-core/cli.js install-deps --dry-run chromium\n` +
        `  ./node node_modules/playwright-core/cli.js install-deps chromium\n` : ''))
    const versions = verify(dir, target)
    run(process.execPath, ['--check', join(dir, 'main.mjs')], dir)

    if (existsSync(destination)) renameSync(destination, previous)
    try {
      renameSync(dir, destination)
    } catch (error) {
      if (existsSync(previous)) {
        try { renameSync(previous, destination) }
        catch (restoreError) {
          cleanup = false
          throw new Error(`${error}; could not restore the old helper at ${previous}: ${restoreError}`)
        }
      }
      throw error
    }
    console.log(`Staged Node ${versions.node}, Playwright ${versions.playwright}, Chromium ${versions.chromium} in ${destination}`)
  } finally {
    if (cleanup) {
      try { rmSync(work, { recursive: true, force: true }) }
      catch (error) { console.warn(`Could not remove browser staging files at ${work}: ${error.message}`) }
    }
  }
}

async function smoke(dir, target, profile) {
  verify(dir, target)
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(dir, 'browsers')
  const require = createRequire(join(dir, 'package.json'))
  const { chromium } = require('playwright-core')
  const context = await chromium.launchPersistentContext(profile, { headless: true, chromiumSandbox: true })
  try {
    const page = await context.newPage()
    await page.goto('data:text/html,<title>Kavex Browser smoke</title>')
    if (await page.title() !== 'Kavex Browser smoke') throw new Error('packaged Chromium did not render the smoke page')
    console.log('Packaged Chromium launched with its sandbox enabled')
  } finally {
    await context.close()
  }
}

try {
  const [command, directory, target, location, targetNodeHome = location, cefStage] = process.argv.slice(2)
  if (!directory || !target) throw new Error('usage: stage-browser.mjs stage|verify|smoke directory target [node-home|profile]')
  if (command === 'stage') stage(resolve(directory), target, resolve(location), resolve(targetNodeHome), cefStage ? resolve(cefStage) : undefined)
  else if (command === 'verify') console.log('Verified packaged browser:', verify(resolve(directory), target))
  else if (command === 'smoke') await smoke(resolve(directory), target, resolve(location))
  else throw new Error(`unknown command ${command}`)
} catch (error) {
  console.error(`provision-browser: ${error.message}`)
  process.exitCode = 1
}
