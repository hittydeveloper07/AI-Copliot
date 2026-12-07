package com.copilot.video.render;

import com.copilot.video.config.AppProperties;
import jakarta.annotation.PostConstruct;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Service;
import org.springframework.core.io.ClassPathResource;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.List;
import java.util.concurrent.TimeUnit;

/** FFmpeg binary access, media probing and the built-in generated fire asset. */
@Slf4j
@Service
@RequiredArgsConstructor
public class FfmpegService {
    private static final String W = "(2*PI/6)";
    private static final String I = "clip((pow(Y/H,1.6))*(1.15+0.28*(sin(X/9+3*" + W + "*T)+sin(X/17-2*" + W + "*T)+sin((X+Y)/12+5*" + W
            + "*T)+sin(Y/6+12*" + W + "*T)))*(0.75+0.25*sin(X/29+" + W + "*T))-0.32,0,1)";

    private final AppProperties props;
    private final com.fasterxml.jackson.databind.ObjectMapper mapper;

    public record Probe(Long durationMs, Integer width, Integer height, String videoCodec, boolean hasVideo, boolean hasAudio) {}
    private volatile String version;
    private volatile String ffmpegBin;
    private volatile java.util.Set<String> filterNames = java.util.Set.of();

    @PostConstruct
    void init() throws Exception {
        Files.createDirectories(Path.of(props.render().assetsDir()));
        Files.createDirectories(Path.of(props.render().exportsDir()));
        if (!Files.exists(titleFont())) {
            try (var in = new ClassPathResource("fonts/DejaVuSans-Bold.ttf").getInputStream()) {
                Files.copy(in, titleFont(), StandardCopyOption.REPLACE_EXISTING);
            }
        }
        resolveBinary();
        version = run(List.of(ffmpeg(), "-hide_banner", "-version"), 15).lines().findFirst()
                .map(l -> l.replace("ffmpeg version ", "").split(" ")[0]).orElse(null);
        if (version != null && !Files.exists(fireAsset())) {
            Thread.ofVirtual().start(this::generateFire);
        }
        if (version != null) {
            Thread.ofVirtual().start(() -> {
                if (!Files.exists(smokeAsset())) generateSmoke();
                for (int i = 0; i < 120 && !Files.exists(fireAsset()); i++) sleep();
                previewVariant(fireAsset());
                alphaPreview(fireAsset());
                webpPreview(fireAsset());
                previewVariant(smokeAsset());
            });
        }
    }

    public String version() {
        return version;
    }

    public String ffmpeg() {
        return ffmpegBin != null ? ffmpegBin : props.render().ffmpegPath();
    }

    public boolean hasFilter(String name) {
        return filterNames.contains(name);
    }

    /** Uses the configured FFmpeg, or the first installed build that has the filters exports need (title rendering needs libass). */
    private void resolveBinary() {
        List<String> candidates = new java.util.ArrayList<>(List.of(props.render().ffmpegPath()));
        String which = run(List.of("sh", "-c", "which -a ffmpeg 2>/dev/null"), 10);
        if (which != null) which.lines().map(String::trim).filter(l -> !l.isEmpty()).forEach(candidates::add);
        candidates.addAll(List.of("/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/root/tools/ffmpeg"));
        String fallback = null;
        for (String c : candidates.stream().distinct().toList()) {
            java.util.Set<String> names = filtersOf(c);
            if (names.isEmpty()) continue;
            if (fallback == null) { fallback = c; ffmpegBin = c; filterNames = names; }
            if (names.contains("ass")) { ffmpegBin = c; filterNames = names; break; }
        }
        log.info("Export FFmpeg: {} (configured {}), ass filter available: {}", ffmpeg(), props.render().ffmpegPath(), hasFilter("ass"));
        if (!hasFilter("ass")) log.warn("FFmpeg at {} has no 'ass' filter (libass); exports with titles will be refused", ffmpeg());
    }

    private java.util.Set<String> filtersOf(String bin) {
        String out = run(List.of(bin, "-hide_banner", "-filters"), 15);
        java.util.Set<String> names = new java.util.HashSet<>();
        if (out == null) return names;
        for (String line : out.split("\n")) {
            String[] parts = line.trim().split("\\s+");
            if (parts.length >= 3 && parts[0].length() == 3) names.add(parts[1]);
        }
        return names;
    }

    public Path fireAsset() {
        return Path.of(props.render().assetsDir(), "fire.mp4");
    }

    /** 480p, lighter-bitrate copy of an overlay loop for the browser preview (export keeps the full asset). */
    public Path previewOf(Path asset) {
        return asset.resolveSibling(asset.getFileName().toString().replace(".mp4", "_preview.mp4"));
    }

