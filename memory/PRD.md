# PRD — AI Video Editing Copilot

## Original problem statement (summary)
Foundation of a professional AI-powered desktop video editing web app. Tech mandated: React + TypeScript frontend, Java Spring Boot backend, PostgreSQL, REST (WebSocket where required). No Python app code. Graphite Studio design system (charcoal palette, sage accent, muted teal clips, 4–8px radii, dense pro layout). Milestone 1: dashboard, pro editor interface (sidebar, media library, preview, multi-track timeline, AI assistant panel, effects placeholder, inspector placeholder, toolbar Save/Undo/Redo/Export), Spring Boot backend with project controller/service/repository, PostgreSQL config, health endpoint, env config, error handling, DB model for users/projects/videos/tracks/clips/commands/effects/versions. No fake AI or rendering.

User choices: sign-in now (email + password), real video upload & preview.

## Architecture
- backend/: Spring Boot 3.5.3, Java 21, Spring Security (BCrypt + JWT, stateless), JPA/Hibernate, Flyway V1 schema, PostgreSQL 16.9; local-disk StorageService; signed short-lived stream tokens; HTTP Range streaming.
- frontend/: React 19 + TypeScript (CRA/craco), Tailwind, react-resizable-panels, Radix primitives, sonner; IBM Plex Sans/Mono.
- Preview env: supervisor runs backend/server.py boot hook → scripts/start-backend.sh (PostgreSQL + jar) using Tomcat inherited socket on :8001. Tools in /root/tools (JDK, Maven, PostgreSQL), data in /root/app-data.

## Implemented (2026-12-06)
- Auth: register/login/me, lockout after 5 failures.
- Dashboard: project list, filter, new project dialog (presets, fps), delete, live system status panel.
- Editor: toolbar (Save → version snapshot; Undo/Redo/Export disabled + labelled), media library (upload w/ progress, thumbnails, delete, drag), effects catalog (planned), preview monitor (play/pause, frame step, timecode, source/program modes), multi-track timeline (ruler, zoom, playhead seek, clips, DnD, mute/lock, Delete key), inspector (sequence/source/clip details, planned transform), AI copilot panel (commands stored as RECEIVED, engine "Not connected").
- Testing: iteration_1 — backend 10/10, frontend all flows pass. Fixed afterwards: media delete on locked track → 409; project delete with media → was 500, now 204.

## Milestone 2 (2026-12-06)
- AI commands: gpt-5.4 through Emergent LLM proxy (raw HTTP from Java, JSON mode) → add_fire_overlay / set_fire_opacity; others UNSUPPORTED. Fire = built-in FFmpeg-generated loop (/root/app-data/assets/fire.mp4, auto-regenerated if missing), luma-keyed screen blend.
- Export: FFmpeg 7.0.2 static (/root/tools/ffmpeg), RenderPlan builds one filter graph; async job pool; progress via -progress pipe → DB + WebSocket /api/ws/events; signed download.
- Clip drag/move/trim with snapping (PATCH clip; overlap → 409).
- Undo/redo: timeline_operations table with before/after JSONB snapshots (tracks, clips, effects).

## Step 2 — functional workspace (2026-12-06)
- 7 tracks: T1 Text & Captions, V3 Effects & Overlays, V2 Secondary Video, V1 Main Video, A1 Original Audio, A2 Background Music, A3 Sound Effects (V4 migration upgrades old projects).
- Upload: extension whitelist (mp4/m4v/mov/webm + audio), 1 GB limit, server-side ffprobe (duration/size/codec), thumbnails, status rows (uploading/processing/failed).
- Preview: seek bar, program playback across clips (auto-advance), synced playhead.
- Timeline: cross-track drag (compatible tracks), split at playhead (S / razor), delete, trim, move, undo/redo; PUT timeline state, POST split.
- Command editor (pre-Step-2 request): merge/append/remove/move/trim/split/delete_range/close_gaps/reorder/duplicate/set_track/fire ops — atomic, undoable.

