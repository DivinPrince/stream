#!/usr/bin/env node
/**
 * LAN video server: multiple shareable library folders, Range streaming for HTML5 video.
 */

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import os from 'node:os'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(__dirname, '..')
const DIST_DIR = path.join(PROJECT_ROOT, 'dist')
const DEFAULT_CONFIG_PATH = path.join(PROJECT_ROOT, 'libraries.json')

const PORT = Number(process.env.PORT ?? 8787)
const CONFIG_PATH = path.resolve(
  process.env.STREAM_LIBRARIES_FILE ?? DEFAULT_CONFIG_PATH,
)

const LEGACY_SINGLE_DIR = path.resolve(
  process.env.VIDEO_DIR ?? path.join(PROJECT_ROOT, 'videos'),
)

const VIDEO_EXT = new Set([
  '.mp4',
  '.webm',
  '.mkv',
  '.mov',
  '.m4v',
  '.avi',
])

const SUBTITLE_EXT = new Set(['.vtt', '.srt'])

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.avi': 'video/x-msvideo',
  '.vtt': 'text/vtt; charset=utf-8',
}

function localIPv4Addresses() {
  const nets = os.networkInterfaces()
  const ips = []
  for (const list of Object.values(nets)) {
    if (!list) continue
    for (const n of list) {
      if (n.family === 'IPv4' && !n.internal) ips.push(n.address)
    }
  }
  return ips
}

/** @returns {Set<string>} */
function allLocalListenAddresses() {
  const ips = new Set([
    '127.0.0.1',
    'localhost',
    '::1',
    '::ffff:127.0.0.1',
  ])
  for (const list of Object.values(os.networkInterfaces())) {
    if (!list) continue
    for (const n of list) {
      ips.add(n.address)
    }
  }
  return ips
}

/** @param {string | undefined} remote */
function isLikelyTrustedForNativePicker(remote) {
  if (!remote) return false
  const locals = allLocalListenAddresses()
  const norm = remote.replace(/^::ffff:/, '')
  if (locals.has(remote) || locals.has(norm)) return true
  try {
    if (locals.has(remote.split('%')[0])) return true
  } catch {
    //
  }
  return false
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {string | undefined}
 */
function viewerSocketAddress(req) {
  const addr = req.socket.remoteAddress
  return addr === undefined ? undefined : String(addr)
}

/** @param {string} raw */
function expandUserPath(raw) {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s) return ''
  if (s.startsWith(`~${path.sep}`))
    return path.resolve(path.join(os.homedir(), s.slice(2)))
  if (s === '~') return os.homedir()
  return path.resolve(s)
}

