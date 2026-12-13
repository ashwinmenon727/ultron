"""Pytest suite for ULTRON offline voice service (STT, TTS, Core Adapter, WebSocket)."""

from __future__ import annotations

from dataclasses import dataclass
import base64
import json
from pathlib import Path
import sys
import threading

import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient

SERVICE_ROOT = Path(__file__).resolve().parent.parent
if str(SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVICE_ROOT))

from app.config import VoiceServiceConfig
from app.core_adapter import UltronCoreAdapter
from app.main import create_voice_app
from app.stt import WhisperSTTService, pcm16_bytes_to_float32
from app.tts import PiperTTSService


@dataclass
class _FakeSegment:
    text: str


@dataclass
class _FakeInfo:
    language: str = "en"


class _FakeWhisperModel:
    def __init__(self) -> None:
        self.calls: list[dict] = []

    def transcribe(self, audio, language="en", vad_filter=True, beam_size=1):
        self.calls.append(
            {
                "samples": len(audio),
                "language": language,
                "vad_filter": vad_filter,
                "beam_size": beam_size,
            }
        )
        return [_FakeSegment("Hello Ultron,"), _FakeSegment("check my schedule.")], _FakeInfo("en")


@dataclass
class _FakePiperChunk:
    audio_int16_bytes: bytes
    sample_rate: int = 22050
    sample_channels: int = 1
    sample_width: int = 2


class _FakePiperVoice:
    def __init__(self) -> None:
        self.calls: list[tuple[str, object]] = []

    def synthesize(self, text: str, syn_config=None):
        self.calls.append((text, syn_config))
        # Yield two PCM16 chunks per sentence to exercise streaming
        samples = (np.ones(440, dtype=np.int16) * 1000).tobytes()
        yield _FakePiperChunk(audio_int16_bytes=samples)
        yield _FakePiperChunk(audio_int16_bytes=samples)


def _make_sine_pcm16(duration_s: float = 0.5, sample_rate: int = 16000) -> bytes:
    t = np.linspace(0.0, duration_s, int(sample_rate * duration_s), endpoint=False)
    wave = (np.sin(2.0 * np.pi * 440.0 * t) * 12000.0).astype("<i2")
    return wave.tobytes()


def test_whisper_stt_loads_once_and_transcribes_pcm16(tmp_path):
    created_models = []
    fake_model = _FakeWhisperModel()

    def model_factory(size, device, compute_type, download_root, local_files_only):
        created_models.append((size, device, compute_type, local_files_only))
        return fake_model

    stt = WhisperSTTService(
        model_size="base",
        device="cpu",
        compute_type="int8",
        models_dir=tmp_path,
        local_files_only=True,
        model_factory=model_factory,
    )

    pcm = _make_sine_pcm16(0.4, 16000)
    r1 = stt.transcribe_pcm16(pcm, sample_rate=16000)
    r2 = stt.transcribe_pcm16(pcm, sample_rate=48000)  # exercises resampler

    assert r1.text == "Hello Ultron, check my schedule."
    assert r1.language == "en"
    assert r2.text == "Hello Ultron, check my schedule."
    # Loaded once at first use and cached for reuse
    assert len(created_models) == 1
    assert created_models[0] == ("base", "cpu", "int8", True)
    assert len(fake_model.calls) == 2

    # Silence/empty returns empty transcript without calling model
    silent = stt.transcribe_pcm16(b"\x00\x00" * 3200, sample_rate=16000)
    assert silent.text == ""
    assert len(fake_model.calls) == 2

    # Invalid model size raises ValueError
    with pytest.raises(ValueError):
        stt.load_model("invalid-size")


def test_piper_tts_streams_chunks_and_supports_cancellation(tmp_path):
    (tmp_path / "en_US-lessac-medium.onnx").write_bytes(b"fake-onnx")
    (tmp_path / "en_US-lessac-medium.onnx.json").write_text("{}", encoding="utf-8")

    loaded = []
    fake_voice = _FakePiperVoice()

    def voice_loader(model_path, config_path):
        loaded.append((model_path.name, config_path.name))
        return fake_voice

    tts = PiperTTSService(
        models_dir=tmp_path,
        default_voice="en_US-lessac-medium",
        voice_loader=voice_loader,
    )

    assert tts.list_available_voices() == ["en_US-lessac-medium"]

    chunks = list(tts.synthesize_stream("Systems online.", speech_rate=1.25, volume=0.9))
    assert len(chunks) == 2
    assert chunks[0].sample_rate == 22050
    assert len(loaded) == 1

    # Second synthesis reuses cached PiperVoice
    full = tts.synthesize_all("Ready.")
    assert full is not None
    assert len(full.pcm_bytes) == len(chunks[0].pcm_bytes) * 2
    assert len(loaded) == 1

    # Cancellation stops streaming immediately
    cancel = threading.Event()
    cancel.set()
    aborted_chunks = list(tts.synthesize_stream("Should stop.", cancel_event=cancel))
    assert aborted_chunks == []


