"""Regression: title export (libass 'ass' filter), straight cut into a 0.5x clip, cross-dissolve, final fade, trimmed MP3.

Run: REACT_APP_BACKEND_URL=... python tests/regression_export_preview_audio.py   (exports 1920x1080 @ 60 fps)
"""
import os
import re
import subprocess
import tempfile
import time

import requests

BASE = os.environ["REACT_APP_BACKEND_URL"].rstrip(":/")
API = BASE + "/api"
FFMPEG = os.environ.get("FFMPEG_PATH", "ffmpeg")
FFPROBE = os.environ.get("FFPROBE_PATH", "ffprobe")
HERE = os.path.dirname(os.path.abspath(__file__))
SESSION = requests.Session()
EMAIL, PASSWORD = "demo@copilot.dev", "Demo!2345"


def run(*cmd):
    return subprocess.run(cmd, check=True, capture_output=True).stdout


def make_clip(path, source, seconds=2):
    run(FFMPEG, "-y", "-loglevel", "error", "-f", "lavfi", "-i", f"{source}=s=1280x720:r=30:d={seconds}",
        "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", path)


def upload(pid, path, mime):
    with open(path, "rb") as stream:
        r = SESSION.post(f"{API}/projects/{pid}/media", files={"file": (os.path.basename(path), stream, mime)})
    r.raise_for_status()
    return r.json()["id"]


def edit(pid, ops):
    r = SESSION.post(f"{API}/projects/{pid}/edits", json={"operations": ops})
    assert r.status_code == 200, r.text


def lumas(path, start, seconds):
    """Mean luma (0-255) of every frame in [start, start+seconds)."""
    out = run(FFMPEG, "-loglevel", "error", "-ss", str(start), "-t", str(seconds), "-i", path,
              "-vf", "scale=1:1:flags=area,format=gray", "-f", "rawvideo", "pipe:1")
    return list(out)


def top_band(path, at):
    out = run(FFMPEG, "-loglevel", "error", "-ss", str(at), "-i", path, "-vf", "crop=1920:300:0:0,scale=64:10,format=gray",
              "-frames:v", "1", "-f", "rawvideo", "pipe:1")
    return list(out)


def mean_volume(path, start, seconds):
    r = subprocess.run([FFMPEG, "-hide_banner", "-ss", str(start), "-t", str(seconds), "-i", path, "-vn", "-af", "volumedetect", "-f", "null", "-"],
                       capture_output=True, text=True)
    m = re.search(r"mean_volume: (-?[\d.]+) dB", r.stderr)
    return float(m.group(1)) if m else -91.0