## Contributor 1 — AI editing commands + effects (2026-12-06)
- Propose → approve workflow (commands API + approve/reject), structured EditOperation DTOs, dry-run validation, clarification questions, rule-based fallback, model picker (Claude Opus 5.5 default, Sonnet 5.5, GPT 6 Luna, Rules).
- 21 operations (clip edits, effects, transitions, text, audio); follow-ups use selected clip + previous command targets.
- Effects library with Add buttons; Inspector controls (speed, volume, reverse, colour, effect opacity/intensity/position, text). Smoke asset generated like fire.
- Preview: CSS filters, glitch animation, fire/smoke overlays with position, titles, fades, playbackRate, clip volume, synced background audio (AudioBed).
- Tests: iteration_4 — backend 36/37 (rules clarify fixed after), frontend all flows; CORS now allows *.preview.emergentagent.com.

## Step 4+5 — Effects optimisation + FFmpeg export (2026-12-06)
- Preview: continuous playback across cuts (rAF boundary + onEnded, next-clip preload, gap playback, end-frame hold, restart at end); pooled 480p fire/smoke loops; compositor-only glitch with bursts; memoized timeline clips/panels.
- Export (RenderPlan): trims/splits/order/gaps, speed, volume/mute, fades, true dissolve, text titles, glitch, B&W, blur, colour, fire/smoke, music fades. Not rendered: glow, reverse. A/V sync verified (15 ms max offset) by tests/export_render_test.py.
- Export dialog: inline preview player, download, coverage note, shimmer progress. Live "Playing" badge, playhead glow.
- Known: WebSocket push 403 through public ingress (polling fallback works).

## True dissolve, exported titles, and timeline smoothing (2026-12-06)
- Cross dissolve now blends the incoming clip over an opaque held frame from the outgoing clip in both preview and FFmpeg output; normalized midpoint verification produced RGB (125, 0, 125) for red→blue, with no black dip.
- Text clips export through FFmpeg/libass using a bundled DejaVu Sans Bold font. Font, colour, opacity, size, timing, and top/center/bottom/lower-third positions share the preview geometry contract; measured exported title bounds now match preview bounds.
- Fire/smoke preview players remain mounted through a 220 ms fade-out and use soft entrance/exit envelopes; title and filter opacity transitions are smoothed. Overlay exit was browser-verified visible from opacity 0.61 down to 0 before hiding.
- Program playback reports media time through a frame clock; the timeline playhead uses compositor transforms and short interpolation instead of layout-changing `left` updates.
- Shared title font is served cacheably from `/api/assets/title-font`; export coverage UI now accurately lists true dissolve and titles.
- Verification: Maven package PASS; TypeScript PASS; `backend/tests/test_transition_titles.py` + export API regression 11/11 PASS; legacy render/effects test PASS with 15 ms max A/V offset; no mocked APIs.
- Main files: `backend/.../render/{AssTitleFile,FfmpegService,ExportController,ExportService,RenderPlan}.java`, `backend/src/main/resources/fonts/DejaVuSans-Bold.ttf`, `frontend/src/{App.tsx,index.css,lib/api.ts}`, `frontend/src/components/editor/{PreviewMonitor,Timeline,programLook,ExportDialog}.tsx`, and render/UI regression tests.

## Backlog
- P0: more AI-driven effects (glitch transition, cinematic grade, glowing text), razor/split tool.
- P1: server-side ffprobe metadata/thumbnails, export presets, cancel export, cross-track clip dragging.
- P2: moving-motion dissolve handles (current true dissolve holds the outgoing final frame), version restore/compare, object storage backend, account settings, collaboration.

## Export / preview / audio fixes (2026-12-07)
- Export: FfmpegService resolves an FFmpeg build that has the `ass` (libass) filter (configured path first, then PATH/usr/bin fallbacks) and logs the executable; ExportService refuses title exports with a clear 503 if none has it. Video clip overlays use `eof_action=repeat` (a stream a few ms shorter than its slot no longer leaves one black frame at a cut). FFmpeg command is logged per job.
- Preview: PreviewMonitor uses two stacked players (next clip parked on its first frame, swapped at the cut); time reports suppressed while a cut is pending; dissolve backdrop stays preloaded and is shown only during the dissolve; stream URLs reused for 30 min so players never reload mid-clip.
- Audio: AudioBed keeps every audio-track clip loaded, plays only inside its range, honours track mute, preview mute button, clip volume, fades; re-syncs on seek/pause/resume.
- Regression: tests/regression_export_preview_audio.py (1080p60 export: title, cut, dissolve, final fade, audible AAC to the end).
