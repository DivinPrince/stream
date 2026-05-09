import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { StreamPlayer, type StreamSubtitleTrack } from './StreamPlayer.tsx'
import './App.css'

type VideoItem = {
  name: string
  rel: string
  lib: number
  subtitles?: Array<{ rel: string; label: string; srclang: string }>
}

type VideosResponse = {
  libraries: string[]
  librariesMeta: Array<{ path: string; ok: boolean }>
  items: VideoItem[]
  error?: string
}

type LibraryMetaDetailed = {
  stored: string
  resolvedPath: string
  ok: boolean
}

type LibrariesApiResponse = {
  libraries: string[]
  librariesMeta: LibraryMetaDetailed[]
}

type PathHint = {
  label: string
  path: string
}

type Capabilities = {
  platform: string
  macFolderPicker: boolean
}

type NetworkResponse = {
  ipv4: string[]
}

type Playback = {
  lib: number
  rel: string
}

function mediaSrc(playback: Playback) {
  const { lib, rel } = playback
  return `/media?lib=${encodeURIComponent(String(lib))}&rel=${encodeURIComponent(rel)}`
}

function subtitleSrc(playback: Playback, subRel: string) {
  const { lib } = playback
  return `/subtitle?lib=${encodeURIComponent(String(lib))}&rel=${encodeURIComponent(subRel)}`
}

function basenamePosixStyle(p: string) {
  const parts = p.replace(/\\/g, '/').split('/').filter(Boolean)
  const last = parts.pop()
  return last ?? p
}

function relParentDir(rel: string) {
  const normalized = rel.replace(/\\/g, '/')
  const i = normalized.lastIndexOf('/')
  if (i <= 0) return null
  return normalized.slice(0, i)
}

function truncateMiddle(s: string, max = 40) {
  if (s.length <= max) return s
  const keep = max - 1
  const head = Math.ceil(keep / 2)
  const tail = Math.floor(keep / 2)
  return `${s.slice(0, head)}…${s.slice(s.length - tail)}`
}

function isLoopbackHost(hostname: string) {
  const h = hostname.toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]'
}

