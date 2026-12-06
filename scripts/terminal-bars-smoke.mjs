// Exercise the real terminal renderer with Codex's light-theme message and input tints.
// Each colored space identifies one row in the native screenshot independently of font and scale.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

const messageTag = [183, 67, 131]
const inputTag = [48, 155, 114]
const plainTag = [53, 121, 181]
const palettes = {
  light: { card: [244, 243, 240], terminal: [255, 255, 255] },
  dark: { card: [34, 34, 34], terminal: [24, 24, 24] },
}

export function codexFixture() {
  return [process.execPath, fileURLToPath(import.meta.url), '--emit']
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--emit') {
  const row = (bg, text, tag) =>
    '\x1b[' + bg + 'm› ' + text + ' \x1b[48;2;' + tag.join(';') + 'm \x1b[' + bg + 'm\x1b[K\x1b[0m'
  const screen = '\x1b[2J\x1b[H\x1b]7501;state=working:app=codex\x1b\\\r\n' +
    '❯ Plain submitted message \x1b[48;2;' + plainTag.join(';') + 'm \x1b[0m\r\n\r\n' +
    // Codex 0.174 blends 2% black into the light palette's #f1f0ec for submitted messages.
    row('48;2;236;235;231', 'Submitted message', messageTag) + '\r\n\r\nReply\r\n\r\n' +
    row('48;5;255', 'Current input', inputTag)
  process.stdout.write(screen)
  setInterval(() => {}, 60000)
}

export function assertRoundedPromptBars(png, appearance = 'light') {
  const { card, terminal } = palettes[appearance]
  const matches = (x, y, color) => {
    if (x < 0 || x >= png.width || y < 0 || y >= png.height) return false
    const i = (y * png.width + x) * 4
    return color.every((value, channel) => Math.abs(png.data[i + channel] - value) <= 1)
  }
  for (const [label, tag] of [['unpainted message', plainTag], ['message', messageTag], ['input', inputTag]]) {
    const i = png.data.findIndex((value, i) =>
      i % 4 === 0 && value === tag[0] && png.data[i + 1] === tag[1] && png.data[i + 2] === tag[2])
    assert(i >= 0, label + ' marker missing')
    const x = (i / 4) % png.width + 40
    const y = Math.floor(i / 4 / png.width) + 4
    assert(matches(x, y, card), label + ' needs the themed background')
    let top = y, bottom = y, right = x
    while (matches(x, top - 1, card)) top--
    while (matches(x, bottom + 1, card)) bottom++
    while (matches(right + 1, y, card)) right++
    assert(right - x > 16 && bottom - top > 8, label + ' bar is too small')
    assert(matches(right, top, terminal) && matches(right, bottom, terminal),
      label + ' has square corners')
  }
}
