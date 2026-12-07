package com.copilot.video.render;

import com.copilot.video.timeline.EffectNames;
import com.copilot.video.timeline.TimelineDtos.ClipResponse;
import com.copilot.video.timeline.TimelineDtos.EffectView;
import com.copilot.video.timeline.TimelineDtos.TimelineResponse;
import com.copilot.video.timeline.TimelineDtos.TrackResponse;
import com.copilot.video.timeline.TrackType;
import com.fasterxml.jackson.databind.JsonNode;

import java.nio.file.Path;
import java.util.*;
import java.util.function.Function;
import java.util.function.Predicate;

/**
 * Turns the timeline (source of truth) into one FFmpeg command: black base, video layers bottom-up with per-clip
 * trim / speed / filters / fades, fire & smoke overlays, timed adjustment layers, and a mixed, time-aligned audio bed.
 *
 * Video keeps the sub-frame seek offset (setpts=PTS/speed, not PTS-STARTPTS) so cuts stay frame-accurate with the audio.
 * Rendered: trims, splits, order, gaps, speed (video + atempo audio), clip volume, muted tracks, fade in/out,
 * cross dissolve (incoming clip over a held outgoing frame), glitch (clip, V3 range, transition),
 * black-and-white, blur, brightness/contrast/saturation, fire and smoke overlays with opacity + position, audio fades.
 * Titles are rendered through libass with the same bundled font and layout contract as the preview.
 * Clip overlays repeat their last frame to the clip's declared end, so a video stream a few ms shorter than its timeline slot never flashes black at a cut.
 * Not rendered (ignored): glow, reverse.
 */
public final class RenderPlan {
    private RenderPlan() {}

    public record Source(Path path, boolean hasAudio) {}

    /** Glitch bursts follow the preview cycle (1.8 s loop, burst between 62 % and 89 %). */
    private static final String BURST = "between(mod(t,1.8),1.12,1.6)";

