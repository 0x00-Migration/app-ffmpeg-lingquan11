# FFmpeg for Dopame OS

This app adapts the existing upload/job/progress prototype to the ffmpeg project card.

## Core functions

- Select a local video or audio file and inspect duration, resolution, and codecs with `ffprobe`.
- Convert to MP4, WebM, or MKV with live progress and inline playback.
- Cut a segment by start and end seconds.
- Extract an MP3 audio track.

The backend resolves `FFMPEG_PATH` and `FFPROBE_PATH` first, then `vendor/ffmpeg/ffmpeg` and `vendor/ffmpeg/ffprobe`, then the host PATH. The Linux x86_64 binaries supplied for the final Dopame package belong in `vendor/ffmpeg/` and must keep their executable bit.

## Local verification

```sh
bun install
acdev doctor
acdev check --platform linux
acdev build
acdev dev --headless
```

Use a representative media file to verify all four core functions. If ffmpeg is installed elsewhere locally, set `FFMPEG_PATH` and `FFPROBE_PATH` before starting the backend.

## Upstream and prototype

The repository began from the Star Hunter app template. The job state machine and polling progress UI reuse the local command-line prototype in `预备工作/命令行原型`, replacing its demo worker with ffprobe and ffmpeg processes.