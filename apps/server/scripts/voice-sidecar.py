#!/usr/bin/env python3
"""
Ailora Local Voice Input Sidecar (ADR-0095 / ADR-0117).

Supervised NDJSON stdin/stdout worker running local CPU two-pass ASR via sherpa-onnx:
  - VAD: Silero VAD (silero_vad.onnx)
  - Pass 1 (real-time streaming draft): Paraformer-zh-streaming (encoder/decoder int8 + tokens.txt)
  - Pass 2 (punctuated final): SenseVoiceSmall (model.int8.onnx + tokens.txt)

Zero network listeners, zero audio-to-disk persistence, zero silent cloud fallback.
"""

from __future__ import annotations

from array import array
import argparse
import base64
import json
import math
import os
import re
import struct
import sys
import traceback
import wave
from pathlib import Path
from typing import Any, Dict, List, Optional

SAMPLE_RATE = 16000
RMS_SILENCE_GATE = 0.0025
MIN_TAIL_SAMPLES = SAMPLE_RATE // 6
MIN_FRESH_DUPLICATE_SAMPLES = SAMPLE_RATE // 3
MAX_OFFLINE_RECOGNIZER_CACHE = 1
MAX_OFFLINE_SUBCHUNK_SECONDS = 28
_DEDUPE_PUNCT_RE = re.compile(r"[\s，。！？、；：\"\"''（）《》【】,.!?;:'\"()\[\]-]+")
_SENSEVOICE_TAG_RE = re.compile(r"<\|[^|]+\|>")
_CJK_CHAR_RE = re.compile(r"[\u3400-\u9fff\uf900-\ufaff]")


