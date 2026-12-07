package com.copilot.video.render;

import com.copilot.video.timeline.EffectNames;

import com.copilot.video.common.ApiException;
import com.copilot.video.config.AppProperties;
import com.copilot.video.media.StorageService;
import com.copilot.video.media.Video;
import com.copilot.video.media.VideoRepository;
import com.copilot.video.project.Project;
import com.copilot.video.project.ProjectService;
import com.copilot.video.timeline.TimelineDtos.TimelineResponse;
import com.copilot.video.timeline.TimelineService;
import com.copilot.video.user.UserRepository;
import jakarta.annotation.PreDestroy;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.OffsetDateTime;
import java.util.*;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@Slf4j
@Service
@RequiredArgsConstructor
public class ExportService {
    private final ExportJobRepository jobs;
    private final ProjectService projects;
    private final TimelineService timeline;
    private final VideoRepository videos;
    private final UserRepository users;
    private final StorageService storage;
    private final FfmpegService ffmpeg;
    private final ExportEvents events;
    private final AppProperties props;
    private final ExecutorService pool = Executors.newFixedThreadPool(2);

    public record ExportResponse(UUID id, UUID projectId, ExportJob.Status status, double progress, long durationMs,
                                 Long sizeBytes, String error, OffsetDateTime createdAt) {}

    @org.springframework.context.event.EventListener(org.springframework.boot.context.event.ApplicationReadyEvent.class)
    void failInterruptedJobs() {
        int n = jobs.failInterrupted();
        if (n > 0) log.info("Marked {} interrupted export job(s) as failed", n);
    }

    @PreDestroy
    void shutdown() {
        pool.shutdownNow();
    }

