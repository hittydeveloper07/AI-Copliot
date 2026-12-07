import { ChevronFirst, Pause, Play, StepBack, StepForward, Volume2, VolumeX } from "lucide-react";
import { forwardRef, memo, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Tip } from "@/components/common/Tip";
import { FIRE_PREVIEW_URL, SMOKE_PREVIEW_URL } from "@/lib/api";
import { EMPTY_LOOK, overlayBox, OverlayLayer, ProgramLook, textBox } from "@/components/editor/programLook";
import { timecode } from "@/lib/format";

export interface PreviewHandle { toggle: () => void }

interface Props {
  src: string | null;
  title: string | null;
  mode: "source" | "timeline" | null;
  aspect: number;
  fps: number;
  seek: { sec: number; nonce: number; play?: boolean; pause?: boolean } | null;
  /** Monitor is holding the final frame: pressing play restarts the program. */
  atEnd?: boolean;
  playheadMs: number;
  onProgramSeek: (ms: number) => void;
  onPlayGap: () => void;
  offsetMs: number;
  look: ProgramLook | null;
  programMs: number;
  onTime: (sec: number, playing: boolean) => void;
  onPlayingChange?: (playing: boolean) => void;
  /** Source time (s) where the current program clip ends; reaching it advances to the next clip. */
  boundarySec?: number | null;
  onBoundary?: () => void;
  /** Next clip's media, preloaded so the cut does not stall. */
  preloadSrc?: string | null;
  /** Source time (s) the next clip starts at: the standby player is parked on that frame ahead of the cut. */
  preloadSec?: number | null;
  onMutedChange?: (muted: boolean) => void;
  /** Overlay kinds present anywhere on the timeline: one looping element per kind stays mounted and is reused. */
  overlayKinds?: string[];
  gapPlaying?: boolean;
  dissolveBackdrop?: { src: string; sec: number; active: boolean } | null;
}

const OVERLAY_SRC: Record<string, string> = { fire: FIRE_PREVIEW_URL, smoke: SMOKE_PREVIEW_URL };

/** Persistent, reused overlay players: no remount/reload when an overlay starts, paused (no decode) while inactive. */
const OverlayPool = memo(function OverlayPool({ kinds, overlays }: { kinds: string[]; overlays: OverlayLayer[] }) {
  return (
    <>
      {kinds.map((k) => <PooledOverlay key={k} kind={k} layer={overlays.find((o) => o.kind === k) ?? null} />)}
    </>
  );
});

function PooledOverlay({ kind, layer }: { kind: string; layer: OverlayLayer | null }) {
  const ref = useRef<HTMLVideoElement>(null);
  const remembered = useRef<OverlayLayer | null>(layer);
  const [, settled] = useState(0);
  const active = layer != null;
  if (layer) remembered.current = layer;
  const shown = layer ?? remembered.current;
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    if (active) {
      if (v.paused) v.play().catch(() => {});
      return;
    }
    const timer = window.setTimeout(() => {
      if (!v.paused) v.pause();
      remembered.current = null;
      settled((n) => n + 1);
    }, 240);
    return () => window.clearTimeout(timer);
  }, [active]);
  const style = { ...(shown ? overlayBox(shown) : { inset: 0, width: "100%", height: "100%" }), opacity: active ? layer?.opacity ?? 0 : 0,
    visibility: shown ? "visible" as const : "hidden" as const, transition: "opacity 220ms ease-in-out", willChange: "opacity", transform: "translateZ(0)" };
  if (kind === "fire") {
    return <img data-testid={active ? "preview-fire-overlay" : undefined} data-overlay-pool="fire" src={OVERLAY_SRC.fire} alt="" draggable={false}
      className="pointer-events-none absolute object-cover mix-blend-screen" style={style} />;
  }
  return (
    <video
      ref={ref}
      data-testid={active ? `preview-${kind}-overlay` : undefined}
      data-overlay-pool={kind}
      src={OVERLAY_SRC[kind]}
      loop
      muted
      playsInline
      preload="auto"
      className="pointer-events-none absolute object-cover mix-blend-screen"
      style={style}
    />
  );
}

