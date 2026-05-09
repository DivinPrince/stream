import { createPlayer } from '@videojs/react'
import { Video, VideoSkin, videoFeatures } from '@videojs/react/video'
import { useEffect } from 'react'
import '@videojs/react/video/skin.css'

const { Provider: VideoPlayerProvider, useMedia } = createPlayer({
  features: videoFeatures,
  displayName: 'StreamPlayer',
})

export type StreamSubtitleTrack = {
  src: string
  label: string
  srclang: string
}

type StreamPlayerProps = {
  src: string | undefined
  tracks: StreamSubtitleTrack[]
}

/** Turn on the selected subtitle track so cues render; others stay in the CC menu. */
function SyncTextTracks({
  syncKey,
  defaultIndex,
  trackCount,
}: {
  syncKey: string
  defaultIndex: number
  trackCount: number
}) {
  const media = useMedia()

  useEffect(() => {
    if (!media || trackCount === 0) return
    const el = media as unknown as HTMLVideoElement

    const apply = () => {
      let subtitleIdx = 0
      for (let i = 0; i < el.textTracks.length; i++) {
        const track = el.textTracks[i]
        if (track.kind !== 'subtitles' && track.kind !== 'captions') continue
        const on = subtitleIdx === defaultIndex
        track.mode = on ? 'showing' : 'disabled'
        subtitleIdx++
      }
    }

    apply()
    el.addEventListener('loadedmetadata', apply)
    const list = el.textTracks
    list.addEventListener('addtrack', apply)
    return () => {
      el.removeEventListener('loadedmetadata', apply)
      list.removeEventListener('addtrack', apply)
    }
  }, [media, syncKey, defaultIndex, trackCount])

  return null
}

type InnerProps = {
  src: string
  tracks: StreamSubtitleTrack[]
  syncKey: string
  defaultIndex: number
}

function StreamPlayerInner({ src, tracks, syncKey, defaultIndex }: InnerProps) {
  return (
    <>
      <SyncTextTracks
        syncKey={syncKey}
        defaultIndex={defaultIndex}
        trackCount={tracks.length}
      />
      <div className="vjs-stream-root">
        <VideoSkin>
          <Video
            key={src}
            playsInline
            preload="metadata"
            src={src}
          >
            {tracks.map((t, i) => (
              <track
                key={t.src}
                kind="subtitles"
                src={t.src}
                srcLang={t.srclang}
                label={t.label}
                default={i === defaultIndex}
              >
              </track>
            ))}
          </Video>
        </VideoSkin>
      </div>
    </>
  )
}

export function StreamPlayer({ src, tracks }: StreamPlayerProps) {
  if (!src) {
    return <div className="player-placeholder">Choose a video</div>
  }

  const syncKey = `${src}\0${tracks.map((t) => t.src).join('\0')}`
  const enIdx = tracks.findIndex((t) => t.srclang === 'en')
  const defaultIndex = enIdx >= 0 ? enIdx : 0

  return (
    <VideoPlayerProvider>
      <StreamPlayerInner
        src={src}
        tracks={tracks}
        syncKey={syncKey}
        defaultIndex={defaultIndex}
      />
    </VideoPlayerProvider>
  )
}