    public static List<String> build(String ffmpeg, TimelineResponse tl, int width, int height, double fps,
                                     Function<UUID, Source> sources, Map<String, Path> overlayAssets,
                                     Path titleFile, Path fontsDir, Path output) {
        long durMs = Math.max(1000, tl.durationMs());
        String d = sec(durMs);
        String size = width + "x" + height;
        List<String> args = new ArrayList<>(List.of(ffmpeg, "-y", "-hide_banner", "-nostats", "-progress", "pipe:1",
                "-f", "lavfi", "-i", "color=c=black:s=" + size + ":r=" + fps + ":d=" + d));
        StringBuilder fg = new StringBuilder();
        List<String> audio = new ArrayList<>();
        String cur = "0:v";
        int input = 1;
        int layer = 0;

        List<TrackResponse> visual = new ArrayList<>(tl.tracks().stream()
                .filter(t -> (t.type() == TrackType.VIDEO || t.type() == TrackType.OVERLAY) && !t.muted()).toList());
        Collections.reverse(visual);
        Predicate<TrackResponse> audible = t -> !t.muted() && (t.type() == TrackType.AUDIO || t.type() == TrackType.VIDEO);
        Map<UUID, Double> dissolveOut = outgoingDissolves(tl);

        for (TrackResponse t : tl.tracks()) {
            if (t.type() != TrackType.AUDIO || !audible.test(t)) continue;
            for (ClipResponse c : t.clips()) {
                Source s = c.videoId() != null ? sources.apply(c.videoId()) : null;
                if (s == null || !s.hasAudio() || c.volume() <= 0) continue;
                addTrimmedInput(args, c, s.path());
                audio.add(audioChain(fg, input++, c, audio.size()));
            }
        }
        for (TrackResponse t : visual) {
            for (ClipResponse c : t.clips()) {
                String start = sec(c.startMs());
                String end = sec(c.startMs() + c.durationMs());
                if (c.videoId() == null) {
                    EffectView main = c.effects().isEmpty() ? null : c.effects().get(0);
                    if (main == null) continue;
                    Path asset = EffectNames.OVERLAYS.contains(main.type()) ? overlayAssets.get(main.type()) : null;
                    if (asset != null) {
                        // Luma-keyed looping overlay (screen-like), scaled into its box and shifted to the clip start.
                        double[] box = box(main.params(), width, height);
                        int bw = even(box[2]), bh = even(box[3]);
                        double op = main.params().path("opacity").asDouble(0.85);
                        args.addAll(List.of("-stream_loop", "-1", "-t", sec(c.durationMs()), "-i", asset.toString()));
                        String out = "l" + layer;
                        double soft = Math.min(0.18, c.durationMs() / 2000.0);
                        fg.append(String.format(Locale.ROOT, "[%d:v]scale=%d:%d,fps=%s,format=gbrp,split[fc%d][fa%d];[fa%d]extractplanes=r[fm%d];"
                                        + "[fc%d][fm%d]alphamerge,colorchannelmixer=aa=%.3f,fade=t=in:st=0:d=%s:alpha=1,fade=t=out:st=%s:d=%s:alpha=1,setpts=PTS-STARTPTS+%s/TB[v%d];",
                                input, bw, bh, fps, layer, layer, layer, layer, layer, layer, op, num(soft), num(c.durationMs() / 1000.0 - soft), num(soft), start, layer));
                        fg.append(String.format(Locale.ROOT, "[%s][v%d]overlay=x=%d:y=%d:eof_action=pass:enable='between(t,%s,%s)'[%s];",
                                cur, layer, Math.round(box[0]), Math.round(box[1]), start, end, out));
                        cur = out;
                        input++;
                        layer++;
                    } else if (EffectNames.FILTERS.contains(main.type())) {
                        // Timed adjustment layer on V3: filter everything below it within its range.
                        String f = filters(List.of(main), width, "between(t," + start + "," + end + ")", c.durationMs());
                        if (f.isEmpty()) continue;
                        String out = "l" + layer++;
                        fg.append("[").append(cur).append("]").append(f).append(",format=yuv420p[").append(out).append("];");
                        cur = out;
                    }
                    continue;
                }
                Source s = sources.apply(c.videoId());
                if (s == null) continue;
                addTrimmedInput(args, c, s.path());
                String out = "l" + layer;
                double dissolveTail = Math.min(dissolveOut.getOrDefault(c.id(), 0.0), c.durationMs() / 1000.0);
                StringBuilder chain = new StringBuilder(String.format(Locale.ROOT,
                        "[%d:v]setpts=PTS/%s,scale=%d:%d:force_original_aspect_ratio=decrease,pad=%d:%d:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=%s",
                        input, num(c.speed()), width, height, width, height, fps));
                String f = filters(c.effects(), width, null, c.durationMs());
                if (!f.isEmpty()) chain.append(',').append(f);
                chain.append(",format=yuva420p").append(fades(c));
                // Keep the held outgoing frame opaque. The incoming alpha fade then gives a normalized
                // (1-t)*outgoing + t*incoming blend instead of attenuating the outgoing contribution twice.
                if (dissolveTail > 0) chain.append(String.format(Locale.ROOT,
                        ",tpad=stop_mode=clone:stop_duration=%s", num(dissolveTail)));
                chain.append(String.format(Locale.ROOT, ",setpts=PTS+%s/TB[v%d];", start, layer));
                fg.append(chain);
                String renderEnd = dissolveTail > 0 ? sec(c.startMs() + c.durationMs() + Math.round(dissolveTail * 1000)) : end;
                fg.append(String.format(Locale.ROOT, "[%s][v%d]overlay=eof_action=repeat:enable='between(t,%s,%s)'[%s];", cur, layer, start, renderEnd, out));
                if (t.type() == TrackType.VIDEO && s.hasAudio() && c.volume() > 0) audio.add(audioChain(fg, input, c, audio.size()));
                cur = out;
                input++;
                layer++;
            }
        }
        if (titleFile != null) {
            String titled = "titles";
            fg.append("[").append(cur).append("]ass=filename='").append(filterPath(titleFile)).append("':fontsdir='")
                    .append(filterPath(fontsDir)).append("'[").append(titled).append("];");
            cur = titled;
        }
        fg.append("[").append(cur).append("]format=yuv420p[vout];");
        if (audio.isEmpty()) {
            args.addAll(List.of("-f", "lavfi", "-t", d, "-i", "anullsrc=r=48000:cl=stereo"));
            fg.append("[").append(input).append(":a]anull[aout]");
        } else {
            audio.forEach(a -> fg.append("[").append(a).append("]"));
            fg.append("amix=inputs=").append(audio.size()).append(":normalize=0:duration=longest,apad,atrim=0:").append(d).append("[aout]");
        }
        args.addAll(List.of("-filter_complex", fg.toString(), "-map", "[vout]", "-map", "[aout]",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-r", String.valueOf(fps),
                "-c:a", "aac", "-b:a", "192k", "-t", d, "-movflags", "+faststart", output.toString()));
        return args;
    }