@pytest.mark.anyio
async def test_ultron_core_adapter_routes_to_existing_api_chat():
    captured_requests = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured_requests.append(
            {
                "method": request.method,
                "url": str(request.url),
                "json": json.loads(request.content.decode("utf-8")),
            }
        )
        return httpx.Response(
            200,
            json={
                "ok": True,
                "reply": "Acknowledged, Operator.",
                "sessionId": "default",
                "model": "qwen3:4b",
            },
        )

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        adapter = UltronCoreAdapter(base_url="http://127.0.0.1:4100", client=client)
        res = await adapter.send_message("Status report", session_id="default")

    assert res.reply == "Acknowledged, Operator."
    assert res.session_id == "default"
    assert res.model == "qwen3:4b"
    assert captured_requests[0]["url"] == "http://127.0.0.1:4100/api/chat"
    assert captured_requests[0]["json"] == {"message": "Status report", "sessionId": "default"}

    with pytest.raises(ValueError):
        await adapter.send_message("   ")


def test_fastapi_endpoints_and_websocket_streaming(tmp_path):
    piper_dir = tmp_path / "piper"
    whisper_dir = tmp_path / "whisper"
    piper_dir.mkdir()
    whisper_dir.mkdir()
    (piper_dir / "en_US-lessac-medium.onnx").write_bytes(b"fake-onnx")

    stt = WhisperSTTService(
        model_size="base",
        models_dir=whisper_dir,
        model_factory=lambda *_args: _FakeWhisperModel(),
    )
    tts = PiperTTSService(
        models_dir=piper_dir,
        default_voice="en_US-lessac-medium",
        voice_loader=lambda *_args: _FakePiperVoice(),
    )
    cfg = VoiceServiceConfig(
        whisper_models_dir=whisper_dir,
        piper_models_dir=piper_dir,
        preload_models=True,
    )
    app = create_voice_app(config=cfg, stt_service=stt, tts_service=tts)

    with TestClient(app) as client:
        health = client.get("/health")
        assert health.status_code == 200
        assert health.json()["offlineReady"] is True

        pcm = _make_sine_pcm16(0.3, 16000)
        b64 = base64.b64encode(pcm).decode("ascii")

        stt_res = client.post("/stt/transcribe", json={"audioBase64": b64, "sampleRate": 16000})
        assert stt_res.status_code == 200
        assert stt_res.json()["text"] == "Hello Ultron, check my schedule."

        tts_res = client.post("/tts/synthesize", json={"text": "Testing offline voice."})
        assert tts_res.status_code == 200
        assert tts_res.json()["sampleRate"] == 22050
        assert len(base64.b64decode(tts_res.json()["audioBase64"])) > 0

        with client.websocket_connect("/ws/voice") as ws:
            ws.send_text(json.dumps({"type": "config", "speechRate": 1.1, "volume": 0.8}))
            ack = json.loads(ws.receive_text())
            assert ack["type"] == "config_ack"
            assert ack["config"]["speechRate"] == 1.1

            ws.send_text(json.dumps({"type": "audio_start", "sampleRate": 16000}))
            ws.send_text(json.dumps({"type": "audio_chunk", "data": b64}))
            ws.send_text(json.dumps({"type": "audio_end"}))
            transcript = json.loads(ws.receive_text())
            assert transcript["type"] == "transcript"
            assert transcript["text"] == "Hello Ultron, check my schedule."

            ws.send_text(json.dumps({"type": "tts_synthesize", "requestId": "req-1", "text": "Hello back."}))
            chunk1 = json.loads(ws.receive_text())
            chunk2 = json.loads(ws.receive_text())
            done = json.loads(ws.receive_text())
            assert chunk1["type"] == "tts_chunk"
            assert chunk2["type"] == "tts_chunk"
            assert done["type"] == "tts_done"
            assert done["interrupted"] is False


def test_wakeword_detector_detects_ultron_and_ignores_other_phrases(tmp_path):
    from app.wakeword import WakeStreamSession, WakeWordDetector
    from app.tts import PiperTTSService

    real_piper_dir = SERVICE_ROOT / "models" / "piper"
    if not (real_piper_dir / "en_US-lessac-medium.onnx").exists():
        pytest.skip("Piper model not present on disk")

    tts = PiperTTSService(models_dir=real_piper_dir, default_voice="en_US-lessac-medium")
    detector = WakeWordDetector(models_dir=tmp_path / "wakeword", threshold=0.85, cooldown_sec=0.2)
    detector.initialize(tts)
    assert detector.status()["ready"] is True

    ultron_audio = tts.synthesize_all("Ultron", speech_rate=0.92)
    other_audio = tts.synthesize_all("Open Visual Studio Code", speech_rate=1.0)
    assert detector.score_pcm16(ultron_audio.pcm_bytes, ultron_audio.sample_rate).detected is True
    assert detector.score_pcm16(other_audio.pcm_bytes, other_audio.sample_rate).detected is False

    # Streaming session chunking should detect 'Ultron' without calling Whisper
    stream = WakeStreamSession(detector)
    hit = False
    raw = ultron_audio.pcm_bytes
    chunk_bytes = 2560 * 2
    for offset in range(0, len(raw), chunk_bytes):
        res = stream.feed_pcm16(raw[offset : offset + chunk_bytes], ultron_audio.sample_rate)
        if res.detected:
            hit = True
            break
    assert hit is True
