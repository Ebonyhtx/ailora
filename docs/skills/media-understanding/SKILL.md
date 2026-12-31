---
name: media-understanding
description: Generic CodeAct workflow for understanding local workspace images, audio, and video using ffprobe/ffmpeg, inspect_image, and local-first transcribe_audio.
allowed-tools: read write edit apply_patch glob grep read_library shell shell_job_start shell_job_poll shell_job_write shell_job_kill shell_job_list inspect_image transcribe_audio update_plan finish
---

# Media Understanding (`media-understanding`)

Use this playbook when a task requires comprehending local workspace media—images, screenshots, diagrams, slides, audio recordings, or video files—and synthesizing accurate, evidence-backed conclusions.

## 1. Probe Media Metadata First

Before extracting frames or transcribing, inspect the media container with `ffprobe` via `shell`:

```sh
ffprobe -v error -show_entries format=duration,size:stream=index,codec_type,codec_name,width,height,r_frame_rate -of json "<workspace_media_path>"
```

Use the probe output to determine:
- Total duration and resolution (guides frame-sampling cadence and transcription limits).
- Whether video and/or audio streams are present (skip audio transcription if no audio stream exists).

## 2. Visual Pipeline (Images & Video Keyframes)

- **Standalone images** (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`): call `inspect_image({ path, question })` directly for visual understanding, OCR, chart/table reading, or slide text extraction.
- **Video files**: extract representative frames via `ffmpeg` into a scratch directory (for example `scratch/frames/`) and inspect them with `inspect_image`:
  - **Overview contact sheet** (low cost, fast timeline scan): sample by scene change or fixed interval and tile into a labeled grid (for example `3x3` or `4x3`):
    ```sh
    mkdir -p scratch/frames
    ffmpeg -y -nostdin -v error -i "<video_path>" -vf "fps=1/10,scale=640:-1,tile=3x3" -frames:v 4 "scratch/frames/sheet_%02d.jpg"
    ```
  - **Targeted high-resolution frames**: when a contact sheet shows dense slides, on-screen subtitles, code, numbers, or tables that need crisp OCR, extract single frames at those exact timestamps (`-ss <seconds> -frames:v 1`) and call `inspect_image({ path, question })` with a specific extraction prompt.
- If `inspect_image` returns `unavailable: true` (`model_unavailable`), report the limitation honestly instead of guessing visual contents.

## 3. Audio Pipeline (Local-First Speech Transcription)

- Call `transcribe_audio({ path, language?, segment_seconds?, max_duration_seconds?, output_path? })` on audio files or video files with an audio stream.
- Transcription executes strictly locally via host `ffmpeg` and local `sherpa-onnx` models (never cloud ASR).
- For recordings longer than a few minutes, pass `output_path` (for example `scratch/transcript.txt`) so the full timestamped transcript is saved cleanly in the workspace, and inspect needed sections with paged `read({ path, start_line, end_line })`.
- If `transcribe_audio` returns `unavailable: true` (`ffmpeg_missing`, `asr_runtime_missing`, `asr_models_missing`, `voice_disabled`, or `no_audio_track`), report the exact gap honestly and rely on visual/subtitle inspection where available—never fabricate spoken words.

## 4. Synthesis & Workspace Hygiene

- Cross-reference timestamped spoken segments with visual frames, on-screen captions, and slides to verify terminology, numbers, and narrative structure.
- Place thorough, structured, evidence-backed analysis (key takeaways, chronological timestamps, verbatim quotes, visible text/data) in `finish` (`internal_findings` and `summary`) for `main` to present coherently.
- Treat raw source media, extracted frames, contact sheets, and temporary transcripts as workspace scratch: keep them inside the task workspace and do **not** publish them as user deliverables unless the user explicitly requested those files.