/** @param {string} contents */
function atomicWrite(filepath, contents) {
  fs.mkdirSync(path.dirname(filepath), { recursive: true })
  const tmp = `${filepath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, contents, 'utf8')
  fs.renameSync(tmp, filepath)
}

/** @returns {string[] | null} */
function readLibrariesRawStrings() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8')
    const j = JSON.parse(raw)
    if (Array.isArray(j?.libraries)) {
      return j.libraries.filter((p) => typeof p === 'string')
    }
  } catch (_) {
    // missing or malformed
  }
  return null
}

function persistRawStrings(paths) {
  atomicWrite(CONFIG_PATH, `${JSON.stringify({ libraries: paths }, null, 2)}\n`)
}

function seedLibraries() {
  try {
    fs.mkdirSync(LEGACY_SINGLE_DIR, { recursive: true })
  } catch (_) {}
  persistRawStrings([LEGACY_SINGLE_DIR])
}

/** @returns {string[]} */
function getLibraryStrings() {
  let raw = readLibrariesRawStrings()
  if (raw === null) {
    seedLibraries()
    raw = readLibrariesRawStrings()
  }
  return raw ?? []
}

/** @returns {boolean} */
function isInsideRoot(rootResolved, candidate) {
  const rootWithSep = rootResolved.endsWith(path.sep)
    ? rootResolved
    : rootResolved + path.sep
  if (candidate === rootResolved) return true
  return candidate.startsWith(rootWithSep)
}

/** @returns {string | null} */
function resolveLibraryRootForIndex(libIdx) {
  const entries = getLibraryStrings()
  const idx = Number(libIdx)
  if (!Number.isInteger(idx) || idx < 0 || idx >= entries.length) return null
  const abs = expandUserPath(entries[idx])
  if (!abs) return null
  try {
    return fs.realpathSync(abs)
  } catch {
    return null
  }
}

/** @returns {string | null} */
function resolveMediaAbs(libIdx, relDecodedPosix) {
  const rootReal = resolveLibraryRootForIndex(libIdx)
  if (!rootReal) return null
  let st
  try {
    st = fs.statSync(rootReal)
  } catch {
    return null
  }
  if (!st.isDirectory()) return null

  const relNorm = path
    .normalize(relDecodedPosix.split('/').join(path.sep))
    .replace(/^([.]+[/\\])+/, '')
  const abs = path.join(rootReal, relNorm)
  if (!isInsideRoot(rootReal, abs)) return null
  return abs
}

/**
 * @param {string} rootAbs
 * @param {string} relativePrefix
 * @param {number} libIndex
 */
function collectVideosFromRoot(rootAbs, relativePrefix = '', libIndex = 0) {
  const dir = relativePrefix ? path.join(rootAbs, relativePrefix) : rootAbs

  /** @type {{ name: string, rel: string, lib: number, subtitles?: { rel: string, label: string, srclang: string }[] }[]} */
  const out = []
  let dirents = []
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }

  for (const ent of dirents) {
    if (ent.name.startsWith('.')) continue
    const relNative = relativePrefix
      ? path.join(relativePrefix, ent.name)
      : ent.name
    const relPosix = relNative.split(path.sep).join('/')

    if (ent.isDirectory()) {
      out.push(...collectVideosFromRoot(rootAbs, relNative, libIndex))
      continue
    }
    const ext = path.extname(ent.name).toLowerCase()
    if (VIDEO_EXT.has(ext)) {
      /** @type {{ rel: string, label: string, srclang: string }[]} */
      const subtitles = []
      const stem = path.parse(ent.name).name
      /** @type {{ suffix: string, label: string, srclang: string }[]} */
      const sidecars = [
        { suffix: `${stem}.en.vtt`, label: 'English', srclang: 'en' },
        { suffix: `${stem}.en.srt`, label: 'English', srclang: 'en' },
        { suffix: `${stem}.vtt`, label: 'Subtitles', srclang: 'und' },
        { suffix: `${stem}.srt`, label: 'Subtitles', srclang: 'und' },
      ]
      /** @type {Set<string>} */
      const gotLang = new Set()
      for (const { suffix, label, srclang } of sidecars) {
        if (gotLang.has(srclang)) continue
        const subRelNative = relativePrefix
          ? path.join(relativePrefix, suffix)
          : suffix
        const subAbs = path.join(rootAbs, subRelNative)
        try {
          if (fs.statSync(subAbs).isFile()) {
            const relOne = subRelNative.split(path.sep).join('/')
            subtitles.push({ rel: relOne, label, srclang })
            gotLang.add(srclang)
          }
        } catch {
          //
        }
      }
      const item = { name: ent.name, rel: relPosix, lib: libIndex }
      if (subtitles.length > 0) item.subtitles = subtitles
      out.push(item)
    }
  }
  return out
}

function listAllVideos() {
  const stored = getLibraryStrings()
  if (stored.length === 0) {
    return { libraries: stored, librariesMeta: [], items: [], error: 'no_libraries' }
  }

  /** @type {{ path: string, ok: boolean }[]} */
  const librariesMeta = []
  stored.forEach((rawPath) => {
    const expanded = expandUserPath(rawPath)
    let ok = false
    let display = expanded || rawPath
    try {
      const r = fs.realpathSync(expanded)
      const st = fs.statSync(r)
      ok = st.isDirectory()
      display = r
    } catch {
      //
    }
    librariesMeta.push({ path: display, ok })
  })

  /** @type {{ name: string, rel: string, lib: number, subtitles?: { rel: string, label: string, srclang: string }[] }[]} */
  const items = []

  stored.forEach((_, lib) => {
    const root = resolveLibraryRootForIndex(lib)
    if (!root) return
    let st
    try {
      st = fs.statSync(root)
    } catch {
      return
    }
    if (!st.isDirectory()) return
    items.push(...collectVideosFromRoot(root, '', lib))
  })

  items.sort((a, b) => {
    if (a.lib !== b.lib) return a.lib - b.lib
    return a.rel.localeCompare(b.rel, undefined, { numeric: true })
  })

  return { libraries: stored, librariesMeta, items }
}

function pathHintsPayload() {
  const home = os.homedir()
  const defs = ['Movies', 'Downloads', 'Desktop', 'Documents']
  const paths = defs
    .map((segment) => {
      const abs = path.join(home, segment)
      try {
        if (fs.statSync(abs).isDirectory())
          return { label: segment, path: fs.realpathSync(abs) }
      } catch {
        return null
      }
      return null
    })
    .filter((p) => p !== null && p !== undefined)
  return { paths }
}

function mimeFor(absPath) {
  const ext = path.extname(absPath).toLowerCase()
  return MIME[ext] ?? 'application/octet-stream'
}

/**
 * Minimal SRT → WebVTT for HTML5 track elements (UTF-8).
 * @param {string} srt
 * @returns {string}
 */
function srtToWebVtt(srt) {
  let text = srt.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim()
  if (!text) return 'WEBVTT\n'

  const blocks = text.split(/\n\s*\n/)
  /** @type {string[]} */
  const cues = []

  for (const rawBlock of blocks) {
    const lines = rawBlock.split('\n').map((l) => l.trimEnd())
    if (lines.length === 0) continue
    let li = 0
    if (/^\d+$/.test(lines[0] ?? '')) li = 1
    if (li >= lines.length) continue

    const timeLine = (lines[li] ?? '').replace(/,/g, '.')
    const m = /^(.+?)\s+-->\s+(.+)$/.exec(timeLine)
    if (!m) continue

    const body = lines
      .slice(li + 1)
      .join('\n')
      .trim()
    if (!body) continue

    cues.push(`${m[1].trim()} --> ${m[2].trim()}\n${body}`)
  }

  return `WEBVTT\n\n${cues.join('\n\n')}\n`
}

const SUBTITLE_MAX_BYTES = 12 * 1024 * 1024

/**
 * Serve a sidecar subtitle as WebVTT (.vtt streamed; .srt converted).
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} absPath
 */
function sendSubtitle(req, res, absPath) {
  let stat
  try {
    stat = fs.statSync(absPath)
  } catch {
    res.writeHead(404)
    res.end('Not found')
    return
  }
  if (!stat.isFile()) {
    res.writeHead(404)
    res.end('Not found')
    return
  }
  if (stat.size > SUBTITLE_MAX_BYTES) {
    res.writeHead(413)
    res.end('Subtitle too large')
    return
  }

  const ext = path.extname(absPath).toLowerCase()
  const raw = fs.readFileSync(absPath)
  /** @type {Buffer} */
  let body
  if (ext === '.srt') {
    const vtt = srtToWebVtt(raw.toString('utf8'))
    body = Buffer.from(vtt, 'utf8')
  } else {
    body = raw
  }

  res.writeHead(200, {
    'Content-Type': MIME['.vtt'],
    'Content-Length': String(body.length),
    'Cache-Control': 'public, max-age=0',
  })
  res.end(body)
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} absPath
 */
function streamFileWithRange(req, res, absPath) {
  let stat
  try {
    stat = fs.statSync(absPath)
  } catch {
    res.writeHead(404)
    res.end('Not found')
    return
  }
  if (!stat.isFile()) {
    res.writeHead(404)
    res.end('Not found')
    return
  }

  const total = stat.size
  const type = mimeFor(absPath)

  /** @type {string | undefined} */
  const range = req.headers.range
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (!m) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` })
      res.end()
      return
    }

    let start = m[1] ? parseInt(m[1], 10) : 0
    let end = m[2] ? parseInt(m[2], 10) : total - 1
    if (
      Number.isNaN(start) ||
      Number.isNaN(end) ||
      start > end ||
      start >= total
    ) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` })
      res.end()
      return
    }
    if (end >= total) end = total - 1

    const chunk = end - start + 1
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(chunk),
      'Content-Type': type,
      'Cache-Control': 'public, max-age=0',
    })
    fs.createReadStream(absPath, { start, end }).pipe(res)
    return
  }

  res.writeHead(200, {
    'Content-Length': String(total),
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=0',
  })
  fs.createReadStream(absPath).pipe(res)
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {string} absPath
 */
function sendStatic(res, absPath) {
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    res.writeHead(404)
    res.end()
    return
  }
  res.writeHead(200, {
    'Content-Type': mimeFor(absPath),
    'Cache-Control': 'public, max-age=3600',
  })
  fs.createReadStream(absPath).pipe(res)
}

function serveFallbackIndex(res, message) {
  const body = `<!DOCTYPE html><html lang="en"><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>LAN stream</title><body style="font:system-ui;line-height:1.5;margin:24px;max-width:42rem">
