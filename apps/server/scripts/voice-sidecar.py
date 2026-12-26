#!/usr/bin/env python3
"""
Ailora Local Voice Input Sidecar (ADR-0095).

Supervised NDJSON stdin/stdout worker running local CPU two-pass ASR via sherpa-onnx:
  - VAD: Silero VAD (silero_vad.onnx)
  - Pass 1 (real-time streaming draft): Paraformer-zh-streaming (encoder/decoder int8 + tokens.txt)
  - Pass 2 (punctuated final): SenseVoiceSmall (model.int8.onnx + tokens.txt)

Zero network listeners, zero audio-to-disk persistence, zero silent cloud fallback.
"""

from __future__ import annotations

from array import array
import base64
import json
import os
import struct
import sys
import traceback
from pathlib import Path
from typing import Any, Dict, List, Optional

SAMPLE_RATE = 16000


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


class VoiceEngine:
    def __init__(self, models_dir: Path) -> None:
        self.models_dir = models_dir
        self.sherpa: Any = None
        self.online_recognizer: Any = None
        self.offline_recognizer: Any = None
        self.vad_config: Any = None
        self.sessions: Dict[str, Dict[str, Any]] = {}
        self._load_models()

    def _load_models(self) -> None:
        import sherpa_onnx  # type: ignore

        self.sherpa = sherpa_onnx
        cpu_cnt = os.cpu_count() or 2
        online_threads = max(1, min(2, cpu_cnt))
        offline_threads = max(1, min(3, cpu_cnt))

        vad_path = self.models_dir / "silero-vad" / "silero_vad.onnx"
        if vad_path.is_file():
            vad_cfg = sherpa_onnx.VadModelConfig()
            vad_cfg.silero_vad.model = str(vad_path)
            vad_cfg.silero_vad.threshold = 0.45
            vad_cfg.silero_vad.min_silence_duration = 1.1
            vad_cfg.silero_vad.min_speech_duration = 0.15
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
                rule3_min_utterance_length=20.0,
            )

        sv_dir = self.models_dir / "sensevoice-small"
        sv_model = sv_dir / "model.int8.onnx"
        sv_tok = sv_dir / "tokens.txt"
        if sv_model.is_file() and sv_tok.is_file():
            self.offline_recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
                model=str(sv_model),
                tokens=str(sv_tok),
                num_threads=offline_threads,
                use_itn=True,
                language="auto",
            )

        if self.online_recognizer is None and self.offline_recognizer is None:
            raise RuntimeError("No local ASR models found in models directory")

    def start_session(self, session_id: str, lang: str, hotwords: List[str]) -> Dict[str, Any]:
        stream = self.online_recognizer.create_stream() if self.online_recognizer else None
        vad = (
            self.sherpa.VoiceActivityDetector(self.vad_config, buffer_size_in_seconds=60.0)
            if self.vad_config is not None
            else None
        )
        vad_window_size = (
            int(getattr(self.vad_config.silero_vad, "window_size", 512) or 512)
            if self.vad_config is not None
            else 512
        )
        self.sessions[session_id] = {
            "lang": lang,
            "hotwords": hotwords,
            "stream": stream,
            "vad": vad,
            "vad_window_size": vad_window_size,
            "vad_buf": [],
            "utterance_index": 1,
            # Compact float32 buffer only when VAD is unavailable; VAD owns speech segmentation.
            "fallback_samples": array("f") if vad is None else None,
            "last_partial": "",
            "speaking": False,
        }
        return {
            "event": "session.ready",
            "session_id": session_id,
            "pass1": self.online_recognizer is not None,
            "pass2": self.offline_recognizer is not None,
        }

    def _run_offline_final(self, samples: List[float], fallback_text: str) -> str:
        if self.offline_recognizer is None or len(samples) < SAMPLE_RATE // 10:
            return fallback_text.strip()
        off_stream = self.offline_recognizer.create_stream()
        off_stream.accept_waveform(SAMPLE_RATE, samples)
        self.offline_recognizer.decode_stream(off_stream)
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

        fallback_samples = state["fallback_samples"]
        if fallback_samples is not None:
            fallback_samples.extend(samples)
        utterance_id = self._next_utterance_id(session_id, state)

        stream = state["stream"]
        if stream is not None and self.online_recognizer is not None:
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
                final_text = self._run_offline_final(seg_samples, state["last_partial"])
                if final_text:
                    emit(
                        {
                            "event": "final",
                            "session_id": session_id,
                            "utterance_id": utterance_id,
                            "text": final_text,
                        }
                    )
                    state["utterance_index"] += 1
                    utterance_id = self._next_utterance_id(session_id, state)
                state["last_partial"] = ""
                if stream is not None and self.online_recognizer is not None:
                    self.online_recognizer.reset(stream)

    def stop_session(self, session_id: str) -> None:
        state = self.sessions.pop(session_id, None)
        if state is None:
            return
        utterance_id = self._next_utterance_id(session_id, state)
        stream = state["stream"]
        if stream is not None and self.online_recognizer is not None:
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
                final_text = self._run_offline_final(seg_samples, state["last_partial"])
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
                    state["utterance_index"] += 1
                    utterance_id = self._next_utterance_id(session_id, state)
                state["last_partial"] = ""

            # When VAD is active, never feed trailing silence to SenseVoice; only surface unfinalized Pass-1 text if any.
            if not emitted_vad_final and state["last_partial"]:
                emit(
                    {
                        "event": "final",
                        "session_id": session_id,
                        "utterance_id": utterance_id,
                        "text": state["last_partial"],
                    }
                )
        else:
            fallback_samples = state["fallback_samples"]
            samples_list = list(fallback_samples) if fallback_samples is not None else []
            if samples_list or state["last_partial"]:
                final_text = self._run_offline_final(samples_list, state["last_partial"])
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
            "pass2": engine.offline_recognizer is not None,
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
