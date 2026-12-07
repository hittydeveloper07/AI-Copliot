import { useEffect, useRef, useState } from "react";
import { edgeGain } from "@/components/editor/programLook";
import type { Clip } from "@/lib/types";

interface Props {
  clips: Clip[];
  playheadMs: number;
  playing: boolean;
  muted: boolean;
  streamUrl: (mediaId: string) => Promise<{ url: string }>;
}

/** Plays audio-track clips (music, sound effects) in sync with program playback, with volume, speed and fades. */
export default function AudioBed({ clips, playheadMs, playing, muted, streamUrl }: Props) {
  return (
    <>
      {clips.map((c) => <AudioVoice key={c.id} clip={c} playheadMs={playheadMs} playing={playing} muted={muted} streamUrl={streamUrl} />)}
    </>
  );
}

/** Stays mounted for the whole timeline so the file is loaded before the playhead reaches it; plays only inside its range. */
function AudioVoice({ clip, playheadMs, playing, muted, streamUrl }: { clip: Clip; playheadMs: number; playing: boolean; muted: boolean; streamUrl: Props["streamUrl"] }) {
  const ref = useRef<HTMLAudioElement>(null);
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    if (clip.videoId) streamUrl(clip.videoId).then((s) => alive && setSrc(s.url)).catch(() => {});
    return () => { alive = false; };
  }, [clip.videoId, streamUrl]);

  useEffect(() => {
    const a = ref.current;
    if (!a || !src) return;
    const inRange = playheadMs >= clip.startMs && playheadMs < clip.startMs + clip.durationMs;
    if (!inRange) { if (!a.paused) a.pause(); return; }
    const target = (clip.sourceInMs + (playheadMs - clip.startMs) * clip.speed) / 1000;
    a.muted = muted;
    a.playbackRate = clip.speed;
    a.volume = Math.max(0, Math.min(1, clip.volume * edgeGain(clip, playheadMs, "audio.fade_in", "audio.fade_out")));
    if (a.readyState >= 1 && Math.abs(a.currentTime - target) > 0.25) a.currentTime = Math.max(0, target);
    if (playing && a.paused) a.play().catch(() => {});
    if (!playing && !a.paused) a.pause();
  }, [src, playheadMs, playing, muted, clip]);

  // A freshly loaded file must be positioned once its metadata is known.
  useEffect(() => {
    const a = ref.current;
    if (!a || !src) return;
    const onMeta = () => {
      const ms = clip.sourceInMs + Math.max(0, playheadMs - clip.startMs) * clip.speed;
      if (playheadMs >= clip.startMs && playheadMs < clip.startMs + clip.durationMs) a.currentTime = ms / 1000;
    };
    a.addEventListener("loadedmetadata", onMeta, { once: true });
    return () => a.removeEventListener("loadedmetadata", onMeta);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);

  useEffect(() => () => ref.current?.pause(), []);

  return src ? <audio ref={ref} data-testid={`preview-audio-${clip.id}`} src={src} preload="auto" /> : null;
}