<h1 style="margin-top:0">LAN stream server</h1>
<p>${message}</p>
</body></html>`
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end(body)
}

/** @param {import('node:http').ServerResponse} res @param {number} status */
function json(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<string>}
 */
function readBody(req, limit = 2_097_152) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk.toString()
      if (raw.length > limit) {
        req.destroy()
        reject(new Error('payload too large'))
      }
    })
    req.on('end', () => resolve(raw))
    req.on('error', reject)
  })
}

/** @returns {string | null} */
function tryRealpath(candidateAbs) {
  try {
    return fs.realpathSync(candidateAbs)
  } catch {
    return null
  }
}

/** @returns {string | null} */
function darwinPickDirectoryPosixPath() {
  if (process.platform !== 'darwin') return null
  const r = spawnSync(
    '/usr/bin/osascript',
    [
      '-e',
      'return POSIX path of (choose folder with prompt "Pick a folder to stream on your local network")',
    ],
    {
      encoding: 'utf8',
      timeout: 300_000,
      maxBuffer: 8_192,
    },
  )
  if (r.status !== 0) return null
  let p = typeof r.stdout === 'string' ? r.stdout.trim().replace(/\0/g, '') : ''
  if (!p) return null
  while (p.endsWith('/') && p.length > 1) p = p.slice(0, -1)
  return p || null
}

/** @returns {Set<string>} */
function resolvedLibraryRealpaths() {
  const raw = getLibraryStrings()
  /** @type {Set<string>} */
  const existing = new Set()
  for (const entry of raw) {
    const r = tryRealpath(expandUserPath(entry))
    if (r) existing.add(r)
  }
  return existing
}

/**
 * Persist a normalized directory realpath unless duplicate.
 * @param {import('node:http').ServerResponse} res
 */
function persistNewResolvedLibraryFolder(res, resolvedNew) {
  const dup = resolvedLibraryRealpaths()
  if (dup.has(resolvedNew)) {
    json(res, 409, { error: 'duplicate' })
    return
  }

  try {
    if (!fs.statSync(resolvedNew).isDirectory()) {
      json(res, 400, { error: 'not_a_directory' })
      return
    }
  } catch {
    json(res, 400, { error: 'stat_failed' })
    return
  }

  const raw = [...getLibraryStrings()]
  raw.push(resolvedNew)
  persistRawStrings(raw)
  json(res, 200, { libraries: raw })
}

/**
 * Native macOS folder chooser → add library entry.
 * Restricted so only traffic from this Mac (or localhost proxy) triggers the picker.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
function handleLibrariesNativePicker(req, res) {
  if (req.method !== 'POST') {
    res.writeHead(405)
    res.end()
    return
  }

  const remote = viewerSocketAddress(req)
  if (!isLikelyTrustedForNativePicker(remote)) {
    json(res, 403, { error: 'picker_local_only' })
    return
  }

  if (process.platform !== 'darwin') {
    json(res, 501, { error: 'picker_mac_only' })
    return
  }

  const picked = darwinPickDirectoryPosixPath()
  if (!picked) {
    json(res, 400, { error: 'picker_cancelled' })
    return
  }

  let resolvedNew
  try {
    resolvedNew = fs.realpathSync(picked)
  } catch {
    json(res, 400, { error: 'not_found' })
    return
  }

  persistNewResolvedLibraryFolder(res, resolvedNew)
}

/** @returns {Promise<boolean>} */
async function handleLibrariesApi(req, res, pathname) {
  if (pathname !== '/api/libraries') return false

  if (req.method === 'GET') {
    const stored = getLibraryStrings()
    const meta = stored.map((rawPath) => {
      const expanded = expandUserPath(rawPath)
      try {
        const r = fs.realpathSync(expanded)
        const st = fs.statSync(r)
        return { stored: rawPath, resolvedPath: r, ok: st.isDirectory() }
      } catch {
        return { stored: rawPath, resolvedPath: expanded, ok: false }
      }
    })
    json(res, 200, { libraries: stored, librariesMeta: meta })
    return true
  }

  if (req.method === 'POST') {
    let body
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      json(res, 400, { error: 'invalid_json' })
      return true
    }
    const given = typeof body?.path === 'string' ? body.path : ''
    const absExpanded = expandUserPath(given)
    if (!absExpanded) {
      json(res, 400, { error: 'missing_path' })
      return true
    }

    let resolvedNew
    try {
      resolvedNew = fs.realpathSync(absExpanded)
    } catch {
      json(res, 400, { error: 'not_found' })
      return true
    }

    try {
      if (!fs.statSync(resolvedNew).isDirectory()) {
        json(res, 400, { error: 'not_a_directory' })
        return true
      }
    } catch {
      json(res, 400, { error: 'stat_failed' })
      return true
    }

    persistNewResolvedLibraryFolder(res, resolvedNew)
    return true
  }

  if (req.method === 'DELETE') {
    let body
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      json(res, 400, { error: 'invalid_json' })
      return true
    }
    const idx = typeof body?.index === 'number' ? body.index : Number.NaN
    const raw = [...getLibraryStrings()]
    if (!Number.isInteger(idx) || idx < 0 || idx >= raw.length) {
      json(res, 400, { error: 'bad_index' })
      return true
    }
    raw.splice(idx, 1)
    persistRawStrings(raw)
    json(res, 200, { libraries: raw })
    return true
  }

  res.writeHead(405)
  res.end()
  return true
}

/** @returns {Promise<void>} */
async function handler(req, res) {
  if (!req.url) {
    res.writeHead(400)
    res.end()
    return
  }

  const url = new URL(req.url, `http://${req.headers.host}`)
  let pathname = url.pathname.replace(/\/+$/g, '') || '/'
  if (!pathname.startsWith('/')) pathname = '/' + pathname

  if (req.method === 'GET' && pathname === '/api/capabilities') {
    json(res, 200, {
      platform: process.platform,
      macFolderPicker: process.platform === 'darwin',
    })
    return
  }

  if (req.method === 'GET' && pathname === '/api/network') {
    json(res, 200, { ipv4: localIPv4Addresses() })
    return
  }

  if (pathname === '/api/libraries/picker') {
    if (req.method === 'POST') {
      readBody(req)
        .catch(() => '')
        .finally(() => {
          handleLibrariesNativePicker(req, res)
        })
      return
    }
    res.writeHead(405)
    res.end()
    return
  }

  if (req.method === 'GET' && pathname === '/api/path-hints') {
    json(res, 200, pathHintsPayload())
    return
  }

  if (pathname === '/api/libraries') {
    const done = await handleLibrariesApi(req, res, pathname)
    if (done) return
  }

  if (req.method === 'GET' && pathname === '/api/videos') {
    const payload = listAllVideos()
    json(res, 200, payload)
    return
  }

  if (req.method === 'GET' && (pathname === '/media' || pathname === '/subtitle')) {
    const rel = url.searchParams.get('rel')
    const libParam = url.searchParams.get('lib')
    if (rel === null || libParam === null) {
      res.writeHead(400)
      res.end('Missing lib or rel')
      return
    }
    let decoded
    try {
      decoded = decodeURIComponent(rel)
    } catch {
      res.writeHead(400)
      res.end('Bad rel encoding')
      return
    }

    const absPath = resolveMediaAbs(libParam, decoded)
    if (!absPath || !fs.existsSync(absPath)) {
      res.writeHead(404)
      res.end('Not found')
      return
    }

    const ext = path.extname(absPath).toLowerCase()
    if (pathname === '/subtitle') {
      if (!SUBTITLE_EXT.has(ext)) {
        res.writeHead(400)
        res.end('Not a subtitle file')
        return
      }
      sendSubtitle(req, res, absPath)
      return
    } else if (!VIDEO_EXT.has(ext)) {
      res.writeHead(400)
      res.end('Not a video file')
      return
    }

    streamFileWithRange(req, res, absPath)
    return
  }

  const indexHtmlPath = path.join(DIST_DIR, 'index.html')
  const hasDist = fs.existsSync(indexHtmlPath)

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405)
    res.end()
    return
  }

  if (!hasDist) {
    if (pathname === '/' || pathname === '/index.html') {
      serveFallbackIndex(
        res,
        'Run <code>npm run build</code>, then reload this URL to get the UI. Add folders to share via the app once it loads.',
      )
      return
    }
    res.writeHead(404)
    res.end()
    return
  }

  if (pathname === '/' || pathname === '/index.html') {
    sendStatic(res, indexHtmlPath)
    return
  }

  const filePath = path.join(DIST_DIR, pathname.slice(1))
  if (pathname.startsWith('/assets') || /\.[a-zA-Z0-9]+$/.test(pathname)) {
    if (filePath.startsWith(DIST_DIR) && fs.existsSync(filePath)) {
      sendStatic(res, filePath)
      return
    }
  }

  res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' })
  fs.createReadStream(indexHtmlPath).pipe(res)
}

const server = http.createServer((req, res) => {
  handler(req, res).catch((err) => {
    console.error(err)
    if (!res.headersSent) res.writeHead(500)
    res.end('Internal error')
  })
})

server.listen(PORT, '0.0.0.0', () => {
  const ips = localIPv4Addresses()
  const libs = getLibraryStrings()
  console.log('')
  console.log('LAN stream listening')
  console.log('  Library config:', CONFIG_PATH)
  console.log(`  Listening on http://0.0.0.0:${PORT} (all interfaces)`)
  console.log('  Sharing folders:', libs.length === 0 ? '(none)' : '')
  libs.forEach((p, i) => console.log(`    [${i}] ${expandUserPath(p)}`))
  console.log('')
  console.log('  On this Mac, open:', `http://127.0.0.1:${PORT}`)
  for (const ip of ips) {
    console.log('  On your phone/tablet:', `http://${ip}:${PORT}`)
  }
  if (ips.length === 0) {
    console.log('  No non-loopback IPv4 found — Wi-Fi may be off.')
  }
  console.log('')
  console.log('  Dev with hot reload:', 'npm run dev:lan')
})
