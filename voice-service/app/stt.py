"""Offline speech recognition backed by faster-whisper."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Optional
import threading
import numpy as np


SUPPORTED_WHISPER_SIZES = ("tiny", "tiny.en", "base", "base.en", "small", "small.en")


@dataclass(frozen=True)
class TranscriptionResult:
    text: str
    language: str
    duration_seconds: float
    model_size: str


def pcm16_bytes_to_float32(pcm_bytes: bytes) -> np.ndarray:
    """Convert signed 16-bit little-endian PCM bytes to float32 in [-1.0, 1.0]."""
    if not pcm_bytes:
        return np.zeros(0, dtype=np.float32)
    usable_len = len(pcm_bytes) - (len(pcm_bytes) % 2)
    if usable_len <= 0:
        return np.zeros(0, dtype=np.float32)
    int16_arr = np.frombuffer(pcm_bytes[:usable_len], dtype="<i2")
    return (int16_arr.astype(np.float32) / 32768.0).clip(-1.0, 1.0)


def resample_linear(audio: np.ndarray, source_rate: int, target_rate: int = 16000) -> np.ndarray:
    """Lightweight linear resampler for non-16kHz microphone capture."""
    if len(audio) == 0 or source_rate == target_rate or source_rate <= 0:
        return audio
    ratio = target_rate / float(source_rate)
    target_len = max(1, int(round(len(audio) * ratio)))
    x_old = np.linspace(0.0, 1.0, num=len(audio), endpoint=False)
    x_new = np.linspace(0.0, 1.0, num=target_len, endpoint=False)
    return np.interp(x_new, x_old, audio).astype(np.float32)


def _default_model_factory(
    model_size: str,
    device: str,
    compute_type: str,
    download_root: Path,
    local_files_only: bool,
):
    from faster_whisper import WhisperModel

    try:
        return WhisperModel(
            model_size,
            device=device,
            compute_type=compute_type,
            download_root=str(download_root),
            local_files_only=local_files_only,
        )
    except Exception:
        # Fallback to CPU int8 if CUDA libraries are unavailable on host
        if device != "cpu":
            return WhisperModel(
                model_size,
                device="cpu",
                compute_type="int8",
                download_root=str(download_root),
                local_files_only=local_files_only,
            )
        raise


class WhisperSTTService:
    """Loads faster-whisper once and caches model instances per configured size."""

    def __init__(
        self,
        model_size: str = "base",
        device: str = "cpu",
        compute_type: str = "int8",
        models_dir: Path | str = "./models/whisper",
        local_files_only: bool = True,
        model_factory: Optional[Callable] = None,
    ) -> None:
        self.default_model_size = model_size
        self.device = device
        self.compute_type = compute_type
        self.models_dir = Path(models_dir)
        self.local_files_only = local_files_only
        self._model_factory = model_factory or _default_model_factory
        self._models: dict[str, object] = {}
        self._lock = threading.Lock()

    def load_model(self, model_size: Optional[str] = None):
        target_size = (model_size or self.default_model_size).strip()
        if target_size not in SUPPORTED_WHISPER_SIZES:
            raise ValueError(
                f"Unsupported Whisper model size '{target_size}'. "
                f"Supported: {', '.join(SUPPORTED_WHISPER_SIZES)}"
            )

        with self._lock:
            if target_size not in self._models:
                self.models_dir.mkdir(parents=True, exist_ok=True)
                self._models[target_size] = self._model_factory(
                    target_size,
                    self.device,
                    self.compute_type,
                    self.models_dir,
                    self.local_files_only,
                )
            return self._models[target_size]

    def is_loaded(self, model_size: Optional[str] = None) -> bool:
        target_size = (model_size or self.default_model_size).strip()
        return target_size in self._models

    def loaded_models(self) -> list[str]:
        return sorted(self._models.keys())

    def transcribe_pcm16(
        self,
        pcm_bytes: bytes,
        sample_rate: int = 16000,
        model_size: Optional[str] = None,
        language: Optional[str] = "en",
    ) -> TranscriptionResult:
        target_size = (model_size or self.default_model_size).strip()
        audio = pcm16_bytes_to_float32(pcm_bytes)
        if len(audio) == 0:
            return TranscriptionResult(
                text="",
                language=language or "en",
                duration_seconds=0.0,
                model_size=target_size,
            )

        if sample_rate != 16000:
            audio = resample_linear(audio, sample_rate, 16000)

        duration_seconds = float(len(audio) / 16000.0)
        # Skip negligible clicks (<100ms) or near-silence
        if duration_seconds < 0.1 or float(np.max(np.abs(audio))) < 0.002:
            return TranscriptionResult(
                text="",
                language=language or "en",
                duration_seconds=duration_seconds,
                model_size=target_size,
            )

        model = self.load_model(target_size)
        segments, info = model.transcribe(
            audio,
            language=language,
            vad_filter=True,
            beam_size=1,
        )
        text = " ".join(
            segment.text.strip() for segment in segments if getattr(segment, "text", "").strip()
        ).strip()
        detected_lang = getattr(info, "language", None) or language or "en"
        return TranscriptionResult(
            text=text,
            language=detected_lang,
            duration_seconds=duration_seconds,
            model_size=target_size,
        )
