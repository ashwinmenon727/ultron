"""Lightweight local wake-word detector for 'Ultron' backed by openWakeWord ONNX."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Optional
import threading
import time
import numpy as np

from .stt import pcm16_bytes_to_float32, resample_linear


SAMPLE_RATE = 16000
WINDOW_SAMPLES = 22400  # ~1.4s rolling audio window
STRIDE_SAMPLES = 1280   # 80ms frame stride
MIN_CLIP_SAMPLES = 20480
MIN_STREAM_SAMPLES = 9600  # ~0.6s minimum before checking active speech buffer


@dataclass(frozen=True)
class WakeDetectionResult:
    detected: bool
    keyword: str
    confidence: float
    engine: str


class WakeWordDetector:
    """
    Continuous, low-CPU local wake-word engine for 'Ultron':
    1. If custom classifier `ultron.onnx` exists in `models_dir`, runs `openwakeword.model.Model`.
    2. Otherwise uses `openwakeword.utils.AudioFeatures` ONNX speech embeddings matched via
       framewise cosine similarity against Piper-synthesized + user-enrolled templates.
    Zero Whisper calls or cloud audio uploads occur during monitoring.
    """

    def __init__(
        self,
        models_dir: Path | str = "./models/wakeword",
        threshold: float = 0.85,
        cooldown_sec: float = 1.8,
        min_rms: float = 0.012,
    ) -> None:
        self.models_dir = Path(models_dir)
        self.threshold = float(threshold)
        self.cooldown_sec = float(cooldown_sec)
        self.min_rms = float(min_rms)
        self._lock = threading.Lock()
        self._audio_features = None
        self._oww_model = None
        self._templates: list[np.ndarray] = []
        self._engine_name = "uninitialized"
        self._init_error: Optional[str] = None

    def _template_cache_path(self) -> Path:
        return self.models_dir / "ultron_templates.npz"

    def _custom_onnx_path(self) -> Path:
        return self.models_dir / "ultron.onnx"

    def _ensure_features(self):
        if self._audio_features is None:
            from openwakeword.utils import AudioFeatures

            self._audio_features = AudioFeatures(inference_framework="onnx")
        return self._audio_features

    def _embed_int16(self, pcm_int16: np.ndarray) -> np.ndarray:
        af = self._ensure_features()
        clip = pcm_int16
        # Trim leading low-energy silence so spoken 'Ultron' aligns with template start
        active_idx = np.where(np.abs(clip) > 400)[0]
        if len(active_idx) > 0:
            clip = clip[max(0, active_idx[0] - 800) :]
        if len(clip) < MIN_CLIP_SAMPLES:
            clip = np.pad(clip, (0, MIN_CLIP_SAMPLES - len(clip)))
        elif len(clip) > WINDOW_SAMPLES:
            clip = clip[-WINDOW_SAMPLES:]
        feats = af.embed_clips(clip[None, :])[0]  # (n_frames, 96)
        norms = np.linalg.norm(feats, axis=1, keepdims=True) + 1e-8
        return (feats / norms).astype(np.float32)

    def _save_templates(self) -> None:
        self.models_dir.mkdir(parents=True, exist_ok=True)
        arrays = {f"t_{i}": arr for i, arr in enumerate(self._templates)}
        np.savez(self._template_cache_path(), **arrays)

    def initialize(self, tts_service=None) -> None:
        with self._lock:
            if self._engine_name != "uninitialized":
                return
            try:
                custom_onnx = self._custom_onnx_path()
                if custom_onnx.exists():
                    from openwakeword.model import Model

                    self._oww_model = Model(
                        wakeword_models=[str(custom_onnx)],
                        inference_framework="onnx",
                    )
                    self._engine_name = "openwakeword-custom-onnx"
                    return

                self._ensure_features()
                cache_path = self._template_cache_path()
                if cache_path.exists():
                    loaded = np.load(cache_path)
                    self._templates = [loaded[k] for k in loaded.files]

                if not self._templates and tts_service is not None and tts_service.list_available_voices():
                    for phrase, rate in [("Ultron", 0.95), ("Ultron", 1.05), ("Hey Ultron", 1.0)]:
                        audio = tts_service.synthesize_all(phrase, speech_rate=rate)
                        if audio and audio.pcm_bytes:
                            f32 = resample_linear(pcm16_bytes_to_float32(audio.pcm_bytes), audio.sample_rate, SAMPLE_RATE)
                            i16 = (f32 * 32767.0).clip(-32768, 32767).astype(np.int16)
                            self._templates.append(self._embed_int16(i16))
                    if self._templates:
                        self._save_templates()

                self._engine_name = "openwakeword-onnx-embeddings"
            except Exception as exc:
                self._init_error = str(exc)
                self._engine_name = "unavailable"

    def status(self) -> dict:
        return {
            "ready": self._engine_name in ("openwakeword-custom-onnx", "openwakeword-onnx-embeddings")
            and (bool(self._templates) or self._oww_model is not None),
            "engine": self._engine_name,
            "keyword": "ultron",
            "threshold": self.threshold,
            "templateCount": len(self._templates),
            "customOnnxLoaded": self._oww_model is not None,
            "error": self._init_error,
        }

    def enroll_pcm16(self, pcm_bytes: bytes, sample_rate: int = SAMPLE_RATE) -> int:
        self.initialize()
        if self._engine_name == "unavailable":
            raise RuntimeError(self._init_error or "Wake-word detector unavailable")
        f32 = resample_linear(pcm16_bytes_to_float32(pcm_bytes), sample_rate, SAMPLE_RATE)
        i16 = (f32 * 32767.0).clip(-32768, 32767).astype(np.int16)
        with self._lock:
            self._templates.append(self._embed_int16(i16))
            self._save_templates()
            return len(self._templates)

    def score_pcm16(self, pcm_bytes: bytes, sample_rate: int = SAMPLE_RATE) -> WakeDetectionResult:
        self.initialize()
        if not pcm_bytes or self._engine_name == "unavailable":
            return WakeDetectionResult(False, "ultron", 0.0, self._engine_name)

        f32 = resample_linear(pcm16_bytes_to_float32(pcm_bytes), sample_rate, SAMPLE_RATE)
        if len(f32) == 0:
            return WakeDetectionResult(False, "ultron", 0.0, self._engine_name)

        rms = float(np.sqrt(np.mean(f32 * f32)))
        if rms < self.min_rms:
            return WakeDetectionResult(False, "ultron", 0.0, self._engine_name)

        i16 = (f32 * 32767.0).clip(-32768, 32767).astype(np.int16)

        with self._lock:
            if self._oww_model is not None:
                best = 0.0
                for start in range(0, len(i16), STRIDE_SAMPLES):
                    frame = i16[start : start + STRIDE_SAMPLES]
                    if len(frame) < STRIDE_SAMPLES:
                        frame = np.pad(frame, (0, STRIDE_SAMPLES - len(frame)))
                    preds = self._oww_model.predict(frame)
                    for val in preds.values():
                        best = max(best, float(val))
                return WakeDetectionResult(best >= 0.5, "ultron", round(best, 4), self._engine_name)

            if not self._templates:
                return WakeDetectionResult(False, "ultron", 0.0, self._engine_name)

            emb = self._embed_int16(i16)
            best_sim = 0.0
            for tmpl in self._templates:
                L = min(len(emb), len(tmpl))
                if L <= 0:
                    continue
                sim = float(np.mean(np.sum(emb[:L] * tmpl[:L], axis=1)))
                if sim > best_sim:
                    best_sim = sim
            return WakeDetectionResult(
                best_sim >= self.threshold,
                "ultron",
                round(best_sim, 4),
                self._engine_name,
            )


class WakeStreamSession:
    """Rolling audio ring-buffer per WebSocket session for low-latency wake-word detection."""

    def __init__(self, detector: WakeWordDetector) -> None:
        self.detector = detector
        self.buffer = np.zeros(0, dtype=np.int16)
        self.samples_since_eval = 0
        self.last_trigger_at = 0.0

    def reset(self) -> None:
        self.buffer = np.zeros(0, dtype=np.int16)
        self.samples_since_eval = 0

    def feed_pcm16(self, pcm_bytes: bytes, sample_rate: int = SAMPLE_RATE) -> WakeDetectionResult:
        if not pcm_bytes:
            return WakeDetectionResult(False, "ultron", 0.0, self.detector._engine_name)

        now = time.monotonic()
        if now - self.last_trigger_at < self.detector.cooldown_sec:
            return WakeDetectionResult(False, "ultron", 0.0, self.detector._engine_name)

        f32 = resample_linear(pcm16_bytes_to_float32(pcm_bytes), sample_rate, SAMPLE_RATE)
        i16 = (f32 * 32767.0).clip(-32768, 32767).astype(np.int16)
        if len(i16) == 0:
            return WakeDetectionResult(False, "ultron", 0.0, self.detector._engine_name)

        self.buffer = np.concatenate([self.buffer, i16])[-WINDOW_SAMPLES:]
        self.samples_since_eval += len(i16)

        if len(self.buffer) < MIN_STREAM_SAMPLES or self.samples_since_eval < STRIDE_SAMPLES:
            return WakeDetectionResult(False, "ultron", 0.0, self.detector._engine_name)

        self.samples_since_eval = 0
        res = self.detector.score_pcm16(self.buffer.tobytes(), SAMPLE_RATE)
        if res.detected:
            self.last_trigger_at = now
            self.reset()
        return res
