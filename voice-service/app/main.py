"""FastAPI offline voice service for ULTRON (faster-whisper + Piper)."""

from __future__ import annotations

from contextlib import asynccontextmanager
from typing import Optional
import asyncio
import base64
import json
import threading

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from .config import VoiceServiceConfig, load_config
from .core_adapter import UltronCoreAdapter
from .stt import SUPPORTED_WHISPER_SIZES, WhisperSTTService
from .tts import PiperTTSService
from .wakeword import WakeStreamSession, WakeWordDetector


class TranscribeRequest(BaseModel):
    audioBase64: str = Field(..., min_length=1)
    sampleRate: int = Field(default=16000, ge=8000, le=96000)
    modelSize: Optional[str] = None
    language: Optional[str] = "en"


class SynthesizeRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=4000)
    voice: Optional[str] = None
    speechRate: float = Field(default=1.0, ge=0.5, le=2.0)
    volume: float = Field(default=1.0, ge=0.0, le=1.5)


class CoreChatRequest(BaseModel):
    message: str = Field(..., min_length=1, max_length=4000)
    sessionId: Optional[str] = None


def create_voice_app(
    config: Optional[VoiceServiceConfig] = None,
    stt_service: Optional[WhisperSTTService] = None,
    tts_service: Optional[PiperTTSService] = None,
    core_adapter: Optional[UltronCoreAdapter] = None,
) -> FastAPI:
    cfg = config or load_config()
    stt = stt_service or WhisperSTTService(
        model_size=cfg.whisper_model_size,
        device=cfg.whisper_device,
        compute_type=cfg.whisper_compute_type,
        models_dir=cfg.whisper_models_dir,
        local_files_only=cfg.whisper_local_files_only,
    )
    tts = tts_service or PiperTTSService(
        models_dir=cfg.piper_models_dir,
        default_voice=cfg.piper_default_voice,
    )
    wakeword = WakeWordDetector(
        models_dir=cfg.wakeword_models_dir,
        threshold=cfg.wakeword_threshold,
        cooldown_sec=cfg.wakeword_cooldown_sec,
    )
    core = core_adapter or UltronCoreAdapter(base_url=cfg.ultron_core_url)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if cfg.preload_models:
            try:
                await run_in_threadpool(stt.load_model, cfg.whisper_model_size)
            except Exception as exc:
                print(f"[ULTRON VOICE] Whisper preload deferred ({exc})")
            try:
                await run_in_threadpool(tts.load_voice, cfg.piper_default_voice)
            except Exception as exc:
                print(f"[ULTRON VOICE] Piper preload deferred ({exc})")
        try:
            await run_in_threadpool(wakeword.initialize, tts)
        except Exception as exc:
            print(f"[ULTRON VOICE] Wakeword init deferred ({exc})")
        yield

    app = FastAPI(title="ULTRON Offline Voice Service", version="0.1.0", lifespan=lifespan)
    app.state.stt = stt
    app.state.tts = tts
    app.state.wakeword = wakeword
    app.state.core = core
    app.state.config = cfg

    @app.get("/health")
    def health():
        available_voices = tts.list_available_voices()
        whisper_loaded = stt.loaded_models()
        piper_loaded = tts.loaded_voices()
        ww_status = wakeword.status()
        return {
            "ok": True,
            "offline": True,
            "whisper": {
                "defaultModel": stt.default_model_size,
                "loadedModels": whisper_loaded,
                "device": stt.device,
                "computeType": stt.compute_type,
                "localFilesOnly": stt.local_files_only,
            },
            "piper": {
                "defaultVoice": tts.default_voice,
                "loadedVoices": piper_loaded,
                "availableVoices": available_voices,
            },
            "wakeword": ww_status,
            "offlineReady": len(available_voices) > 0,
        }

    @app.get("/wakeword/status")
    def wakeword_status():
        wakeword.initialize(tts)
        return {"ok": True, **wakeword.status()}

    @app.post("/wakeword/enroll")
    async def wakeword_enroll(req: TranscribeRequest):
        try:
            pcm_bytes = base64.b64decode(req.audioBase64, validate=True)
            count = await run_in_threadpool(wakeword.enroll_pcm16, pcm_bytes, req.sampleRate)
            return {"ok": True, "templateCount": count, **wakeword.status()}
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Wakeword enrollment failed: {exc}") from exc

    @app.get("/voices")
    def voices():
        return {
            "ok": True,
            "whisperModels": list(SUPPORTED_WHISPER_SIZES),
            "loadedWhisperModels": stt.loaded_models(),
            "piperVoices": tts.list_available_voices(),
            "defaultWhisperModel": stt.default_model_size,
            "defaultPiperVoice": tts.default_voice,
        }

    @app.post("/stt/transcribe")
    async def transcribe(req: TranscribeRequest):
        try:
            pcm_bytes = base64.b64decode(req.audioBase64, validate=True)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid base64 audio: {exc}") from exc

        try:
            result = await run_in_threadpool(
                stt.transcribe_pcm16,
                pcm_bytes,
                req.sampleRate,
                req.modelSize,
                req.language,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=503, detail=f"Speech recognition failed: {exc}") from exc

        return {
            "ok": True,
            "text": result.text,
            "language": result.language,
            "durationSeconds": result.duration_seconds,
            "modelSize": result.model_size,
        }

    @app.post("/tts/synthesize")
    async def synthesize(req: SynthesizeRequest):
        try:
            audio = await run_in_threadpool(
                tts.synthesize_all,
                req.text,
                req.voice,
                req.speechRate,
                req.volume,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=503, detail=f"Speech synthesis failed: {exc}") from exc

        if audio is None:
            raise HTTPException(status_code=400, detail="No audio generated for empty input.")

        return {
            "ok": True,
            "audioBase64": base64.b64encode(audio.pcm_bytes).decode("ascii"),
            "sampleRate": audio.sample_rate,
            "channels": audio.channels,
            "sampleWidth": audio.sample_width,
        }

    @app.post("/core/chat")
    async def core_chat(req: CoreChatRequest):
        try:
            result = await core.send_message(req.message, session_id=req.sessionId)
            return {
                "ok": True,
                "reply": result.reply,
                "sessionId": result.session_id,
                "model": result.model,
            }
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=503, detail=f"ULTRON core unavailable: {exc}") from exc

    @app.websocket("/ws/voice")
    async def ws_voice(websocket: WebSocket):
        await websocket.accept()
        session_cfg = {
            "whisperModel": stt.default_model_size,
            "voiceModel": tts.default_voice,
            "speechRate": 1.0,
            "volume": 1.0,
        }
        audio_buffer = bytearray()
        audio_sample_rate = 16000
        wake_session = WakeStreamSession(wakeword)
        active_tts_cancel: Optional[threading.Event] = None
        active_tts_task: Optional[asyncio.Task] = None

        async def cancel_active_tts():
            nonlocal active_tts_cancel, active_tts_task
            if active_tts_cancel is not None:
                active_tts_cancel.set()
            if active_tts_task is not None and not active_tts_task.done():
                try:
                    await asyncio.wait_for(active_tts_task, timeout=1.0)
                except Exception:
                    active_tts_task.cancel()
            active_tts_cancel = None
            active_tts_task = None

        async def stream_tts_job(
            request_id: str,
            text: str,
            voice_model: str,
            speech_rate: float,
            volume: float,
            cancel_event: threading.Event,
        ):
            loop = asyncio.get_running_loop()
            queue: asyncio.Queue = asyncio.Queue()

            def producer():
                try:
                    for chunk in tts.synthesize_stream(
                        text=text,
                        voice_name=voice_model,
                        speech_rate=speech_rate,
                        volume=volume,
                        cancel_event=cancel_event,
                    ):
                        if cancel_event.is_set():
                            break
                        loop.call_soon_threadsafe(queue.put_nowait, ("chunk", chunk))
                except Exception as exc:
                    loop.call_soon_threadsafe(queue.put_nowait, ("error", str(exc)))
                finally:
                    loop.call_soon_threadsafe(queue.put_nowait, ("done", None))

            worker_future = loop.run_in_executor(None, producer)
            try:
                while True:
                    kind, payload = await queue.get()
                    if kind == "chunk":
                        if cancel_event.is_set():
                            continue
                        await websocket.send_text(
                            json.dumps(
                                {
                                    "type": "tts_chunk",
                                    "requestId": request_id,
                                    "data": base64.b64encode(payload.pcm_bytes).decode("ascii"),
                                    "sampleRate": payload.sample_rate,
                                    "channels": payload.channels,
                                }
                            )
                        )
                    elif kind == "error":
                        await websocket.send_text(
                            json.dumps({"type": "error", "requestId": request_id, "message": payload})
                        )
                    elif kind == "done":
                        await websocket.send_text(
                            json.dumps(
                                {
                                    "type": "tts_done",
                                    "requestId": request_id,
                                    "interrupted": cancel_event.is_set(),
                                }
                            )
                        )
                        break
            finally:
                await worker_future

        try:
            while True:
                raw = await websocket.receive_text()
                msg = json.loads(raw)
                msg_type = msg.get("type")

                if msg_type == "config":
                    if msg.get("whisperModel") in SUPPORTED_WHISPER_SIZES:
                        session_cfg["whisperModel"] = msg["whisperModel"]
                    if isinstance(msg.get("voiceModel"), str) and msg["voiceModel"].strip():
                        session_cfg["voiceModel"] = msg["voiceModel"].strip()
                    if msg.get("speechRate") is not None:
                        session_cfg["speechRate"] = float(msg["speechRate"])
                    if msg.get("volume") is not None:
                        session_cfg["volume"] = float(msg["volume"])
                    await websocket.send_text(json.dumps({"type": "config_ack", "config": session_cfg}))

                elif msg_type == "wake_reset":
                    wake_session.reset()

                elif msg_type == "wake_chunk":
                    chunk_b64 = msg.get("data", "")
                    sr = int(msg.get("sampleRate") or 16000)
                    if chunk_b64:
                        res = await run_in_threadpool(
                            wake_session.feed_pcm16,
                            base64.b64decode(chunk_b64),
                            sr,
                        )
                        if res.detected:
                            await websocket.send_text(
                                json.dumps(
                                    {
                                        "type": "wake_detected",
                                        "keyword": res.keyword,
                                        "confidence": res.confidence,
                                        "engine": res.engine,
                                    }
                                )
                            )

                elif msg_type == "audio_start":
                    audio_buffer.clear()
                    audio_sample_rate = int(msg.get("sampleRate") or 16000)

                elif msg_type == "audio_chunk":
                    chunk_b64 = msg.get("data", "")
                    if chunk_b64:
                        audio_buffer.extend(base64.b64decode(chunk_b64))

                elif msg_type == "audio_end":
                    pcm = bytes(audio_buffer)
                    audio_buffer.clear()
                    try:
                        result = await run_in_threadpool(
                            stt.transcribe_pcm16,
                            pcm,
                            audio_sample_rate,
                            session_cfg["whisperModel"],
                            "en",
                        )
                        await websocket.send_text(
                            json.dumps(
                                {
                                    "type": "transcript",
                                    "text": result.text,
                                    "language": result.language,
                                    "durationSeconds": result.duration_seconds,
                                    "modelSize": result.model_size,
                                }
                            )
                        )
                    except Exception as exc:
                        await websocket.send_text(
                            json.dumps({"type": "error", "message": f"STT error: {exc}"})
                        )

                elif msg_type == "tts_synthesize":
                    await cancel_active_tts()
                    req_id = str(msg.get("requestId") or "tts-0")
                    text = str(msg.get("text") or "").strip()
                    if not text:
                        await websocket.send_text(
                            json.dumps({"type": "tts_done", "requestId": req_id, "interrupted": False})
                        )
                        continue
                    active_tts_cancel = threading.Event()
                    active_tts_task = asyncio.create_task(
                        stream_tts_job(
                            request_id=req_id,
                            text=text,
                            voice_model=msg.get("voiceModel") or session_cfg["voiceModel"],
                            speech_rate=float(msg.get("speechRate", session_cfg["speechRate"])),
                            volume=float(msg.get("volume", session_cfg["volume"])),
                            cancel_event=active_tts_cancel,
                        )
                    )

                elif msg_type == "interrupt":
                    await cancel_active_tts()
                    await websocket.send_text(json.dumps({"type": "interrupted"}))
        except WebSocketDisconnect:
            await cancel_active_tts()

    return app


app = create_voice_app()
