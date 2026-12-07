import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { Link, useParams } from "react-router-dom";
import { toast } from "sonner";
import AssistantPanel from "@/components/editor/AssistantPanel";
import AudioBed from "@/components/editor/AudioBed";
import ContentAssistantPanel from "@/components/editor/ContentAssistantPanel";
import { programLook } from "@/components/editor/programLook";
import TranscriptPanel from "@/components/editor/TranscriptPanel";
import EditorToolbar from "@/components/editor/EditorToolbar";
import ExportDialog from "@/components/editor/ExportDialog";
import EffectsPanel from "@/components/editor/EffectsPanel";
import Inspector from "@/components/editor/Inspector";
import MediaPanel from "@/components/editor/MediaPanel";
import PreviewMonitor, { PreviewHandle } from "@/components/editor/PreviewMonitor";
import Timeline, { acceptsMedia } from "@/components/editor/Timeline";
import { useEditorData } from "@/components/editor/useEditorData";
import { LAST_PROJECT_KEY } from "@/components/layout/AppShell";
import type { Clip, EditOperation, Media } from "@/lib/types";

/** Stable function identity that always calls the latest closure (lets memoized panels skip playhead re-renders). */
function useStable<T extends (...args: any[]) => any>(fn: T): T {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback(((...args: Parameters<T>) => ref.current(...args)) as T, []);
}


interface PreviewState {
  mediaId: string | null;
  mode: "source" | "timeline" | null;
  offsetMs: number;
  clipStartMs: number;
  sourceInMs: number;
  speed: number;
  title: string | null;
  endMs: number;
  /** End-of-timeline still frame: the monitor is paused on the last frame and ignores time updates. */
  hold?: boolean;
  seek: { sec: number; nonce: number; play?: boolean; pause?: boolean } | null;
}

function PanelHeader({ tabs, active, onChange }: { tabs: { id: string; label: string }[]; active: string; onChange: (id: string) => void }) {
  return (
    <div className="flex h-[31px] shrink-0 items-end gap-1 border-b border-gs-line px-2">
      {tabs.map((t) => (
        <button key={t.id} data-testid={`panel-tab-${t.id}`} className="gs-tab" data-active={active === t.id} onClick={() => onChange(t.id)}>{t.label}</button>
      ))}
    </div>
  );
}

const Handle = ({ dir }: { dir: "h" | "v" }) => <PanelResizeHandle className={`gs-resize-handle ${dir === "h" ? "w-[3px]" : "h-[3px]"}`} />;