def main():
    r = SESSION.post(f"{API}/auth/login", json={"email": EMAIL, "password": PASSWORD})
    if r.status_code != 200:
        SESSION.post(f"{API}/auth/register", json={"displayName": "Demo", "email": EMAIL, "password": PASSWORD})
        r = SESSION.post(f"{API}/auth/login", json={"email": EMAIL, "password": PASSWORD})
    r.raise_for_status()
    SESSION.headers["Authorization"] = "Bearer " + r.json()["token"]
    pid = SESSION.post(f"{API}/projects", json={"name": "TEST regression export", "width": 1920, "height": 1080, "frameRate": 60}).json()["id"]
    try:
        with tempfile.TemporaryDirectory() as d:
            paths = {n: os.path.join(d, n + ".mp4") for n in ("bars", "test", "grad")}
            make_clip(paths["bars"], "smptebars")
            make_clip(paths["test"], "testsrc2")
            make_clip(paths["grad"], "gradients")
            ids = {n: upload(pid, p, "video/mp4") for n, p in paths.items()}
            music = upload(pid, os.path.join(HERE, "fixtures", "music.mp3"), "audio/mpeg")
            tracks = {t["name"]: t["id"] for t in SESSION.get(f"{API}/projects/{pid}/timeline").json()["tracks"]}
            clips = {}
            for n in ("bars", "test", "grad"):
                clips[n] = SESSION.post(f"{API}/projects/{pid}/timeline/clips", json={"trackId": tracks["V1"], "videoId": ids[n]}).json()
            edit(pid, [{"operation": "SET_SPEED", "clip_id": clips["test"]["id"], "speed": 0.5}])
            edit(pid, [
                {"operation": "ADD_TRANSITION", "transition": "cross_dissolve", "from_clip_id": clips["test"]["id"], "to_clip_id": clips["grad"]["id"], "duration_sec": 0.5},
                {"operation": "ADD_TRANSITION", "transition": "fade_out", "clip_id": clips["grad"]["id"], "duration_sec": 0.5},
                {"operation": "ADD_TEXT", "text": "REGRESSION TITLE", "start_sec": 0.5, "duration_sec": 1.0, "font_size": 96, "color": "black", "position": "top"},
                {"operation": "ADD_AUDIO", "media_id": music, "track": "A1", "start_sec": 0},
            ])
            tl = SESSION.get(f"{API}/projects/{pid}/timeline").json()
            end_s = max(c["startMs"] + c["durationMs"] for t in tl["tracks"] if t["name"] == "V1" for c in t["clips"]) / 1000
            a1 = next(c for t in tl["tracks"] if t["name"] == "A1" for c in t["clips"])
            edit(pid, [{"operation": "TRIM_CLIP", "clip_id": a1["id"], "source_start": 0, "source_end": end_s}])
            print("video end", end_s)

            job = SESSION.post(f"{API}/projects/{pid}/exports")
            assert job.status_code in (200, 201, 202), job.text
            job = job.json()
            for _ in range(280):
                time.sleep(1)
                cur = next(j for j in SESSION.get(f"{API}/projects/{pid}/exports").json() if j["id"] == job["id"])
                if cur["status"] in ("COMPLETED", "FAILED"):
                    break
            assert cur["status"] == "COMPLETED", cur
            url = SESSION.get(f"{API}/projects/{pid}/exports/{job['id']}/download-url").json()["url"]
            out = os.path.join(d, "result.mp4")
            with open(out, "wb") as f:
                f.write(SESSION.get(BASE + url).content)

            info = run(FFPROBE, "-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height,r_frame_rate,duration", "-of", "csv=p=0", out).decode()
            print(info)
            assert "h264,video,1920,1080,60/1" in info and "aac,audio" in info, info
            assert abs(float(run(FFPROBE, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out)) - end_s) < 0.15

            # title: SMPTE bars are static, so the top band only changes while the title is on screen
            with_title, without = top_band(out, 1.0), top_band(out, 1.8)
            diff = sum(abs(a - b) for a, b in zip(with_title, without))
            print("title band diff", diff)
            assert diff > 400, diff
            assert sum(abs(a - b) for a, b in zip(top_band(out, 0.2), without)) < 200, "title visible before its start"

            # straight cut (bars -> 0.5x testsrc2 at 2.0s) and cross-dissolve (->gradients at 6.0s): no black frames
            cut = lumas(out, 1.9, 0.2)
            print("cut luma", min(cut))
            assert min(cut) > 25, cut
            dis = lumas(out, 5.9, 0.8)
            print("dissolve luma", min(dis), max(dis))
            assert min(dis) > 25, dis
            # dissolve blends continuously: no frame-to-frame jump larger than the shot difference allows
            assert max(abs(a - b) for a, b in zip(dis, dis[1:])) < 40, dis
            # intentional final fade reaches black
            fade = lumas(out, end_s - 0.5, 0.45)
            print("fade luma", fade[0], fade[-1])
            assert fade[-1] < fade[0] * 0.35 and fade[-1] < 40, fade

            # audio: audible AAC all the way to the end
            for start in (0.2, 3.0, end_s - 1.0):
                v = mean_volume(out, start, 0.8)
                print("mean volume @", start, v)
                assert v > -50, (start, v)
    finally:
        if os.environ.get("KEEP_PROJECT"):
            print("kept project", pid)
        else:
            SESSION.delete(f"{API}/projects/{pid}")


if __name__ == "__main__":
    main()
    print("RESULT PASS")