    public Path fireAlphaPreview() {
        return fireAsset().resolveSibling("fire_preview_alpha.webm");
    }

    public Path fireWebpPreview() {
        return fireAsset().resolveSibling("fire_preview.webp");
    }

    public synchronized Path ensureFireAlphaPreview() {
        alphaPreview(fireAsset());
        return fireAlphaPreview();
    }

    private void previewVariant(Path asset) {
        Path out = previewOf(asset);
        if (!Files.exists(asset) || Files.exists(out)) return;
        Path tmp = out.resolveSibling("tmp_" + out.getFileName());
        run(List.of(ffmpeg(), "-y", "-loglevel", "error", "-i", asset.toString(), "-vf", "scale=854:480:flags=bicubic,fps=24",
                "-c:v", "libx264", "-crf", "30", "-preset", "veryfast", "-g", "48", "-an", "-movflags", "+faststart", tmp.toString()), 300);
        try {
            Files.move(tmp, out);
            log.info("Generated preview variant {}", out.getFileName());
        } catch (Exception e) {
            log.warn("Preview variant failed for {}", asset.getFileName());
        }
    }

    /** Browser fire loop with keyed transparency, avoiding an expensive full-frame CSS screen blend. */
    private void alphaPreview(Path asset) {
        Path out = fireAlphaPreview();
        if (!Files.exists(asset) || Files.exists(out)) return;
        Path tmp = out.resolveSibling("tmp_" + out.getFileName());
        run(List.of(ffmpeg(), "-y", "-loglevel", "error", "-i", asset.toString(),
                "-vf", "scale=854:480:flags=bicubic,fps=30,format=rgba,colorkey=black:0.08:0.12,format=yuva420p",
                "-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "34", "-deadline", "good", "-cpu-used", "5",
                "-row-mt", "1", "-auto-alt-ref", "0", "-an", "-metadata:s:v:0", "alpha_mode=1", tmp.toString()), 300);
        try {
            Files.move(tmp, out);
            log.info("Generated alpha fire preview {}", out.getFileName());
        } catch (Exception e) {
            log.warn("Alpha fire preview failed");
        }
    }

    /** Same generated fire frames in an animated image, avoiding a second browser video decoder. */
    private void webpPreview(Path asset) {
        Path out = fireWebpPreview();
        if (!Files.exists(asset) || Files.exists(out)) return;
        Path tmp = out.resolveSibling("tmp_" + out.getFileName());
        run(List.of(ffmpeg(), "-y", "-loglevel", "error", "-i", asset.toString(),
                "-vf", "scale=426:240:flags=bicubic,fps=30", "-loop", "0", "-c:v", "libwebp_anim",
                "-q:v", "72", "-compression_level", "4", "-an", tmp.toString()), 300);
        try {
            Files.move(tmp, out);
            log.info("Generated animated fire preview {}", out.getFileName());
        } catch (Exception e) {
            log.warn("Animated fire preview failed");
        }
    }