export default function Editor() {
  const { projectId = "" } = useParams();
  const data = useEditorData(projectId);
  const { project, media, timeline, commands, versions, uploads } = data;
  const [leftTab, setLeftTab] = useState("media");
  const [assistantTab, setAssistantTab] = useState("copilot");
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [selectedMedia, setSelectedMedia] = useState<Media | null>(null);
  const [playheadMs, setPlayheadMs] = useState(0);
  const [preview, setPreview] = useState<PreviewState>({ mediaId: null, mode: null, offsetMs: 0, clipStartMs: 0, sourceInMs: 0, speed: 1, title: null, endMs: 0, seek: null });
  const [programPlaying, setProgramPlaying] = useState(false);
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const previewRef = useRef<PreviewHandle>(null);

  useEffect(() => { localStorage.setItem(LAST_PROJECT_KEY, projectId); }, [projectId]);

  // Resolved stream URLs: lets a cut switch the <video> src in the same render as the seek (no stale-frame flash).
  const resolvedSrc = useRef(new Map<string, string>());
  const resolvedAt = useRef(new Map<string, number>());
  // A media's URL is reused (tokens last 2 h) so every consumer shares one URL and a player never reloads mid-clip.
  const resolve = useCallback((mediaId: string) => {
    const cached = resolvedSrc.current.get(mediaId);
    if (cached && Date.now() - (resolvedAt.current.get(mediaId) ?? 0) < 30 * 60_000) return Promise.resolve(cached);
    return data.streamUrl(mediaId).then((s) => { resolvedSrc.current.set(mediaId, s.url); resolvedAt.current.set(mediaId, Date.now()); return s.url; });
  }, [data.streamUrl]);
  useEffect(() => {
    if (!preview.mediaId) { setPreviewSrc(null); return; }
    let alive = true;
    resolve(preview.mediaId).then((u) => alive && setPreviewSrc(u)).catch(() => alive && setPreviewSrc(null));
    return () => { alive = false; };
  }, [preview.mediaId, resolve]);
  const programSrc = preview.mediaId ? resolvedSrc.current.get(preview.mediaId) ?? previewSrc : null;

  const visualClips = useMemo(() => (timeline ? timeline.tracks.filter((t) => (t.type === "VIDEO" || t.type === "OVERLAY") && !t.muted)
    .flatMap((t) => t.clips).filter((c) => c.videoId).sort((a, b) => a.startMs - b.startMs) : []), [timeline]);
  const programClip = useMemo(() => {
    if (!timeline) return null;
    return timeline.tracks.filter((t) => (t.type === "VIDEO" || t.type === "OVERLAY") && !t.muted).flatMap((t) => t.clips)
      .find((c) => c.videoId && playheadMs >= c.startMs && playheadMs < c.startMs + c.durationMs) ?? null;
  }, [timeline, playheadMs]);
  const look = useMemo(() => (timeline ? programLook(timeline, playheadMs, programClip) : null), [timeline, playheadMs, programClip]);
  // Next clip after the current cut: its player is parked on the first frame before playback reaches it.
  const nextClip = useMemo(() => (preview.mode === "timeline" && preview.endMs > 0
    ? visualClips.find((c) => c.startMs >= preview.endMs - 40 && c.startMs <= preview.endMs + 40) ?? null : null), [visualClips, preview.mode, preview.endMs]);
  // The outgoing clip's final frame stays loaded under a dissolve before it starts, and is shown only while it runs.
  const dissolveFrom = useMemo(() => {
    for (const c of [programClip, nextClip]) {
      const e = c?.effects.find((fx) => fx.type === "transition.dissolve");
      const durationMs = Number(e?.params.duration ?? 0) * 1000;
      if (!c || !e || !durationMs) continue;
      const from = visualClips.find((v) => v.id === e.params.fromClipId);
      if (!from?.videoId) continue;
      return { clip: from, active: c === programClip && playheadMs < c.startMs + durationMs };
    }
    return null;
  }, [programClip, nextClip, playheadMs, visualClips]);
  const [dissolveSrc, setDissolveSrc] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    if (!dissolveFrom?.clip.videoId) { setDissolveSrc(null); return; }
    const cached = resolvedSrc.current.get(dissolveFrom.clip.videoId);
    if (cached) { setDissolveSrc(cached); return; }
    resolve(dissolveFrom.clip.videoId).then((url) => alive && setDissolveSrc(url)).catch(() => alive && setDissolveSrc(null));
    return () => { alive = false; };
  }, [dissolveFrom?.clip.videoId, resolve]);
  const dissolveBackdrop = dissolveFrom && dissolveSrc ? {
    src: dissolveSrc,
    sec: (dissolveFrom.clip.sourceInMs + Math.max(0, dissolveFrom.clip.durationMs - 40) * (dissolveFrom.clip.speed || 1)) / 1000,
    active: dissolveFrom.active,
  } : null;
  const [previewMuted, setPreviewMuted] = useState(false);
  const audioClips = useMemo(() => (timeline ? timeline.tracks.filter((t) => t.type === "AUDIO" && !t.muted).flatMap((t) => t.clips)
    .filter((c) => c.videoId) : []), [timeline]);

  const selectedClip = useMemo(
    () => timeline?.tracks.flatMap((t) => t.clips).find((c) => c.id === selectedClipId) ?? null,
    [timeline, selectedClipId],
  );
  const clipTrack = useMemo(
    () => (selectedClip && timeline ? timeline.tracks.find((t) => t.id === selectedClip.trackId) ?? null : null),
    [selectedClip, timeline],
  );

  const loadTimelineAt = useCallback((ms: number, play = false) => {
    setPlayheadMs(ms);
    if (!timeline) return;
    const hit = timeline.tracks
      .filter((t) => (t.type === "VIDEO" || t.type === "OVERLAY") && !t.muted)
      .flatMap((t) => t.clips)
      .find((c) => c.videoId && ms >= c.startMs && ms < c.startMs + c.durationMs);
    if (!hit || !hit.videoId) {
      // End of timeline: hold the last frame of the latest-ending video clip instead of showing an empty gap.
      const last = ms >= timeline.durationMs - 1 ? timeline.tracks.filter((t) => (t.type === "VIDEO" || t.type === "OVERLAY") && !t.muted)
        .flatMap((t) => t.clips).filter((c) => c.videoId).sort((a, b) => (b.startMs + b.durationMs) - (a.startMs + a.durationMs))[0] : undefined;
      if (last?.videoId) {
        setGapPlaying(false);
        const endMs = last.startMs + last.durationMs;
        setPlayheadMs(Math.max(endMs, ms));
        setPreview({ mediaId: last.videoId, mode: "timeline", offsetMs: last.startMs - last.sourceInMs, clipStartMs: last.startMs, sourceInMs: last.sourceInMs,
          speed: last.speed || 1, title: `End · ${last.videoName}`, endMs: endMs + 1, hold: true,
          seek: { sec: (last.sourceInMs + Math.max(0, last.durationMs - 40) * (last.speed || 1)) / 1000, nonce: Date.now(), play: false, pause: true } });
        return;
      }
      setGapPlaying(play && ms < timeline.durationMs);
      setPreview({ mediaId: null, mode: "timeline", offsetMs: ms, clipStartMs: ms, sourceInMs: 0, speed: 1, title: "Gap — no clip at playhead", endMs: 0, seek: null });
      return;
    }
    setGapPlaying(false);
    const offsetMs = hit.startMs - hit.sourceInMs;
    setPreview({ mediaId: hit.videoId, mode: "timeline", offsetMs, clipStartMs: hit.startMs, sourceInMs: hit.sourceInMs, speed: hit.speed || 1,
      title: hit.videoName + (hit.speed !== 1 ? ` · ${hit.speed}×` : ""), endMs: hit.startMs + hit.durationMs,
      seek: { sec: (hit.sourceInMs + (ms - hit.startMs) * (hit.speed || 1)) / 1000, nonce: Date.now(), play } });
  }, [timeline]);

  // Re-sync the program monitor when an edit changes the clip under the playhead (speed, trim, move, delete).
  useEffect(() => {
    if (!timeline || preview.mode !== "timeline") return;
    const c = programClip;
    const stale = c ? c.videoId !== preview.mediaId || c.startMs !== preview.clipStartMs || c.sourceInMs !== preview.sourceInMs
      || (c.speed || 1) !== preview.speed || c.startMs + c.durationMs !== preview.endMs : preview.mediaId != null;
    if (stale) loadTimelineAt(playheadMs, programPlaying);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeline]);

  const overlayKinds = useMemo(() => Array.from(new Set((timeline?.tracks ?? []).flatMap((t) => t.clips)
    .map((c) => c.effectType).filter((t): t is string => t === "overlay.fire" || t === "overlay.smoke").map((t) => t.split(".")[1]))), [timeline]);

  const [preloadSrc, setPreloadSrc] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    if (nextClip?.videoId) resolve(nextClip.videoId).then((u) => alive && setPreloadSrc(u)).catch(() => {});
    else setPreloadSrc(null);
    return () => { alive = false; };
  }, [nextClip, resolve]);
  const boundarySec = preview.mode === "timeline" && preview.mediaId
    ? (preview.sourceInMs + (preview.endMs - preview.clipStartMs) * preview.speed) / 1000 : null;
  const onBoundary = useCallback(() => { if (!preview.hold) loadTimelineAt(preview.endMs, true); }, [loadTimelineAt, preview.endMs, preview.hold]);

  // Gaps play as black at real-time speed and continue into the next clip.
  const [gapPlaying, setGapPlaying] = useState(false);
  useEffect(() => {
    if (!gapPlaying || !timeline) return;
    let last = performance.now();
    const id = window.setInterval(() => {
      const now = performance.now();
      const dt = now - last;
      last = now;
      setPlayheadMs((ms) => {
        const next = ms + dt;
        const upcoming = visualClips.find((c) => c.startMs + c.durationMs > ms);
        if (upcoming && next >= upcoming.startMs) { setGapPlaying(false); window.setTimeout(() => loadTimelineAt(upcoming.startMs, true), 0); return upcoming.startMs; }
        if (next >= timeline.durationMs) { setGapPlaying(false); window.setTimeout(() => loadTimelineAt(timeline.durationMs), 0); return timeline.durationMs; }
        return next;
      });
    }, 50);
    return () => window.clearInterval(id);
  }, [gapPlaying, timeline, visualClips, loadTimelineAt]);

  const startedRef = useRef(false);
  useEffect(() => {
    if (timeline && !startedRef.current) { startedRef.current = true; loadTimelineAt(0); }
  }, [timeline, loadTimelineAt]);

  const playFromGap = () => {
    if (!timeline) return;
    if (gapPlaying) { setGapPlaying(false); return; }
    if (preview.hold || playheadMs >= timeline.durationMs - 50) { loadTimelineAt(0, true); return; }
    setGapPlaying(true);
  };

  const selectMedia = (m: Media) => {
    setSelectedMedia(m);
    setSelectedClipId(null);
    setPreview({ mediaId: m.id, mode: "source", offsetMs: 0, clipStartMs: 0, sourceInMs: 0, speed: 1, title: m.originalFilename, endMs: 0, seek: { sec: 0, nonce: Date.now() } });
  };

  const selectClip = (c: Clip | null) => {
    setSelectedClipId(c?.id ?? null);
    if (c) loadTimelineAt(playheadMs >= c.startMs && playheadMs < c.startMs + c.durationMs ? playheadMs : c.startMs);
  };

  const splitAtPlayhead = async () => {
    if (!timeline) return;
    const inside = (c: Clip) => playheadMs > c.startMs && playheadMs < c.startMs + c.durationMs;
    const targets = selectedClip ? (inside(selectedClip) ? [selectedClip] : [])
      : timeline.tracks.filter((t) => !t.locked).flatMap((t) => t.clips).filter(inside);
    if (!targets.length) { toast.error(selectedClip ? "Move the playhead inside the selected clip to split it" : "No clip under the playhead"); return; }
    for (const c of targets) await data.splitClip(c.id, playheadMs);
  };

  const addToTimeline = (m: Media) => {
    const track = timeline?.tracks.find((t) => t.name === (m.contentType.startsWith("audio/") ? "A1" : "V1"));
    if (track && acceptsMedia(track, m)) data.addClip(track.id, m.id);
  };

  const selectedLabel = selectedClip
    ? `${selectedClip.videoName ?? "Clip"} · ${clipTrack?.name ?? ""} ${(selectedClip.startMs / 1000).toFixed(1)}s` : null;

  const sendCommand = (text: string, model: string | null) => data.sendCommand(text, selectedClipId, model);
  const decideCommand = async (id: string, approve: boolean) => {
    const c = await data.decideCommand(id, approve);
    const first = c?.status === "APPLIED" ? c.targets.clips[0] : undefined;
    if (first) setSelectedClipId(first);
    return c;
  };
  const stableSend = useStable(sendCommand);
  const stableDecide = useStable(decideCommand);
  const stableSelectMedia = useStable((m: Media) => selectMedia(m));
  const stableSeekSource = useStable((m: Media, sec: number) => {
    setSelectedMedia(m);
    setSelectedClipId(null);
    setPreview({ mediaId: m.id, mode: "source", offsetMs: 0, clipStartMs: 0, sourceInMs: 0, speed: 1, title: m.originalFilename, endMs: 0, seek: { sec, nonce: Date.now(), play: true } });
  });
  const stableAddToTimeline = useStable((m: Media) => addToTimeline(m));
  const stableDeleteMedia = useStable((m: Media) => { if (selectedMedia?.id === m.id) setSelectedMedia(null); if (preview.mediaId === m.id) setPreview((p) => ({ ...p, mediaId: null })); data.deleteMedia(m); });
  const applyEdits = async (ops: EditOperation[], label?: string) => {
    const r = await data.applyEdits(ops, label);
    if (r?.clipTargets[0]) setSelectedClipId(r.clipTargets[0]);
    return r;
  };

  /** Effects library "Add": filters go on the selected video clip, overlays/text/adjustments at the playhead. */
  const addFromLibrary = (kind: string) => {
    const at = Math.round(playheadMs) / 1000;
    const mediaClip = selectedClip?.videoId ? selectedClip : null;
    const range = mediaClip ? { clip_id: mediaClip.id } : { start_sec: at, end_sec: at + 5 };
    if (kind === "text") { applyEdits([{ operation: "ADD_TEXT", text: "TITLE", start_sec: at, duration_sec: 3 }], "Add title"); return; }
    if (["fade_in", "fade_out", "cross_dissolve", "glitch_transition"].includes(kind)) {
      if (!mediaClip) { toast.error("Select a video clip on the timeline first"); return; }
      applyEdits([{ operation: "ADD_TRANSITION", transition: kind === "glitch_transition" ? "glitch" : kind, clip_id: mediaClip.id }], "Add transition");
      return;
    }
    if (kind === "fire" || kind === "smoke") {
      applyEdits([{ operation: "ADD_EFFECT", effect: kind, ...(mediaClip ? { start_sec: mediaClip.startMs / 1000, end_sec: (mediaClip.startMs + mediaClip.durationMs) / 1000 } : range) }], `Add ${kind}`);
      return;
    }
    applyEdits([{ operation: "ADD_EFFECT", effect: kind, ...range }], `Add ${kind}`);
  };

  const save = useCallback(async () => {
    setSaving(true);
    await data.saveVersion();
    setSaving(false);
  }, [data]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (["INPUT", "TEXTAREA", "SELECT"].includes(tag)) return;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && key === "s") { e.preventDefault(); save(); }
      else if (mod && ((key === "z" && e.shiftKey) || key === "y")) { e.preventDefault(); if (data.history.canRedo) data.redo(); }
      else if (mod && key === "z") { e.preventDefault(); if (data.history.canUndo) data.undo(); }
      else if (!mod && key === "s") { e.preventDefault(); splitAtPlayhead(); }
      else if (e.code === "Space") { e.preventDefault(); previewRef.current?.toggle(); }
      else if ((e.key === "Delete" || e.key === "Backspace") && selectedClip) { e.preventDefault(); data.deleteClip(selectedClip.id); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [save, selectedClip, data]);

  if (data.notFound) {
    return (
      <div data-testid="editor-not-found" className="flex h-full flex-col items-center justify-center gap-2">
        <span className="text-[13px] text-gs-text">Project not found</span>
        <Link to="/" className="text-[12px] text-gs-sage hover:underline">Back to projects</Link>
      </div>
    );
  }
  if (!project || !timeline) return <div className="gs-boot" data-testid="editor-loading">Loading project…</div>;

  return (
    <div data-testid="editor-page" className="flex h-full flex-col">
      <EditorToolbar
        project={project}
        latestVersion={versions[0]}
        saving={saving}
        history={data.history}
        activeExport={data.exports.find((j) => j.status === "QUEUED" || j.status === "RUNNING")}
        onSave={save}
        onUndo={data.undo}
        onRedo={data.redo}
        onExport={() => setExportOpen(true)}
      />
      <AudioBed clips={audioClips} muted={previewMuted} playheadMs={playheadMs} playing={(programPlaying || gapPlaying) && preview.mode === "timeline"} streamUrl={data.streamUrl} />
      <ExportDialog open={exportOpen} onOpenChange={setExportOpen} project={project} timelineMs={timeline.durationMs} jobs={data.exports} live={data.socketOpen} onStart={data.startExport} />
      <PanelGroup direction="vertical" className="min-h-0 flex-1">
        <Panel defaultSize={68} minSize={38}>
          <PanelGroup direction="horizontal">
            <Panel defaultSize={21} minSize={14} className="flex flex-col bg-gs-panel">
              <PanelHeader tabs={[{ id: "media", label: "Media" }, { id: "effects", label: "Effects" }, { id: "transcript", label: "Transcript" }]} active={leftTab} onChange={setLeftTab} />
              <div className="min-h-0 flex-1">
                {leftTab === "media" ? (
                  <MediaPanel
                    media={media}
                    uploads={uploads}
                    selectedId={selectedMedia?.id ?? null}
                    streamUrl={data.streamUrl}
                    onSelect={stableSelectMedia}
                    onUpload={data.uploadFiles}
                    onDismissUpload={data.dismissUpload}
                    onAddToTimeline={stableAddToTimeline}
                    onDelete={stableDeleteMedia}
                  />
                ) : leftTab === "effects" ? <EffectsPanel onAdd={addFromLibrary} targetLabel={selectedClip?.videoId ? selectedClip.videoName : null} />
                  : <TranscriptPanel projectId={projectId} media={media} selected={selectedMedia} onSelectMedia={stableSelectMedia} onSeek={stableSeekSource} />}
              </div>
            </Panel>
            <Handle dir="h" />
            <Panel defaultSize={53} minSize={30}>
              <PreviewMonitor
                ref={previewRef}
                src={programSrc}
                title={preview.title}
                mode={preview.mode}
                aspect={project.width / project.height}
                programMs={timeline.durationMs}
                playheadMs={playheadMs}
                onProgramSeek={(ms) => loadTimelineAt(ms)}
                onPlayGap={playFromGap}
                fps={project.frameRate}
                seek={preview.seek}
                offsetMs={preview.offsetMs}
                look={look}
                onPlayingChange={setProgramPlaying}
                boundarySec={boundarySec}
                onBoundary={onBoundary}
                preloadSrc={preloadSrc}
                preloadSec={nextClip ? nextClip.sourceInMs / 1000 : null}
                onMutedChange={setPreviewMuted}
                overlayKinds={overlayKinds}
                gapPlaying={gapPlaying}
                atEnd={!!preview.hold}
                dissolveBackdrop={dissolveBackdrop}
                onTime={(sec, playing) => {
                  if (preview.mode !== "timeline" || !preview.mediaId || preview.hold) return;
                  const ms = preview.clipStartMs + (sec * 1000 - preview.sourceInMs) / preview.speed;
                  if (ms >= preview.endMs - 15) loadTimelineAt(preview.endMs, playing);
                  else setPlayheadMs(ms);
                }}
              />
            </Panel>
            <Handle dir="h" />
            <Panel defaultSize={26} minSize={18}>
              <PanelGroup direction="vertical">
                <Panel defaultSize={48} minSize={28} className="flex flex-col bg-gs-panel">
                  <PanelHeader tabs={[{ id: "inspector", label: "Inspector" }]} active="inspector" onChange={() => {}} />
                  <div className="min-h-0 flex-1">
                    <Inspector project={project} clip={selectedClip} track={clipTrack} media={selectedMedia} durationMs={timeline.durationMs} onDeleteClip={data.deleteClip} onEdit={applyEdits} />
                  </div>
                </Panel>
                <Handle dir="v" />
                <Panel defaultSize={52} minSize={25} className="flex flex-col bg-gs-panel">
                  <PanelHeader tabs={[{ id: "copilot", label: "AI Copilot" }, { id: "content", label: "Content" }]} active={assistantTab} onChange={setAssistantTab} />
                  <div className="min-h-0 flex-1">
                    <div className={assistantTab === "copilot" ? "h-full" : "hidden"}>
                      <AssistantPanel projectId={projectId} commands={commands} selectedLabel={selectedLabel} onSend={stableSend} onDecide={stableDecide} />
                    </div>
                    <div className={assistantTab === "content" ? "h-full" : "hidden"}>
                      <ContentAssistantPanel projectId={projectId} initialTopic={project.description?.trim() || project.name} />
                    </div>
                  </div>
                </Panel>
              </PanelGroup>
            </Panel>
          </PanelGroup>
        </Panel>
        <Handle dir="v" />
        <Panel defaultSize={32} minSize={22}>
          <Timeline
            timeline={timeline}
            media={media}
            fps={project.frameRate}
            playheadMs={playheadMs}
            selectedClipId={selectedClip?.id ?? null}
            onSeek={loadTimelineAt}
            onSelectClip={selectClip}
            onDropMedia={(trackId, mediaId, startMs) => data.addClip(trackId, mediaId, startMs)}
            onUpdateTrack={data.updateTrack}
            onUpdateClip={data.updateClip}
            onSplit={splitAtPlayhead}
            onDeleteSelected={() => selectedClip && data.deleteClip(selectedClip.id)}
            playing={programPlaying || gapPlaying}
          />
        </Panel>
      </PanelGroup>
    </div>
  );
}