    /** Video filters for a clip (or a V3 adjustment when {@code enable} is set). Times are clip-relative. */
    private static String filters(List<EffectView> fx, int width, String enable, long clipMs) {
        List<String> out = new ArrayList<>();
        String en = enable == null ? "" : ":enable='" + enable + "'";
        for (EffectView e : fx) {
            JsonNode p = e.params();
            double strength = p.path("opacity").asDouble(1.0);
            double i = p.path("intensity").asDouble(0.5) * strength;
            switch (e.type()) {
                case EffectNames.BW -> out.add("hue=s=0" + en);
                case EffectNames.BLUR -> { if (i > 0) out.add(String.format(Locale.ROOT, "gblur=sigma=%.2f%s", Math.max(0.5, i * 14 * width / 1920.0), en)); }
                case EffectNames.COLOR -> {
                    double b = p.path("brightness").asDouble(1), c = p.path("contrast").asDouble(1), s = p.path("saturation").asDouble(1);
                    if (b != 1) out.add(String.format(Locale.ROOT, "colorchannelmixer=rr=%.3f:gg=%.3f:bb=%.3f%s", b, b, b, en));
                    if (c != 1 || s != 1) out.add(String.format(Locale.ROOT, "eq=contrast=%.3f:saturation=%.3f%s", c, s, en));
                }
                case EffectNames.GLITCH -> { if (i > 0) out.add(glitch(i, width, enable == null ? BURST : enable + "*" + BURST)); }
                case EffectNames.GLITCH_TRANSITION -> {
                    double dur = Math.min(p.path("duration").asDouble(1), clipMs / 1000.0);
                    out.add(glitch(0.9, width, "lt(t," + num(dur) + ")"));
                }
                default -> { }
            }
        }
        return String.join(",", out);
    }

    /** RGB split + grain, only while {@code when} is true. */
    private static String glitch(double intensity, int width, String when) {
        int shift = Math.max(2, (int) Math.round((2 + 10 * intensity) * width / 1280.0));
        int noise = (int) Math.round(8 + 22 * intensity);
        return String.format(Locale.ROOT, "format=gbrp,rgbashift=rh=-%d:bh=%d:rv=%d:enable='%s',noise=alls=%d:allf=t:enable='%s'",
                shift, shift, Math.max(1, shift / 3), when, noise, when);
    }

    /** Alpha fades. A dissolve fades the incoming clip over the held outgoing frame prepared above. */
    private static String fades(ClipResponse c) {
        StringBuilder sb = new StringBuilder();
        double clip = c.durationMs() / 1000.0;
        for (EffectView e : c.effects()) {
            double dur = Math.min(e.params().path("duration").asDouble(1), clip);
            switch (e.type()) {
                case EffectNames.FADE_IN, EffectNames.DISSOLVE -> sb.append(String.format(Locale.ROOT, ",fade=t=in:st=0:d=%s:alpha=1", num(dur)));
                case EffectNames.FADE_OUT -> sb.append(String.format(Locale.ROOT, ",fade=t=out:st=%s:d=%s:alpha=1", num(clip - dur), num(dur)));
                default -> { }
            }
        }
        return sb.toString();
    }

    private static void addTrimmedInput(List<String> args, ClipResponse c, Path path) {
        args.addAll(List.of("-ss", sec(c.sourceInMs()), "-t", sec(c.sourceOutMs() - c.sourceInMs()), "-i", path.toString()));
    }