    private static void sleep() {
        try { Thread.sleep(1000); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    public Path smokeAsset() {
        return Path.of(props.render().assetsDir(), "smoke.mp4");
    }

    public Path titleFont() {
        return Path.of(props.render().assetsDir(), "title-font.ttf");
    }

    public boolean hasAudio(Path file) {
        String out = run(List.of(props.render().ffprobePath(), "-v", "error", "-select_streams", "a",
                "-show_entries", "stream=index", "-of", "csv=p=0", file.toString()), 30);
        return out != null && !out.isBlank();
    }

    /** Reads real container/stream metadata; null when the file is not readable media. */
    public Probe probe(Path file) {
        String out = run(List.of(props.render().ffprobePath(), "-v", "error", "-print_format", "json", "-show_format", "-show_streams", file.toString()), 60);
        if (out == null) return null;
        try {
            var root = mapper.readTree(out);
            Long dur = null;
            if (root.path("format").hasNonNull("duration")) dur = Math.round(root.path("format").path("duration").asDouble() * 1000);
            Integer w = null, h = null;
            String codec = null;
            boolean hasVideo = false, hasAudio = false;
            for (var s : root.path("streams")) {
                String type = s.path("codec_type").asText();
                boolean attachedPic = s.path("disposition").path("attached_pic").asInt(0) == 1;
                if ("video".equals(type) && !attachedPic && !hasVideo) {
                    hasVideo = true;
                    w = s.path("width").asInt();
                    h = s.path("height").asInt();
                    codec = s.path("codec_name").asText(null);
                }
                if ("audio".equals(type)) hasAudio = true;
            }
            return (hasVideo || hasAudio) && dur != null && dur > 0 ? new Probe(dur, w, h, codec, hasVideo, hasAudio) : null;
        } catch (Exception e) {
            return null;
        }
    }

    /** Speech-optimised audio for Whisper: first audio track, mono 16 kHz Opus (~180 KB per minute). */
    public boolean extractSpeechAudio(Path media, Path out) {
        return run(List.of(ffmpeg(), "-y", "-loglevel", "error", "-i", media.toString(), "-vn", "-map", "0:a:0", "-ac", "1", "-ar", "16000",
                "-c:a", "libopus", "-b:a", "24k", "-application", "voip", out.toString()), 600) != null && Files.exists(out);
    }

    /** Silent intervals [start, end] in seconds (ffmpeg silencedetect), used to tighten speech segment edges. */
    public List<double[]> silences(Path audio) {
        String out = run(List.of(ffmpeg(), "-hide_banner", "-nostats", "-i", audio.toString(), "-af", "silencedetect=n=-40dB:d=0.3", "-f", "null", "-"), 120);
        List<double[]> res = new java.util.ArrayList<>();
        if (out == null) return res;
        Double open = null;
        for (String line : out.split("\n")) {
            int i = line.indexOf("silence_start: ");
            int j = line.indexOf("silence_end: ");
            try {
                if (i >= 0) open = Double.parseDouble(line.substring(i + 15).trim().split("\\s")[0]);
                if (j >= 0 && open != null) { res.add(new double[]{open, Double.parseDouble(line.substring(j + 13).trim().split("\\s")[0])}); open = null; }
            } catch (NumberFormatException ignored) { }
        }
        return res;
    }

    public boolean thumbnail(Path video, Path out, long durationMs) {
        String at = String.format(java.util.Locale.ROOT, "%.3f", Math.min(1.0, durationMs / 2000.0));
        return run(List.of(ffmpeg(), "-y", "-loglevel", "error", "-ss", at, "-i", video.toString(), "-frames:v", "1",
                "-vf", "scale=320:-2", out.toString()), 60) != null && Files.exists(out);
    }

    private void generateFire() {
        Path tmp = fireAsset().resolveSibling("fire.tmp.mp4");
        String filter = "color=black:s=320x180:r=30:d=6,format=gbrp,geq=r='255*clip(1.7*" + I + ",0,1)':g='255*clip(1.5*" + I
                + "-0.45,0,1)':b='255*clip(2.2*" + I + "-1.5,0,1)',gblur=sigma=2.2,scale=1280:720:flags=bicubic,format=yuv420p";
        run(List.of(ffmpeg(), "-y", "-loglevel", "error", "-f", "lavfi", "-i", filter, "-c:v", "libx264", "-crf", "22",
                "-preset", "veryfast", tmp.toString()), 600);
        try {
            Files.move(tmp, fireAsset());
            log.info("Generated fire overlay asset");
        } catch (Exception e) {
            log.error("Fire asset generation failed", e);
        }
    }

    /** Built-in seamless 6 s smoke loop: drifting soft grey clouds on black (for screen blending). */
    private void generateSmoke() {
        Path tmp = smokeAsset().resolveSibling("smoke.tmp.mp4");
        String lum = "clip(70*(sin(X/23+" + W + "*T)+sin(Y/17-2*" + W + "*T)+sin((X-Y)/29+" + W + "*T)+1.6)*(0.25+0.75*Y/H),0,235)";
        String filter = "color=black:s=320x180:r=30:d=6,format=gray,geq=lum='" + lum + "',gblur=sigma=7,scale=1280:720:flags=bicubic,format=yuv420p";
        run(List.of(ffmpeg(), "-y", "-loglevel", "error", "-f", "lavfi", "-i", filter, "-c:v", "libx264", "-crf", "24",
                "-preset", "veryfast", tmp.toString()), 600);
        try {
            Files.move(tmp, smokeAsset());
            log.info("Generated smoke overlay asset");
        } catch (Exception e) {
            log.error("Smoke asset generation failed", e);
        }
    }

    private String run(List<String> cmd, int timeoutSec) {
        try {
            Process p = new ProcessBuilder(cmd).redirectErrorStream(true).start();
            String out;
            try (BufferedReader r = new BufferedReader(new InputStreamReader(p.getInputStream(), StandardCharsets.UTF_8))) {
                out = String.join("\n", r.lines().toList());
            }
            if (!p.waitFor(timeoutSec, TimeUnit.SECONDS)) p.destroyForcibly();
            return p.exitValue() == 0 ? out : null;
        } catch (Exception e) {
            log.warn("Command failed: {}", cmd.get(0), e);
            return null;
        }
    }
}
