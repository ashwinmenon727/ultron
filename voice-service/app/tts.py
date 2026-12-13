"""Offline text-to-speech synthesis on CPU backed by Piper."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterator, Optional
import threading


@dataclass(frozen=True)
class SynthesizedChunk:
    pcm_bytes: bytes
    sample_rate: int
    channels: int
    sample_width: int


def _default_voice_loader(model_path: Path, config_path: Optional[Path]):
    from piper_tts import PiperVoice

    return PiperVoice.load(
        model_path=model_path,
        config_path=config_path,
        use_cuda=False,
    )


def _build_synthesis_config(speech_rate: float, volume: float):
    from piper_tts import SynthesisConfig

    clamped_rate = min(max(float(speech_rate), 0.5), 2.0)
    clamped_volume = min(max(float(volume), 0.0), 1.5)
    # Piper length_scale > 1.0 slows speech, < 1.0 speeds up
    length_scale = round(1.0 / clamped_rate, 3)
    return SynthesisConfig(
        length_scale=length_scale,
        volume=clamped_volume,
        normalize_audio=True,
    )


class PiperTTSService:
    """Loads Piper ONNX voices once on CPU and streams PCM int16 audio chunks."""

    def __init__(
        self,
        models_dir: Path | str = "./models/piper",
        default_voice: str = "en_US-lessac-medium",
        voice_loader: Optional[Callable] = None,
        syn_config_factory: Optional[Callable] = None,
    ) -> None:
        self.models_dir = Path(models_dir)
        self.default_voice = default_voice
        self._voice_loader = voice_loader or _default_voice_loader
        self._syn_config_factory = syn_config_factory or _build_synthesis_config
        self._voices: dict[str, object] = {}
        self._lock = threading.Lock()

    def list_available_voices(self) -> list[str]:
        if not self.models_dir.exists():
            return []
        return sorted(path.stem for path in self.models_dir.glob("*.onnx"))

    def resolve_voice_paths(self, voice_name: Optional[str] = None) -> tuple[Path, Optional[Path]]:
        target = (voice_name or self.default_voice).strip()
        model_path = self.models_dir / f"{target}.onnx"
        if not model_path.exists():
            raise FileNotFoundError(
                f"Piper voice model '{target}.onnx' not found in {self.models_dir}."
            )
        config_path = self.models_dir / f"{target}.onnx.json"
        return model_path, (config_path if config_path.exists() else None)

    def load_voice(self, voice_name: Optional[str] = None):
        target = (voice_name or self.default_voice).strip()
        with self._lock:
            if target not in self._voices:
                model_path, config_path = self.resolve_voice_paths(target)
                self._voices[target] = self._voice_loader(model_path, config_path)
            return self._voices[target]

    def loaded_voices(self) -> list[str]:
        return sorted(self._voices.keys())

    def synthesize_stream(
        self,
        text: str,
        voice_name: Optional[str] = None,
        speech_rate: float = 1.0,
        volume: float = 1.0,
        cancel_event: Optional[threading.Event] = None,
    ) -> Iterator[SynthesizedChunk]:
        cleaned = (text or "").strip()
        if not cleaned:
            return

        voice = self.load_voice(voice_name)
        syn_config = self._syn_config_factory(speech_rate, volume)

        for chunk in voice.synthesize(cleaned, syn_config=syn_config):
            if cancel_event is not None and cancel_event.is_set():
                break
            pcm_bytes = chunk.audio_int16_bytes
            if not pcm_bytes:
                continue
            yield SynthesizedChunk(
                pcm_bytes=pcm_bytes,
                sample_rate=int(chunk.sample_rate),
                channels=int(getattr(chunk, "sample_channels", 1)),
                sample_width=int(getattr(chunk, "sample_width", 2)),
            )

    def synthesize_all(
        self,
        text: str,
        voice_name: Optional[str] = None,
        speech_rate: float = 1.0,
        volume: float = 1.0,
    ) -> Optional[SynthesizedChunk]:
        chunks = list(
            self.synthesize_stream(
                text=text,
                voice_name=voice_name,
                speech_rate=speech_rate,
                volume=volume,
            )
        )
        if not chunks:
            return None
        return SynthesizedChunk(
            pcm_bytes=b"".join(c.pcm_bytes for c in chunks),
            sample_rate=chunks[0].sample_rate,
            channels=chunks[0].channels,
            sample_width=chunks[0].sample_width,
        )