function App() {
  const [videos, setVideos] = useState<VideosResponse | null>(null)
  const [libraryDetail, setLibraryDetail] = useState<LibrariesApiResponse | null>(
    null,
  )
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null)
  const [hints, setHints] = useState<PathHint[]>([])
  const [networkIpv4, setNetworkIpv4] = useState<string[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  const [playing, setPlaying] = useState<Playback | null>(null)

  const [pathDraft, setPathDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [pickerBusy, setPickerBusy] = useState(false)
  const [banner, setBanner] = useState<string | null>(null)
  const [pickedLanHostIdx, setPickedLanHostIdx] = useState(0)
  const [linkCopied, setLinkCopied] = useState(false)

  const refresh = useCallback(async () => {
    setLoadError(null)
    setBusy(true)

    try {
      const capsP = fetch('/api/capabilities').then(async (r) => {
        if (!r.ok) return null
        return (await r.json()) as Capabilities
      })
      const vidP = fetch('/api/videos').then(async (r) => {
        if (!r.ok) throw new Error(`videos ${r.status}`)
        return (await r.json()) as VideosResponse
      })
      const libP = fetch('/api/libraries').then(async (r) => {
        if (!r.ok) throw new Error(`libraries ${r.status}`)
        return (await r.json()) as LibrariesApiResponse
      })
      const hintsP = fetch('/api/path-hints').then(async (r) => {
        if (!r.ok) return []
        const j = (await r.json()) as { paths?: PathHint[] }
        return j.paths ?? []
      })
      const netP = fetch('/api/network').then(async (r) => {
        if (!r.ok) return []
        const j = (await r.json()) as NetworkResponse
        return j.ipv4 ?? []
      })

      const [caps, vd, libs, hh, nw] = await Promise.all([
        capsP,
        vidP,
        libP,
        hintsP,
        netP,
      ])

      if (caps) setCapabilities(caps)
      setVideos(vd)
      setLibraryDetail(libs)
      setHints(hh)
      setNetworkIpv4(nw)
      setBanner(null)
    } catch {
      setLoadError('Could not reach the stream server.')
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  const items = videos?.items ?? []

  const activeSrc = useMemo(
    () => (playing ? mediaSrc(playing) : undefined),
    [playing],
  )

  const streamSubtitleTracks = useMemo((): StreamSubtitleTrack[] => {
    if (!playing || !videos) return []
    const row = items.find(
      (v) => v.lib === playing.lib && v.rel === playing.rel,
    )
    if (!row?.subtitles?.length) return []
    return row.subtitles.map((s) => ({
      src: subtitleSrc(playing, s.rel),
      label: s.label,
      srclang: s.srclang,
    }))
  }, [playing, videos, items])

  const countLabel =
    videos !== null ? String(items.length) : '…'

  const libsForDisplay =
    libraryDetail?.libraries ?? videos?.libraries ?? []
  const libMetaDetailed = libraryDetail?.librariesMeta ?? []

  const phoneHostOptions = useMemo(() => {
    const hostname = window.location.hostname
    if (isLoopbackHost(hostname) && networkIpv4.length > 0) {
      return networkIpv4
    }
    return [hostname]
  }, [networkIpv4])

  const qrNoLanDetected = useMemo(
    () => isLoopbackHost(window.location.hostname) && networkIpv4.length === 0,
    [networkIpv4],
  )

  const qrShareUrl = useMemo(() => {
    const loc = window.location
    const maxIdx = Math.max(0, phoneHostOptions.length - 1)
    const idx = Math.min(pickedLanHostIdx, maxIdx)
    const host = phoneHostOptions[idx] ?? loc.hostname
    const portSegment = loc.port === '' ? '' : `:${loc.port}`
    return `${loc.protocol}//${host}${portSegment}${loc.pathname}${loc.search}`
  }, [phoneHostOptions, pickedLanHostIdx])

  useEffect(() => {
    setPickedLanHostIdx((idx) =>
      Math.min(idx, Math.max(0, phoneHostOptions.length - 1)),
    )
  }, [phoneHostOptions.length])

  async function copyShareLink() {
    try {
      await navigator.clipboard.writeText(qrShareUrl)
      setLinkCopied(true)
      window.setTimeout(() => setLinkCopied(false), 2000)
    } catch {
      setBanner('Could not copy link (browser blocked clipboard access).')
    }
  }

  async function apiErrorMessage(res: Response) {
    let msg = `${res.status}`
    try {
      const j = (await res.json()) as { error?: string }
      if (typeof j?.error === 'string') msg = `${res.status}: ${j.error}`
    } catch {
      //
    }
    return msg
  }

  async function submitAddPath(ev: FormEvent) {
    ev.preventDefault()
    const trimmed = pathDraft.trim()
    if (!trimmed) return
    setBusy(true)
    setBanner(null)
    try {
      const r = await fetch('/api/libraries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: trimmed }),
      })
      if (!r.ok) {
        setBanner(`Could not add folder (${await apiErrorMessage(r)}).`)
        return
      }
      setPathDraft('')
      await refresh()
    } catch {
      setBanner('Could not add folder (network error).')
    } finally {
      setBusy(false)
    }
  }

  async function nativePicker() {
    setPickerBusy(true)
    setBanner(null)
    try {
      const r = await fetch('/api/libraries/picker', { method: 'POST' })
      let parsed: unknown
      try {
        parsed = await r.json()
      } catch {
        parsed = null
      }

      let errCode: string | undefined
      if (
        parsed &&
        typeof parsed === 'object' &&
        'error' in parsed &&
        typeof (parsed as { error: unknown }).error === 'string'
      ) {
        errCode = (parsed as { error: string }).error
      }

      if (!r.ok) {
        if (r.status === 400 && errCode === 'picker_cancelled') {
          /* Finder dialog dismissed */
        } else if (r.status === 403 && errCode === 'picker_local_only') {
          setBanner(
            'Browse runs on the backend machine: use localhost with npm run dev, or tap this page on your Mac—not from another phone first.',
          )
        } else if (errCode === 'picker_mac_only') {
          setBanner(
            'Native folder picker requires the backend to run on macOS.',
          )
        } else if (errCode === 'duplicate') {
          setBanner('That folder is already shared.')
        } else if (errCode !== undefined) {
          setBanner(`Browse failed: ${errCode}`)
        } else {
          setBanner(`Browse failed (HTTP ${String(r.status)}).`)
        }
        return
      }

      await refresh()
    } catch {
      setBanner('Folder picker failed (network error).')
    } finally {
      setPickerBusy(false)
    }
  }

  async function removeLibrary(index: number) {
    setBusy(true)
    setBanner(null)
    try {
      const r = await fetch('/api/libraries', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ index }),
      })
      if (!r.ok) {
        setBanner(`Could not remove folder (${await apiErrorMessage(r)}).`)
        return
      }

      setPlaying(null)

      await refresh()
    } catch {
      setBanner('Could not remove folder (network error).')
    } finally {
      setBusy(false)
    }
  }

  const showMacPicker =
    capabilities?.macFolderPicker === true

  async function hintAdd(h: PathHint) {
    setPathDraft(h.path)
    setBusy(true)
    setBanner(null)
    try {
      const r = await fetch('/api/libraries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: h.path }),
      })
      if (!r.ok) {
        setBanner(`Could not add folder (${await apiErrorMessage(r)}).`)
        return
      }
      await refresh()
    } catch {
      setBanner('Could not add folder (network error).')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <h1 className="brand-name">Stream</h1>
          <p className="brand-meta">
            <span className="meta-count">{countLabel}</span>
            <span className="meta-suffix">videos</span>
          </p>
        </div>

        <div className="top-actions">
          {!loadError ? (
            <section className="qr-card surface" aria-label="Open on another device">
              <div className="qr-card-top">
                <span className="qr-caption">Open</span>
                {phoneHostOptions.length > 1 ? (
                  <select
                    className="qr-host-select"
                    aria-label="LAN address"
                    value={pickedLanHostIdx}
                    onChange={(e) =>
                      setPickedLanHostIdx(
                        Number.parseInt(e.target.value, 10),
                      )
                    }
                  >
                    {phoneHostOptions.map((host, idx) => (
                      <option key={host} value={idx}>
                        {host}
                      </option>
                    ))}
                  </select>
                ) : null}
              </div>
              {qrNoLanDetected ? (
                <p className="qr-warn">
                  No LAN IP found — open via your Mac&apos;s network address for
                  phone access.
                </p>
              ) : null}
              <div className="qr-frame">
                <QRCodeSVG
                  value={qrShareUrl}
                  size={112}
                  marginSize={2}
                  level="M"
                  fgColor="#0a0d14"
                  bgColor="#ffffff"
                  title={qrShareUrl}
                />
              </div>
              <p className="qr-url-line" title={qrShareUrl}>
                {truncateMiddle(qrShareUrl, 48)}
              </p>
              <button
                type="button"
                className="btn btn-sm qr-copy"
                onClick={() => copyShareLink()}
              >
                {linkCopied ? 'Copied' : 'Copy link'}
              </button>
            </section>
          ) : null}

          <button
            type="button"
            className="btn btn-ghost"
            aria-label={busy ? 'Updating' : 'Refresh'}
            onClick={() => refresh()}
            disabled={busy}
          >
            {busy ? '…' : 'Refresh'}
          </button>
        </div>
      </header>

      {loadError ? (
        <p className="banner error">
          {loadError}{' '}
          <strong>npm run dev</strong> or <strong>npm run lan</strong>.
        </p>
      ) : null}

      {!loadError && banner ? (
        <p className="banner warn" role="status">
          {banner}
        </p>
      ) : null}

      <section className="folders-panel surface" aria-labelledby="lib-head">
        <div className="folders-head">
          <h2 id="lib-head" className="section-label">
            Folders
          </h2>
          <details className="folders-help">
            <summary className="help-disclosure">How it works</summary>
            <p className="help-body">
              Paste an absolute path on this Mac, or use Browse (macOS) for Finder.
              Other devices on Wi‑Fi only stream — add folders from a browser session
              on the machine running the server. Optional subtitle sidecars next to the
              video: <code>movie.vtt</code> / <code>movie.en.vtt</code>, or{' '}
              <code>movie.srt</code> / <code>movie.en.srt</code> (SRT is converted to WebVTT
              when served).
            </p>
          </details>
        </div>

        <div className="add-row">
          <form className="add-form" onSubmit={submitAddPath}>
            <input
              type="text"
              className="path-input"
              placeholder="/path/to/Movies"
              value={pathDraft}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setPathDraft(e.target.value)}
              aria-label="Folder path"
            />
            <button type="submit" className="btn btn-primary" disabled={busy}>
              Add
            </button>
          </form>

          <button
            type="button"
            className="btn"
            disabled={busy || pickerBusy || !showMacPicker}
            title={
              !showMacPicker
                ? 'Native folder picker runs on macOS with the backend on this machine.'
                : 'Opens the macOS “Choose Folder” sheet'
            }
            onClick={() => nativePicker()}
          >
            {pickerBusy ? '…' : 'Browse'}
          </button>
        </div>

        {hints.length > 0 ? (
          <div className="chips" aria-label="Quick add">
            {hints.map((h) => (
              <button
                key={h.path}
                type="button"
                className="chip"
                disabled={busy}
                onClick={() => hintAdd(h)}
              >
                {h.label}
              </button>
            ))}
          </div>
        ) : null}

        {libsForDisplay.length === 0 ? (
          <p className="inline-note">No folders yet.</p>
        ) : (
          <ul className="lib-rows">
            {libsForDisplay.map((stored, i) => {
              const m = libMetaDetailed[i]
              const line = m?.resolvedPath ?? stored
              const shown = basenamePosixStyle(line)
              return (
                <li key={`${stored}-${String(i)}`} className="lib-row">
                  <div className="lib-main">
                    <div className="lib-name-line">
                      <span className="lib-idx">{i}</span>
                      <span className="lib-title" title={line}>
                        {shown}
                      </span>
                      {!m?.ok ? (
                        <span className="bad-pill" title="Path not found">
                          Missing
                        </span>
                      ) : null}
                    </div>
                    <p className="lib-path" title={line}>
                      {line}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn-danger-ghost"
                    disabled={busy}
                    onClick={() => removeLibrary(i)}
                  >
                    Remove
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {!loadError && videos?.error === 'no_libraries' ? (
        <p className="banner warn">Add a folder to see videos.</p>
      ) : null}

      {!loadError &&
      videos &&
      items.length === 0 &&
      videos.error !== 'no_libraries' ? (
        <p className="banner">No videos found in shared folders.</p>
      ) : null}

      <main className="main">
        <section className="player-wrap surface" aria-label="Playback">
          <h2 className="section-label">Now playing</h2>
          <StreamPlayer src={activeSrc} tracks={streamSubtitleTracks} />
        </section>

        <section className="list-wrap surface" aria-labelledby="list-label">
          <h2 id="list-label" className="section-label">
            Library
          </h2>
          <ul className="list">
            {items.map((v) => {
              const pk = `${v.lib}:${v.rel}`
              const sel =
                !!playing &&
                playing.lib === v.lib &&
                playing.rel === v.rel

              const rootPath = videos?.librariesMeta[v.lib]?.path
              const bucket = basenamePosixStyle(rootPath ?? `lib-${String(v.lib)}`)
              const sub = relParentDir(v.rel)

              return (
                <li key={pk}>
                  <button
                    type="button"
                    className={sel ? 'row row-active' : 'row'}
                    onClick={() => setPlaying({ lib: v.lib, rel: v.rel })}
                  >
                    <span className="row-title">{v.name}</span>
                    <span className="row-meta">
                      <span className="folder-pill">{bucket}</span>
                      {sub ? (
                        <span className="subpath" title={v.rel}>
                          {sub}
                        </span>
                      ) : null}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        </section>
      </main>
    </div>
  )
}

export default App