const DissolveBackdrop = memo(function DissolveBackdrop({ src, sec, active }: { src: string; sec: number; active: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    const hold = () => { v.currentTime = Math.max(0, sec); v.pause(); };
    if (v.readyState >= 1) hold(); else v.addEventListener("loadedmetadata", hold, { once: true });
  }, [src, sec]);
  return <video ref={ref} data-testid="preview-dissolve-backdrop" data-active={active ? "on" : "off"} src={src} muted playsInline preload="auto"
    className="pointer-events-none absolute inset-0 h-full w-full object-contain" style={{ visibility: active ? "visible" : "hidden" }} />;
});

/** Resolves once `v` shows the frame at `sec` (or after a safety timeout, so a cut can never hang). */
function prime(v: HTMLVideoElement, sec: number) {
  return new Promise<void>((resolve) => {
    const events = ["loadedmetadata", "loadeddata", "canplay", "seeked"];
    let timer = 0;
    const off = () => { events.forEach((e) => v.removeEventListener(e, check)); window.clearTimeout(timer); };
    function check() {
      if (v.readyState >= 1 && Math.abs(v.currentTime - sec) >= 0.08) v.currentTime = sec;
      if (v.readyState >= 2 && !v.seeking && Math.abs(v.currentTime - sec) < 0.1) { off(); resolve(); }
    }
    events.forEach((e) => v.addEventListener(e, check));
    timer = window.setTimeout(() => { off(); resolve(); }, 3000);
    check();
  });
}

const frameReady = (v: HTMLVideoElement | null, sec: number) => !!v && v.readyState >= 2 && !v.seeking && Math.abs(v.currentTime - sec) < 0.1;

