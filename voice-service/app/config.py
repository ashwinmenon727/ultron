"""Configuration for the offline ULTRON Voice Service."""

from dataclasses import dataclass
from pathlib import Path
import os


SERVICE_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_MODELS_DIR = SERVICE_ROOT / "models"


@dataclass(frozen=True)
class VoiceServiceConfig:
    host: str = os.getenv("VOICE_HOST", "127.0.0.1")
    port: int = int(os.getenv("VOICE_PORT", "4200"))
    whisper_model_size: str = os.getenv("WHISPER_MODEL_SIZE", "base")
    whisper_device: str = os.getenv("WHISPER_DEVICE", "cpu")
    whisper_compute_type: str = os.getenv("WHISPER_COMPUTE_TYPE", "int8")
    whisper_models_dir: Path = Path(
        os.getenv("WHISPER_MODELS_DIR", str(DEFAULT_MODELS_DIR / "whisper"))
    )
    whisper_local_files_only: bool = (
        os.getenv("WHISPER_LOCAL_FILES_ONLY", "true").lower() != "false"
    )
    piper_models_dir: Path = Path(
        os.getenv("PIPER_MODELS_DIR", str(DEFAULT_MODELS_DIR / "piper"))
    )
    piper_default_voice: str = os.getenv("PIPER_VOICE", "en_US-lessac-medium")
    wakeword_models_dir: Path = Path(
        os.getenv("WAKEWORD_MODELS_DIR", str(DEFAULT_MODELS_DIR / "wakeword"))
    )
    wakeword_threshold: float = float(os.getenv("WAKEWORD_THRESHOLD", "0.85"))
    wakeword_cooldown_sec: float = float(os.getenv("WAKEWORD_COOLDOWN_SEC", "1.8"))
    ultron_core_url: str = os.getenv("ULTRON_CORE_URL", "http://127.0.0.1:4100").rstrip("/")
    preload_models: bool = os.getenv("VOICE_PRELOAD_MODELS", "true").lower() != "false"


def load_config() -> VoiceServiceConfig:
    return VoiceServiceConfig()