    @Transactional
    public ExportResponse start(UUID projectId, UUID userId) {
        Project p = projects.getOwned(projectId, userId);
        if (ffmpeg.version() == null) throw new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "FFmpeg is not available on the server");
        TimelineResponse tl = timeline.getTimeline(projectId, userId);
        if (tl.durationMs() <= 0) throw ApiException.badRequest("The timeline is empty — add clips before exporting");
        if (jobs.existsByProject_IdAndStatusIn(projectId, List.of(ExportJob.Status.QUEUED, ExportJob.Status.RUNNING))) {
            throw new ApiException(HttpStatus.CONFLICT, "An export is already running for this project");
        }
        Map<String, Path> assets = Map.of(EffectNames.FIRE, ffmpeg.fireAsset(), EffectNames.SMOKE, ffmpeg.smokeAsset());
        for (Map.Entry<String, Path> a : assets.entrySet()) {
            boolean used = tl.tracks().stream().flatMap(t -> t.clips().stream()).anyMatch(c -> a.getKey().equals(c.effectType()));
            if (used && !Files.exists(a.getValue())) {
                throw new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "The " + EffectNames.label(a.getKey()).toLowerCase() + " asset is still being generated; try again shortly");
            }
        }
        Map<UUID, RenderPlan.Source> sources = new HashMap<>();
        for (Video v : videos.findByProject_IdOrderByCreatedAtDesc(projectId)) {
            Path path = storage.resolve(v.getStorageKey());
            sources.put(v.getId(), new RenderPlan.Source(path, ffmpeg.hasAudio(path)));
        }
        boolean hasTitles = tl.tracks().stream().filter(t -> t.type() == com.copilot.video.timeline.TrackType.TEXT && !t.muted()).flatMap(t -> t.clips().stream())
                .anyMatch(c -> c.effects().stream().anyMatch(e -> EffectNames.TEXT.equals(e.type())));
        if (hasTitles && !ffmpeg.hasFilter("ass")) {
            throw new ApiException(HttpStatus.SERVICE_UNAVAILABLE,
                    "Title rendering is unavailable: the server's FFmpeg (" + ffmpeg.ffmpeg() + ") was built without the 'ass' (libass) filter. Install an FFmpeg build with libass or remove the titles to export.");
        }
        ExportJob job = new ExportJob();
        job.setProject(p);
        job.setUser(users.getReferenceById(userId));
        job.setDurationMs(tl.durationMs());
        job.setOutputKey(UUID.randomUUID() + ".mp4");
        try {
            job = jobs.saveAndFlush(job);
        } catch (org.springframework.dao.DataIntegrityViolationException e) {
            throw new ApiException(HttpStatus.CONFLICT, "An export is already running for this project");
        }
        Path out = Path.of(props.render().exportsDir(), job.getOutputKey());
        Path titleFile;
        try {
            titleFile = AssTitleFile.write(tl, p.getWidth(), p.getHeight(), out);
        } catch (Exception e) {
            throw new ApiException(HttpStatus.INTERNAL_SERVER_ERROR, "Could not prepare titles for export");
        }
        List<String> cmd = RenderPlan.build(ffmpeg.ffmpeg(), tl, p.getWidth(), p.getHeight(), p.getFrameRate(),
                sources::get, assets, titleFile, ffmpeg.titleFont().getParent(), out);
        UUID jobId = job.getId();
        Runnable task = () -> run(jobId, userId, cmd, out, titleFile, tl.durationMs());
        org.springframework.transaction.support.TransactionSynchronizationManager.registerSynchronization(
                new org.springframework.transaction.support.TransactionSynchronization() {
                    @Override
                    public void afterCommit() { pool.submit(task); }
                });
        return toResponse(job);
    }

    @Transactional(readOnly = true)
    public List<ExportResponse> list(UUID projectId, UUID userId) {
        projects.getOwned(projectId, userId);
        return jobs.findTop10ByProject_IdOrderByCreatedAtDesc(projectId).stream().map(ExportService::toResponse).toList();
    }

    @Transactional(readOnly = true)
    public ExportJob getOwned(UUID projectId, UUID jobId, UUID userId) {
        projects.getOwned(projectId, userId);
        return jobs.findByIdAndProject_Id(jobId, projectId).orElseThrow(() -> ApiException.notFound("Export"));
    }

    public Path outputPath(ExportJob job) {
        return Path.of(props.render().exportsDir(), job.getOutputKey());
    }

    private void run(UUID jobId, UUID userId, List<String> cmd, Path out, Path titleFile, long durationMs) {
        log.info("Export {} FFmpeg command: {}", jobId, String.join(" ", cmd));
        update(jobId, userId, j -> { j.setStatus(ExportJob.Status.RUNNING); j.setProgress(0); });
        Path errLog = out.resolveSibling(out.getFileName() + ".log");
        try {
            Process proc = new ProcessBuilder(cmd).redirectError(errLog.toFile()).start();
            long lastPush = 0;
            try (BufferedReader r = new BufferedReader(new InputStreamReader(proc.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = r.readLine()) != null) {
                    if (!line.startsWith("out_time_us=") || line.endsWith("N/A")) continue;
                    double pct = Math.min(0.99, Long.parseLong(line.substring(12)) / 1000.0 / durationMs);
                    if (System.currentTimeMillis() - lastPush > 700) {
                        lastPush = System.currentTimeMillis();
                        update(jobId, userId, j -> j.setProgress(Math.max(j.getProgress(), pct)));
                    }
                }
            }
            int code = proc.waitFor();
            if (code != 0) throw new IllegalStateException(tail(errLog));
            long size = Files.size(out);
            update(jobId, userId, j -> { j.setStatus(ExportJob.Status.COMPLETED); j.setProgress(1); j.setSizeBytes(size); });
            Files.deleteIfExists(errLog);
        } catch (Exception e) {
            log.warn("Export {} failed: {}", jobId, e.getMessage());
            String msg = e.getMessage() == null ? "Render failed" : e.getMessage();
            update(jobId, userId, j -> { j.setStatus(ExportJob.Status.FAILED); j.setError(msg); });
        } finally {
            if (titleFile != null) try { Files.deleteIfExists(titleFile); } catch (Exception ignored) { }
        }
    }

    private void update(UUID jobId, UUID userId, java.util.function.Consumer<ExportJob> change) {
        jobs.findById(jobId).ifPresent(j -> {
            change.accept(j);
            ExportJob saved = jobs.save(j);
            events.publish(userId, toResponse(saved));
        });
    }

    private static String tail(Path log) {
        try {
            String s = Files.readString(log);
            return "FFmpeg error: " + s.substring(Math.max(0, s.length() - 400)).trim();
        } catch (Exception e) {
            return "FFmpeg exited with an error";
        }
    }

    static ExportResponse toResponse(ExportJob j) {
        return new ExportResponse(j.getId(), j.getProject().getId(), j.getStatus(), j.getProgress(), j.getDurationMs(),
                j.getSizeBytes(), j.getError(), j.getCreatedAt());
    }
}