function useFit(aspect: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      const w = Math.min(width, height * aspect);
      setSize({ w: Math.floor(w), h: Math.floor(w / aspect) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [aspect]);
  return { ref, size };
}

const PreviewMonitor = forwardRef<PreviewHandle, Props>(function PreviewMonitor({ src, title, mode, aspect, fps, seek, look: lookProp, programMs, playheadMs, onProgramSeek, onPlayGap, onTime, onPlayingChange, boundarySec, onBoundary, preloadSrc, preloadSec, onMutedChange, overlayKinds, gapPlaying, atEnd, dissolveBackdrop }, handle) {
  const look = mode === "timeline" && lookProp ? lookProp : EMPTY_LOOK;
  // Two stacked players: the next clip is parked on its first frame in the standby one and swapped in at the cut (no reload flash).
  const els = useRef<(HTMLVideoElement | null)[]>([null, null]);
  const slotSrc = useRef<(string | null)[]>([null, null]);
  const activeRef = useRef(0);
  const [active, setActive] = useState(0);
  const cutToken = useRef(0);
  const pendingCut = useRef(false);
  const video = useMemo(() => ({ get current() { return els.current[activeRef.current]; } }), []);
  const attach = (idx: number, url: string) => {
    const el = els.current[idx];
    if (!el || slotSrc.current[idx] === url) return;
    slotSrc.current[idx] = url;
    el.src = url;
    el.load();
  };
  const { ref, size } = useFit(aspect);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(0);
  const playIntent = useRef(false);
  const onTimeRef = useRef(onTime);
  onTimeRef.current = onTime;
  const lookRef = useRef(look);
  lookRef.current = look;
  const timelineMode = mode === "timeline";
  const frameScale = size.w > 0 ? (size.w - 24) / 1920 : 0.3;

  // A gap / end of timeline unmounts the <video> without a pause event: reset the play state with it.
  useEffect(() => {
    if (src) return;
    cutToken.current++;
    pendingCut.current = false;
    els.current.forEach((v) => v?.pause());
    setPlaying(false);
    playIntent.current = false;
  }, [src]);
  useEffect(() => { onPlayingChange?.(playing && !!src); }, [playing, src, onPlayingChange]);

  // Frame-accurate cut detection (timeupdate only fires ~4×/s, which overshoots or misses the end of a file).
  const boundaryRef = useRef({ sec: boundarySec, cb: onBoundary, fired: false });
  useEffect(() => { boundaryRef.current = { sec: boundarySec, cb: onBoundary, fired: false }; }, [boundarySec, src]);
  boundaryRef.current.cb = onBoundary;
  useEffect(() => {
    if (!playing || !timelineMode) return;
    let raf = 0;
    let lastReport = 0;
    const tick = (now: number) => {
      const v = video.current;
      const b = boundaryRef.current;
      if (v && !pendingCut.current && b.sec != null && !b.fired && v.currentTime >= b.sec - 0.03) { b.fired = true; b.cb?.(); }
      if (v && !pendingCut.current && now - lastReport >= 33) { lastReport = now; onTimeRef.current(v.currentTime, playIntent.current); }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, timelineMode, src]);
  const onEnded = () => {
    const b = boundaryRef.current;
    if (timelineMode && !b.fired) { b.fired = true; b.cb?.(); }
  };
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    v.playbackRate = look.speed;
    v.volume = Math.max(0, Math.min(1, look.volume));
  }, [look.speed, look.volume, src, active, video]);
  const filter = [
    look.bw ? "grayscale(1)" : "",
    look.blur > 0 ? `blur(${(look.blur * 14 * Math.max(frameScale, 0.2)).toFixed(2)}px)` : "",
    look.glow > 0 ? `brightness(${(1 + 0.3 * look.glow).toFixed(3)}) saturate(${(1 + 0.35 * look.glow).toFixed(3)})` : "",
    look.brightness !== 1 ? `brightness(${look.brightness.toFixed(3)})` : "",
    look.contrast !== 1 ? `contrast(${look.contrast.toFixed(3)})` : "",
    look.saturate !== 1 ? `saturate(${look.saturate.toFixed(3)})` : "",
  ].filter(Boolean).join(" ");
  const hasLayers = look.overlays.length > 0 || look.texts.length > 0;

  const toggle = () => {
    const v = video.current;
    if (!v || !src || (timelineMode && atEnd)) { if (timelineMode) onPlayGap(); return; }
    if (v.paused) v.play().catch(() => {}); else v.pause();
  };
  useImperativeHandle(handle, () => ({ toggle }));

  useEffect(() => {
    if (!src || !seek || !Number.isFinite(seek.sec)) return;
    const token = ++cutToken.current;
    pendingCut.current = false;
    const cur = activeRef.current;
    const other = 1 - cur;
    const sec = Math.max(0, seek.sec);
    const finish = (idx: number) => {
      const v = els.current[idx];
      if (!v) return;
      if (idx !== activeRef.current) {
        const old = els.current[activeRef.current];
        activeRef.current = idx;
        setActive(idx);
        old?.pause();
      }
      v.playbackRate = lookRef.current.speed;
      v.volume = Math.max(0, Math.min(1, lookRef.current.volume));
      if (seek.pause) v.pause();
      if (seek.play) v.play().catch(() => {});
    };
    if (slotSrc.current[other] === src && frameReady(els.current[other], sec)) { finish(other); return; }
    const v = els.current[cur];
    if (slotSrc.current[cur] === src && v) {
      const apply = () => { if (seek.pause) v.pause(); v.currentTime = sec; if (seek.play) v.play().catch(() => {}); };
      if (v.readyState >= 1) apply(); else v.addEventListener("loadedmetadata", apply, { once: true });
      return;
    }
    const sv = els.current[other];
    if (!sv) return;
    attach(other, src);
    pendingCut.current = true;
    prime(sv, sec).then(() => { if (token === cutToken.current) { pendingCut.current = false; finish(other); } });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seek, src]);

  // Park the standby player on the next clip's first frame while the current clip plays.
  useEffect(() => {
    const other = 1 - activeRef.current;
    const sv = els.current[other];
    if (!preloadSrc || !sv || pendingCut.current) return;
    attach(other, preloadSrc);
    if (preloadSec != null) void prime(sv, Math.max(0, preloadSec));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preloadSrc, preloadSec, active]);

  const step = (frames: number) => {
    if (timelineMode) { video.current?.pause(); onProgramSeek(Math.max(0, Math.min(programMs, playheadMs + (frames * 1000) / fps))); return; }
    const v = video.current;
    if (!v) return;
    v.pause();
    v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + frames / fps));
  };

  return (
    <div data-testid="preview-monitor" className="flex h-full flex-col bg-gs-panel">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-gs-line px-3">
        <span className="gs-label">{mode === "timeline" ? "Program" : "Source"}</span>
        <span data-testid="preview-title" className="truncate text-[12px] text-gs-muted">{title ?? "No media loaded"}</span>
        {mode === "timeline" && (playing || gapPlaying
          ? <span data-testid="preview-live-indicator" className="ml-auto flex items-center gap-1.5 rounded-[3px] border border-gs-sage/40 bg-gs-sage/10 px-1.5 py-[1px] text-[10px] font-medium uppercase tracking-wider text-gs-sage"><span className="gs-live-dot h-1.5 w-1.5 rounded-full bg-gs-sage" /> Playing</span>
          : <span className="ml-auto text-[10.5px] text-gs-faint">Live preview: top video clip + overlays · full mix in Export</span>)}
      </div>
      <div ref={ref} className="relative flex min-h-0 flex-1 items-center justify-center bg-gs-bg p-3">
        {/* isolate: keeps the screen-blended fire/glitch layers' blend group inside this frame instead of the whole page (compositor cost per frame). */}
        <div data-testid="preview-frame" className={`relative isolate overflow-hidden bg-black transition-shadow duration-300 ${playing || gapPlaying ? "shadow-[0_0_0_1px_#5f6b5c,0_8px_40px_-12px_rgba(183,199,176,0.35)]" : "shadow-[0_0_0_1px_#30363D]"}`} style={{ width: size.w - 24, height: size.h - 24 }}>
          <div className={src ? "contents" : "hidden"}>
            {dissolveBackdrop && <DissolveBackdrop src={dissolveBackdrop.src} sec={dissolveBackdrop.sec} active={dissolveBackdrop.active} />}
            {[0, 1].map((idx) => {
              const on = idx === active;
              return (
                <video
                  key={idx}
                  ref={(el) => { els.current[idx] = el; }}
                  data-testid={on ? "preview-video" : "preview-standby-video"}
                  muted={!on || muted || look.volume <= 0}
                  playsInline
                  preload="auto"
                  data-filter={on ? filter || "none" : undefined}
                  data-glitch={on ? (look.glitch > 0 ? "on" : "off") : undefined}
                  className={`gs-program-video absolute inset-0 h-full w-full object-contain will-change-transform ${on && look.glitch > 0 ? "gs-glitch" : ""}`}
                  style={on ? { zIndex: 2, filter: filter || undefined, opacity: look.opacity, ["--gs-glitch" as string]: look.glitch } : { zIndex: 1, opacity: 0, pointerEvents: "none" }}
                  onPlay={() => { if (idx !== activeRef.current) return; setPlaying(true); playIntent.current = true; }}
                  onPause={(e) => { if (idx !== activeRef.current) return; setPlaying(false); if (!e.currentTarget.ended) playIntent.current = false; }}
                  onLoadedMetadata={(e) => { if (idx === activeRef.current) setDuration(e.currentTarget.duration || 0); }}
                  onTimeUpdate={(e) => { if (idx !== activeRef.current || pendingCut.current) return; setCurrent(e.currentTarget.currentTime); if (!timelineMode) onTimeRef.current(e.currentTarget.currentTime, playIntent.current); }}
                  onEnded={() => { if (idx === activeRef.current && !pendingCut.current) onEnded(); }}
                  onClick={toggle}
                />
              );
            })}
          </div>
          {src || hasLayers ? null : (
            <div data-testid="preview-empty" className="flex h-full w-full flex-col items-center justify-center gap-1 text-center">
              <span className="text-[12.5px] text-gs-muted">Nothing to preview</span>
              <span className="text-[11px] text-gs-faint">Select media in the library or a clip on the timeline</span>
            </div>
          )}
          {look.glow > 0 && src && (
            <div data-testid="preview-glow-layer" className="pointer-events-none absolute inset-0 mix-blend-screen" style={{ opacity: 0.45 * look.glow, background: "radial-gradient(ellipse at center, rgba(255,244,214,0.55), rgba(255,244,214,0) 70%)" }} />
          )}
          {look.glitch > 0 && src && <div data-testid="preview-glitch-scan" className="gs-glitch-scan pointer-events-none absolute inset-0" style={{ ["--gs-glitch" as string]: look.glitch }} />}
          {timelineMode && overlayKinds && overlayKinds.length > 0 && <OverlayPool kinds={overlayKinds} overlays={look.overlays} />}
          {preloadSrc && preloadSrc !== src && <video data-testid="preview-preload" src={preloadSrc} preload="auto" muted playsInline className="hidden" />}
          {look.texts.map((t) => (
            <div key={t.id} data-testid="preview-text-overlay" className="pointer-events-none absolute px-[4%] font-semibold leading-tight tracking-wide"
              style={{ ...textBox(t.position), color: t.color, opacity: t.opacity, fontFamily: "'Copilot Title', sans-serif", fontSize: Math.max(8, t.fontSize * frameScale), textShadow: "0 2px 8px rgba(0,0,0,0.55)", transition: "opacity 180ms ease-in-out" }}>
              {t.text}
            </div>
          ))}
          {look.reversed && src && (
            <span data-testid="preview-reversed-badge" className="absolute left-2 top-2 rounded-[3px] bg-black/60 px-1.5 py-[1px] text-[10px] text-gs-warn">Reversed · rendered at export</span>
          )}
        </div>
      </div>
      <div className="shrink-0 border-t border-gs-line px-3 pt-2">
        <input
          data-testid="preview-seek-bar"
          type="range"
          min={0}
          max={Math.max(1, mode === "timeline" ? programMs : duration * 1000)}
          step={10}
          value={mode === "timeline" ? playheadMs : current * 1000}
          disabled={mode === "timeline" ? programMs <= 0 : !src}
          onChange={(e) => {
            const ms = Number(e.target.value);
            if (mode === "timeline") onProgramSeek(ms);
            else if (video.current) video.current.currentTime = ms / 1000;
          }}
          className="h-1 w-full cursor-pointer accent-[#B7C7B0] disabled:cursor-not-allowed disabled:opacity-40"
        />
      </div>
      <div className="flex h-10 shrink-0 items-center gap-1 px-3">
        <span data-testid="preview-timecode" className="w-[96px] font-mono text-[12px] text-gs-sage">{timecode(mode === "timeline" ? playheadMs : current * 1000, fps)}</span>
        <div className="mx-auto flex items-center gap-0.5">
          <Tip label="Go to start"><button data-testid="preview-start-button" className="gs-icon-btn" disabled={!src && !timelineMode} onClick={() => { if (timelineMode) { video.current?.pause(); onProgramSeek(0); } else if (video.current) video.current.currentTime = 0; }}><ChevronFirst size={15} /></button></Tip>
          <Tip label="Previous frame"><button data-testid="preview-prev-frame-button" className="gs-icon-btn" disabled={!src && !timelineMode} onClick={() => step(-1)}><StepBack size={14} /></button></Tip>
          <Tip label="Play / pause (Space)">
            <button data-testid="preview-play-button" className="gs-icon-btn mx-1 h-8 w-8 border border-gs-line bg-gs-raised" disabled={!src && !(timelineMode && programMs > 0)} onClick={toggle} data-playing={playing || !!gapPlaying}>
              {playing || gapPlaying ? <Pause size={14} /> : <Play size={14} className="translate-x-[1px]" />}
            </button>
          </Tip>
          <Tip label="Next frame"><button data-testid="preview-next-frame-button" className="gs-icon-btn" disabled={!src && !timelineMode} onClick={() => step(1)}><StepForward size={14} /></button></Tip>
          <Tip label={muted ? "Unmute" : "Mute"}><button data-testid="preview-mute-button" className="gs-icon-btn" disabled={!src} onClick={() => { setMuted(!muted); onMutedChange?.(!muted); }}>{muted ? <VolumeX size={14} /> : <Volume2 size={14} />}</button></Tip>
        </div>
        <span data-testid="preview-duration" className="w-[96px] text-right font-mono text-[12px] text-gs-faint">{timecode(mode === "timeline" ? programMs : duration * 1000, fps)}</span>
      </div>
    </div>
  );
});

export default PreviewMonitor;