    private static String audioChain(StringBuilder fg, int input, ClipResponse c, int n) {
        String label = "a" + n;
        StringBuilder sb = new StringBuilder(String.format(Locale.ROOT, "[%d:a]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS", input));
        double speed = c.speed();
        while (speed > 2.0 + 1e-9) { sb.append(",atempo=2"); speed /= 2; }
        while (speed < 0.5 - 1e-9) { sb.append(",atempo=0.5"); speed /= 0.5; }
        if (Math.abs(speed - 1) > 1e-6) sb.append(",atempo=").append(num(speed));
        if (Math.abs(c.volume() - 1) > 1e-6) sb.append(",volume=").append(num(c.volume()));
        double clip = c.durationMs() / 1000.0;
        for (EffectView e : c.effects()) {
            double dur = Math.min(e.params().path("duration").asDouble(1), clip);
            if (EffectNames.AUDIO_FADE_IN.equals(e.type())) sb.append(String.format(Locale.ROOT, ",afade=t=in:st=0:d=%s", num(dur)));
            if (EffectNames.AUDIO_FADE_OUT.equals(e.type())) sb.append(String.format(Locale.ROOT, ",afade=t=out:st=%s:d=%s", num(clip - dur), num(dur)));
        }
        sb.append(String.format(Locale.ROOT, ",atrim=0:%s,adelay=%d:all=1[%s];", num(clip), c.startMs(), label));
        fg.append(sb);
        return label;
    }

    /** Overlay box {x, y, w, h} in pixels, mirroring the preview's position presets / custom x, y, scale. */
    private static double[] box(JsonNode p, int w, int h) {
        if (p.has("scale") || p.has("x") || p.has("y")) {
            double s = p.path("scale").asDouble(0.5);
            double cx = p.path("x").asDouble(50) / 100, cy = p.path("y").asDouble(50) / 100;
            return new double[]{Math.max(0, (cx - s / 2) * w), Math.max(0, (cy - s / 2) * h), s * w, s * h};
        }
        return switch (p.path("position").asText("full")) {
            case "center" -> new double[]{w * 0.25, h * 0.25, w * 0.5, h * 0.5};
            case "top" -> new double[]{0, 0, w, h * 0.5};
            case "bottom" -> new double[]{0, h * 0.5, w, h * 0.5};
            case "left" -> new double[]{0, 0, w * 0.5, h};
            case "right" -> new double[]{w * 0.5, 0, w * 0.5, h};
            case "top-left" -> new double[]{0, 0, w * 0.5, h * 0.5};
            case "top-right" -> new double[]{w * 0.5, 0, w * 0.5, h * 0.5};
            case "bottom-left" -> new double[]{0, h * 0.5, w * 0.5, h * 0.5};
            case "bottom-right" -> new double[]{w * 0.5, h * 0.5, w * 0.5, h * 0.5};
            default -> new double[]{0, 0, w, h};
        };
    }

    private static int even(double v) {
        int i = (int) Math.round(v);
        return Math.max(2, i - (i % 2));
    }

    private static String num(double v) {
        return String.format(Locale.ROOT, "%.4f", v).replaceAll("0+$", "").replaceAll("\\.$", "");
    }

    private static String sec(long ms) {
        return String.format(Locale.ROOT, "%.3f", ms / 1000.0);
    }

    private static Map<UUID, Double> outgoingDissolves(TimelineResponse tl) {
        Map<UUID, Double> result = new HashMap<>();
        tl.tracks().stream().flatMap(t -> t.clips().stream()).forEach(c -> c.effects().stream()
                .filter(e -> EffectNames.DISSOLVE.equals(e.type()) && e.params().hasNonNull("fromClipId"))
                .forEach(e -> {
                    try {
                        UUID from = UUID.fromString(e.params().path("fromClipId").asText());
                        result.put(from, Math.max(result.getOrDefault(from, 0.0), e.params().path("duration").asDouble(1)));
                    } catch (IllegalArgumentException ignored) { }
                }));
        return result;
    }

    private static String filterPath(Path path) {
        return path.toAbsolutePath().toString().replace("\\", "\\\\").replace(":", "\\:").replace("'", "\\'");
    }
}