def emit(payload: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def decode_pcm16_to_floats(raw_bytes: bytes) -> List[float]:
    count = len(raw_bytes) // 2
    if count <= 0:
        return []
    samples = struct.unpack(f"<{count}h", raw_bytes[: count * 2])
    inv = 1.0 / 32768.0
    return [s * inv for s in samples]


def compute_pcm_rms(samples: List[float]) -> float:
    if not samples:
        return 0.0
    return math.sqrt(sum(s * s for s in samples) / len(samples))


def normalize_sensevoice_lang(lang: Optional[str]) -> str:
    norm = (lang or "").strip().lower().replace("_", "-")
    if not norm or norm == "auto":
        return "auto"
    if norm == "yue" or norm.startswith("yue-"):
        return "yue"
    if norm == "zh" or norm.startswith("zh-"):
        return "zh"
    if norm == "en" or norm.startswith("en-"):
        return "en"
    if norm == "ja" or norm.startswith("ja-"):
        return "ja"
    if norm == "ko" or norm.startswith("ko-"):
        return "ko"
    return "auto"


def dedupe_adjacent_final(prev_final: str, next_final: str, new_voiced_samples: int) -> str:
    """
    Suppresses duplicate adjacent final transcripts emitted across VAD/online flush
    boundaries when insufficient fresh voiced audio arrived after the prior final.
    """
    next_clean = (next_final or "").strip()
    if not next_clean:
        return ""
    prev_clean = (prev_final or "").strip()
    if not prev_clean:
        return next_clean
    prev_core = _DEDUPE_PUNCT_RE.sub("", prev_clean).lower()
    next_core = _DEDUPE_PUNCT_RE.sub("", next_clean).lower()
    if prev_core and next_core:
        if next_core == prev_core and new_voiced_samples < MIN_FRESH_DUPLICATE_SAMPLES:
            return ""
        if (
            len(next_core) >= 2
            and prev_core.endswith(next_core)
            and new_voiced_samples < MIN_TAIL_SAMPLES
        ):
            return ""
    return next_clean


class VoiceEngine:
    def __init__(self, models_dir: Optional[Path] = None, auto_load: bool = True) -> None:
        self.models_dir = models_dir
        self.sherpa: Any = None
        self.online_recognizer: Any = None
        self.online_supports_hotwords: bool = False
        self.offline_recognizer: Any = None
        self.offline_recognizers: Dict[str, Any] = {}
        self._sv_model_path: Optional[Path] = None
        self._sv_tokens_path: Optional[Path] = None
        self._has_offline_model: bool = False
        self._offline_threads: int = 1
        self.vad_config: Any = None
        self.sessions: Dict[str, Dict[str, Any]] = {}
        if auto_load:
            self._load_models()

    def _load_models(self) -> None:
        import sherpa_onnx  # type: ignore

        if self.models_dir is None:
            raise RuntimeError("Missing models directory")

        self.sherpa = sherpa_onnx
        cpu_cnt = os.cpu_count() or 2
        online_threads = max(1, min(2, cpu_cnt))
        self._offline_threads = max(1, min(3, cpu_cnt))

        vad_path = self.models_dir / "silero-vad" / "silero_vad.onnx"
        if vad_path.is_file():
            vad_cfg = sherpa_onnx.VadModelConfig()
            vad_cfg.silero_vad.model = str(vad_path)
            vad_cfg.silero_vad.threshold = 0.55
            vad_cfg.silero_vad.min_speech_duration = 0.22
            vad_cfg.silero_vad.min_silence_duration = 0.85
            vad_cfg.silero_vad.max_speech_duration = 30.0
            vad_cfg.sample_rate = SAMPLE_RATE
            vad_cfg.num_threads = 1
            self.vad_config = vad_cfg

        pf_dir = self.models_dir / "paraformer-zh-streaming"
        pf_enc = pf_dir / "encoder.int8.onnx"
        pf_dec = pf_dir / "decoder.int8.onnx"
        pf_tok = pf_dir / "tokens.txt"
        if pf_enc.is_file() and pf_dec.is_file() and pf_tok.is_file():
            self.online_recognizer = sherpa_onnx.OnlineRecognizer.from_paraformer(
                tokens=str(pf_tok),
                encoder=str(pf_enc),
                decoder=str(pf_dec),
                num_threads=online_threads,
                sample_rate=SAMPLE_RATE,
                feature_dim=80,
                enable_endpoint_detection=True,
                rule1_min_trailing_silence=2.4,
                rule2_min_trailing_silence=1.2,
                rule3_min_utterance_length=30.0,
            )
            # Paraformer online models do not support contextual biasing; passing hotwords
            # to create_stream() terminates C++ sherpa-onnx with exit(-1).
            self.online_supports_hotwords = False

        sv_dir = self.models_dir / "sensevoice-small"
        sv_model = sv_dir / "model.int8.onnx"
        sv_tok = sv_dir / "tokens.txt"
        if sv_model.is_file() and sv_tok.is_file():
            self._sv_model_path = sv_model
            self._sv_tokens_path = sv_tok
            self._has_offline_model = True

        if (
            self.online_recognizer is None
            and not self._has_offline_model
            and self.offline_recognizer is None
        ):
            raise RuntimeError("No local ASR models found in models directory")

    def _get_offline_recognizer(self, lang: str) -> Any:
        norm_lang = normalize_sensevoice_lang(lang)
        cached = self.offline_recognizers.get(norm_lang)
        if cached is not None:
            # Refresh MRU position in insertion-ordered dict.
            del self.offline_recognizers[norm_lang]
            self.offline_recognizers[norm_lang] = cached
            self.offline_recognizer = cached
            return cached
        if (
            self._sv_model_path is None
            or self._sv_tokens_path is None
            or self.sherpa is None
        ):
            return self.offline_recognizer
        while len(self.offline_recognizers) >= MAX_OFFLINE_RECOGNIZER_CACHE:
            evict_key = next(iter(self.offline_recognizers.keys()))
            del self.offline_recognizers[evict_key]
        if not self.offline_recognizers:
            self.offline_recognizer = None
        rec = self.sherpa.OfflineRecognizer.from_sense_voice(
            model=str(self._sv_model_path),
            tokens=str(self._sv_tokens_path),
            num_threads=self._offline_threads,
            use_itn=True,
            language=norm_lang,
        )
        self.offline_recognizers[norm_lang] = rec
        self.offline_recognizer = rec
        return rec

    def _create_online_stream(self, hotwords: List[str]) -> Any:
        if self.online_recognizer is None:
            return None
        if not self.online_supports_hotwords:
            return self.online_recognizer.create_stream()
        clean_hotwords = [w.strip() for w in hotwords if isinstance(w, str) and w.strip()][:100]
        if not clean_hotwords:
            return self.online_recognizer.create_stream()
        hotwords_text = "\n".join(clean_hotwords)
        try:
            return self.online_recognizer.create_stream(hotwords=hotwords_text)
        except TypeError:
            return self.online_recognizer.create_stream()

    def start_session(self, session_id: str, lang: str, hotwords: List[str]) -> Dict[str, Any]:
        norm_lang = normalize_sensevoice_lang(lang)
        clean_hotwords = [w.strip() for w in (hotwords or []) if isinstance(w, str) and w.strip()][
            :100
        ]
        stream = self._create_online_stream(clean_hotwords)
        vad = (
            self.sherpa.VoiceActivityDetector(self.vad_config, buffer_size_in_seconds=60.0)
            if self.vad_config is not None and self.sherpa is not None
            else None
        )
        vad_window_size = (
            int(getattr(self.vad_config.silero_vad, "window_size", 512) or 512)
            if self.vad_config is not None
            else 512
        )
        self.sessions[session_id] = {
            "lang": norm_lang,
            "hotwords": clean_hotwords,
            "stream": stream,
            "vad": vad,
            "vad_window_size": vad_window_size,
            "vad_buf": [],
            "utterance_index": 1,
            # Compact float32 buffer only when VAD is unavailable; VAD owns speech segmentation.
            "fallback_samples": array("f") if vad is None else None,
            "last_partial": "",
            "last_final_text": "",
            "samples_after_vad_final": 0,
            "speaking": False,
        }
        return {
            "event": "session.ready",
            "session_id": session_id,
            "pass1": self.online_recognizer is not None,
            "pass2": bool(self._has_offline_model or self.offline_recognizer is not None),
        }

    def _run_offline_final(
        self, samples: List[float], fallback_text: str, lang: str = "auto"
    ) -> str:
        recognizer = self._get_offline_recognizer(lang)
        if recognizer is None or len(samples) < SAMPLE_RATE // 10:
            return fallback_text.strip()
        off_stream = recognizer.create_stream()
        off_stream.accept_waveform(SAMPLE_RATE, samples)
        recognizer.decode_stream(off_stream)
        text = str(getattr(off_stream.result, "text", "") or "").strip()
        return text or fallback_text.strip()

    def _next_utterance_id(self, session_id: str, state: Dict[str, Any]) -> str:
        return f"{session_id}:u{state['utterance_index']}"

    def push_audio(self, session_id: str, pcm_b64: str) -> None:
        state = self.sessions.get(session_id)
        if state is None:
            return
        raw = base64.b64decode(pcm_b64)
        samples = decode_pcm16_to_floats(raw)
        if not samples:
            return

        rms = compute_pcm_rms(samples)
        is_voiced_chunk = rms >= RMS_SILENCE_GATE
        if is_voiced_chunk or state["speaking"]:
            state["samples_after_vad_final"] += len(samples)

        fallback_samples = state["fallback_samples"]
        if fallback_samples is not None and (is_voiced_chunk or state["speaking"] or state["last_partial"]):
            fallback_samples.extend(samples)
        utterance_id = self._next_utterance_id(session_id, state)

        stream = state["stream"]
        if (
            stream is not None
            and self.online_recognizer is not None
            and (is_voiced_chunk or state["speaking"] or state["last_partial"])
        ):
            stream.accept_waveform(SAMPLE_RATE, samples)
            while self.online_recognizer.is_ready(stream):
                self.online_recognizer.decode_stream(stream)
            partial = str(self.online_recognizer.get_result(stream) or "").strip()
            if partial and partial != state["last_partial"]:
                state["last_partial"] = partial
                emit(
                    {
                        "event": "partial",
                        "session_id": session_id,
                        "utterance_id": utterance_id,
                        "text": partial,
                    }
                )
            if (
                state["vad"] is None
                and hasattr(self.online_recognizer, "is_endpoint")
                and self.online_recognizer.is_endpoint(stream)
            ):
                candidate = dedupe_adjacent_final(
                    state["last_final_text"],
                    state["last_partial"],
                    state["samples_after_vad_final"],
                )
                if candidate:
                    emit(
                        {
                            "event": "final",
                            "session_id": session_id,
                            "utterance_id": utterance_id,
                            "text": candidate,
                        }
                    )
                    state["last_final_text"] = candidate
                    state["utterance_index"] += 1
                    utterance_id = self._next_utterance_id(session_id, state)
                state["last_partial"] = ""
                state["samples_after_vad_final"] = 0
                if state["fallback_samples"] is not None:
                    state["fallback_samples"] = array("f")
                self.online_recognizer.reset(stream)

        vad = state["vad"]
        if vad is not None:
            vad_buf: List[float] = state["vad_buf"]
            win: int = state["vad_window_size"]
            vad_buf.extend(samples)
            while len(vad_buf) >= win:
                vad.accept_waveform(vad_buf[:win])
                del vad_buf[:win]
            is_speech = bool(vad.is_speech_detected())
            if is_speech != state["speaking"]:
                state["speaking"] = is_speech
                emit({"event": "vad", "session_id": session_id, "speaking": is_speech})
            while not vad.empty():
                seg_samples = list(vad.front.samples)
                vad.pop()
                raw_final = self._run_offline_final(
                    seg_samples, state["last_partial"], state["lang"]
                )
                seg_voiced_samples = max(state["samples_after_vad_final"], len(seg_samples))
                final_text = dedupe_adjacent_final(
                    state["last_final_text"], raw_final, seg_voiced_samples
                )
                if final_text:
                    emit(
                        {
                            "event": "final",
                            "session_id": session_id,
                            "utterance_id": utterance_id,
                            "text": final_text,
                        }
                    )
                    state["last_final_text"] = final_text
                    state["utterance_index"] += 1
                    utterance_id = self._next_utterance_id(session_id, state)
                state["last_partial"] = ""
                state["samples_after_vad_final"] = 0
                if stream is not None and self.online_recognizer is not None:
                    self.online_recognizer.reset(stream)

    def stop_session(self, session_id: str) -> None:
        state = self.sessions.pop(session_id, None)
        if state is None:
            return
        utterance_id = self._next_utterance_id(session_id, state)
        stream = state["stream"]
        has_fresh_tail = state["samples_after_vad_final"] >= MIN_TAIL_SAMPLES
        if stream is not None and self.online_recognizer is not None and has_fresh_tail:
            stream.input_finished()
            while self.online_recognizer.is_ready(stream):
                self.online_recognizer.decode_stream(stream)
            tail_partial = str(self.online_recognizer.get_result(stream) or "").strip()
            if tail_partial:
                state["last_partial"] = tail_partial

        vad = state["vad"]
        emitted_vad_final = False
        if vad is not None:
            vad_buf: List[float] = state["vad_buf"]
            win: int = state["vad_window_size"]
            if vad_buf:
                padded = vad_buf + [0.0] * (win - len(vad_buf))
                vad.accept_waveform(padded)
                vad_buf.clear()
            vad.flush()
            while not vad.empty():
                seg_samples = list(vad.front.samples)
                vad.pop()
                fallback_text = state["last_partial"] if has_fresh_tail else ""
                raw_final = self._run_offline_final(seg_samples, fallback_text, state["lang"])
                seg_voiced_samples = max(state["samples_after_vad_final"], len(seg_samples))
                final_text = dedupe_adjacent_final(
                    state["last_final_text"], raw_final, seg_voiced_samples
                )
                if final_text:
                    emitted_vad_final = True
                    emit(
                        {
                            "event": "final",
                            "session_id": session_id,
                            "utterance_id": utterance_id,
                            "text": final_text,
                        }
                    )
                    state["last_final_text"] = final_text
                    state["utterance_index"] += 1
                    utterance_id = self._next_utterance_id(session_id, state)
                state["last_partial"] = ""
                state["samples_after_vad_final"] = 0

            # When VAD is active, never re-emit already-finalized text or feed trailing silence.
            if not emitted_vad_final and has_fresh_tail and state["last_partial"]:
                final_text = dedupe_adjacent_final(
                    state["last_final_text"], state["last_partial"], state["samples_after_vad_final"]
                )
                if final_text:
                    emit(
                        {
                            "event": "final",
                            "session_id": session_id,
                            "utterance_id": utterance_id,
                            "text": final_text,
                        }
                    )
                    state["last_final_text"] = final_text
        else:
            fallback_samples = state["fallback_samples"]
            samples_list = list(fallback_samples) if fallback_samples is not None else []
            if (samples_list and has_fresh_tail) or (has_fresh_tail and state["last_partial"]):
                raw_final = self._run_offline_final(
                    samples_list, state["last_partial"], state["lang"]
                )
                final_text = dedupe_adjacent_final(
                    state["last_final_text"], raw_final, state["samples_after_vad_final"]
                )
                if final_text:
                    emit(
                        {
                            "event": "final",
                            "session_id": session_id,
                            "utterance_id": utterance_id,
                            "text": final_text,
                        }
                    )
        emit({"event": "session.ended", "session_id": session_id, "reason": "stopped"})

    def cancel_session(self, session_id: str) -> None:
        self.sessions.pop(session_id, None)
        emit({"event": "session.ended", "session_id": session_id, "reason": "cancelled"})


def _clean_asr_text(raw: str) -> str:
    return _SENSEVOICE_TAG_RE.sub("", raw or "").strip()


def _join_chunk_texts(parts: List[str]) -> str:
    out = ""
    for part in parts:
        cleaned = part.strip()
        if not cleaned:
            continue
        if not out:
            out = cleaned
            continue
        if _CJK_CHAR_RE.search(out[-1]) and _CJK_CHAR_RE.search(cleaned[0]):
            out += cleaned
        else:
            out += " " + cleaned
    return out


def transcribe_wav_file(
    models_dir: Path,
    wav_path: Path,
    language: str = "auto",
    segment_seconds: int = 60,
    max_duration_seconds: int = 1800,
) -> Dict[str, Any]:
    """
    Offline local WAV transcription for worker `transcribe_audio` (ADR-0122).
    Expects 16 kHz mono 16-bit PCM WAV extracted by local `ffmpeg`.
    Prefers SenseVoiceSmall offline recognizer and falls back to Paraformer-zh-streaming
    if only Paraformer weights are installed. Zero network/cloud calls.
    """
    if not wav_path.is_file():
        return {"ok": False, "error_code": "ERR_NOT_FOUND", "error": f"WAV file not found: {wav_path}"}

    sv_dir = models_dir / "sensevoice-small"
    sv_model = sv_dir / "model.int8.onnx"
    sv_tok = sv_dir / "tokens.txt"
    has_sv = sv_model.is_file() and sv_tok.is_file()

    pf_dir = models_dir / "paraformer-zh-streaming"
    pf_enc = pf_dir / "encoder.int8.onnx"
    pf_dec = pf_dir / "decoder.int8.onnx"
    pf_tok = pf_dir / "tokens.txt"
    has_pf = pf_enc.is_file() and pf_dec.is_file() and pf_tok.is_file()

    if not has_sv and not has_pf:
        return {
            "ok": False,
            "error_code": "asr_models_missing",
            "error": "No local sherpa-onnx ASR models found in models directory",
        }

    import sherpa_onnx  # type: ignore

    norm_lang = normalize_sensevoice_lang(language)
    cpu_cnt = os.cpu_count() or 2
    num_threads = max(1, min(3, cpu_cnt))

    with wave.open(str(wav_path), "rb") as wf:
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        sample_rate = wf.getframerate()
        total_frames = wf.getnframes()
        if channels != 1 or sampwidth != 2 or sample_rate != SAMPLE_RATE:
            return {
                "ok": False,
                "error_code": "ERR_VALIDATION",
                "error": (
                    f"Expected 16000 Hz mono 16-bit PCM WAV, got "
                    f"{sample_rate} Hz, {channels} ch, {sampwidth * 8}-bit"
                ),
            }

        seg_sec = max(5, min(300, int(segment_seconds)))
        max_dur_sec = max(10, min(3600, int(max_duration_seconds)))
        max_frames = min(total_frames, max_dur_sec * sample_rate)
        seg_frames = seg_sec * sample_rate
        sv_subchunk_frames = MAX_OFFLINE_SUBCHUNK_SECONDS * sample_rate

        model_name: str
        offline_rec: Any = None
        online_rec: Any = None
        if has_sv:
            model_name = "sensevoice-small"
            offline_rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
                model=str(sv_model),
                tokens=str(sv_tok),
                num_threads=num_threads,
                use_itn=True,
                language=norm_lang,
            )
        else:
            model_name = "paraformer-zh-streaming"
            online_rec = sherpa_onnx.OnlineRecognizer.from_paraformer(
                tokens=str(pf_tok),
                encoder=str(pf_enc),
                decoder=str(pf_dec),
                num_threads=max(1, min(2, cpu_cnt)),
                sample_rate=sample_rate,
                feature_dim=80,
                enable_endpoint_detection=False,
            )

        segments: List[Dict[str, Any]] = []
        detected_lang: Optional[str] = None
        offset = 0
        while offset < max_frames:
            end_frame = min(max_frames, offset + seg_frames)
            raw_pcm = wf.readframes(end_frame - offset)
            samples = decode_pcm16_to_floats(raw_pcm)
            if len(samples) >= sample_rate // 10 and compute_pcm_rms(samples) >= RMS_SILENCE_GATE:
                seg_text = ""
                if offline_rec is not None:
                    sub_texts: List[str] = []
                    sub_pos = 0
                    while sub_pos < len(samples):
                        sub_samples = samples[sub_pos : sub_pos + sv_subchunk_frames]
                        sub_pos += sv_subchunk_frames
                        if (
                            len(sub_samples) < sample_rate // 10
                            or compute_pcm_rms(sub_samples) < RMS_SILENCE_GATE
                        ):
                            continue
                        off_stream = offline_rec.create_stream()
                        off_stream.accept_waveform(sample_rate, sub_samples)
                        offline_rec.decode_stream(off_stream)
                        res = getattr(off_stream, "result", None)
                        piece = _clean_asr_text(str(getattr(res, "text", "") or ""))
                        if piece:
                            sub_texts.append(piece)
                        if detected_lang is None:
                            raw_lang = (
                                str(getattr(res, "lang", "") or "")
                                .strip()
                                .lstrip("<|")
                                .rstrip("|>")
                                .strip()
                                .lower()
                            )
                            if raw_lang and raw_lang != "auto":
                                detected_lang = raw_lang
                    seg_text = _join_chunk_texts(sub_texts)
                elif online_rec is not None:
                    stream = online_rec.create_stream()
                    step = sample_rate // 2
                    for pos in range(0, len(samples), step):
                        stream.accept_waveform(sample_rate, samples[pos : pos + step])
                        while online_rec.is_ready(stream):
                            online_rec.decode_stream(stream)
                    stream.input_finished()
                    while online_rec.is_ready(stream):
                        online_rec.decode_stream(stream)
                    seg_text = _clean_asr_text(str(online_rec.get_result(stream) or ""))
                if seg_text:
                    segments.append(
                        {
                            "start_sec": round(offset / float(sample_rate), 2),
                            "end_sec": round(end_frame / float(sample_rate), 2),
                            "text": seg_text,
                        }
                    )
            offset = end_frame

        effective_lang = norm_lang if norm_lang != "auto" else (detected_lang or "auto")
        return {
            "ok": True,
            "model": model_name,
            "language": effective_lang,
            "duration_sec": round(max_frames / float(sample_rate), 2),
            "segments": segments,
        }


def _run_transcribe_wav_cli(argv: List[str]) -> int:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--transcribe-wav", required=True)
    parser.add_argument("--models-dir", default=os.environ.get("AILORA_VOICE_MODELS_DIR", ""))
    parser.add_argument("--language", default="auto")
    parser.add_argument("--segment-seconds", type=int, default=60)
    parser.add_argument("--max-duration-seconds", type=int, default=1800)
    args = parser.parse_args(argv)
    if not args.models_dir:
        emit({"ok": False, "error_code": "asr_models_missing", "error": "Missing --models-dir"})
        return 2
    try:
        result = transcribe_wav_file(
            models_dir=Path(args.models_dir),
            wav_path=Path(args.transcribe_wav),
            language=args.language,
            segment_seconds=args.segment_seconds,
            max_duration_seconds=args.max_duration_seconds,
        )
        emit(result)
        return 0 if result.get("ok") else 1
    except Exception as exc:
        emit({"ok": False, "error_code": "ERR_INTERNAL", "error": str(exc)})
        return 1


def main() -> int:
    # Ensure UTF-8 NDJSON stdio on Windows regardless of legacy cp1252/gbk console codepages (ADR-0096).
    try:
        if hasattr(sys.stdin, "reconfigure"):
            sys.stdin.reconfigure(encoding="utf-8", errors="replace")
        if hasattr(sys.stdout, "reconfigure"):
            sys.stdout.reconfigure(encoding="utf-8")
        if hasattr(sys.stderr, "reconfigure"):
            sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    if "--transcribe-wav" in sys.argv[1:]:
        return _run_transcribe_wav_cli(sys.argv[1:])

    models_dir_raw = os.environ.get("AILORA_VOICE_MODELS_DIR") or (
        sys.argv[1] if len(sys.argv) > 1 else ""
    )
    if not models_dir_raw:
        emit({"event": "fatal", "message": "Missing models directory argument"})
        return 2

    try:
        engine = VoiceEngine(Path(models_dir_raw))
    except Exception as exc:
        emit(
            {
                "event": "fatal",
                "message": f"Failed to initialize sherpa-onnx engine: {exc}",
            }
        )
        return 1

    emit(
        {
            "event": "ready",
            "pass1": engine.online_recognizer is not None,
            "pass2": bool(engine._has_offline_model or engine.offline_recognizer is not None),
            "vad": engine.vad_config is not None,
        }
    )

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        msg: Any = None
        try:
            msg = json.loads(line)
            cmd = msg.get("cmd")
            if cmd == "ping":
                emit({"event": "pong", "ts": msg.get("ts", 0)})
            elif cmd == "session.start":
                sid = str(msg["session_id"])
                lang = str(msg.get("lang") or "auto")
                hotwords = [str(w) for w in (msg.get("hotwords") or [])]
                emit(engine.start_session(sid, lang, hotwords))
            elif cmd == "audio.chunk":
                engine.push_audio(str(msg["session_id"]), str(msg["pcm_b64"]))
            elif cmd == "session.stop":
                engine.stop_session(str(msg["session_id"]))
            elif cmd == "session.cancel":
                engine.cancel_session(str(msg["session_id"]))
            elif cmd == "shutdown":
                emit({"event": "shutdown.ack"})
                return 0
            else:
                emit({"event": "error", "message": f"Unknown command: {cmd}"})
        except Exception as exc:
            emit(
                {
                    "event": "error",
                    "session_id": msg.get("session_id") if isinstance(msg, dict) else None,
                    "message": str(exc),
                    "trace": traceback.format_exc()[-400:],
                }
            )
    return 0


if __name__ == "__main__":
    sys.exit(main())
