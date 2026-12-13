"""Thin adapter connecting the Python voice service to ULTRON's existing Node/Express core.

Assumption about existing ULTRON core interface:
- The existing ULTRON intelligence core runs locally via Express on `ULTRON_CORE_URL`
  (default `http://127.0.0.1:4100`) and exposes `POST /api/chat` accepting JSON
  `{ "message": string, "sessionId"?: string }` and returning `{ "reply": string, ... }`.
- When voice messages are routed through the Node.js WebSocket gateway, the gateway
  shares the same in-process memory/Ollama core directly; this adapter enables the
  Python service to invoke or test the core over HTTP independently without
  reimplementing any core logic.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Optional
import httpx


@dataclass(frozen=True)
class CoreResponse:
    reply: str
    session_id: Optional[str] = None
    model: Optional[str] = None


class UltronCoreAdapter:
    """HTTP adapter for ULTRON's existing /api/chat intelligence core."""

    def __init__(
        self,
        base_url: str = "http://127.0.0.1:4100",
        timeout_seconds: float = 120.0,
        client: Optional[httpx.AsyncClient] = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout_seconds = timeout_seconds
        self._external_client = client

    async def send_message(
        self,
        message: str,
        session_id: Optional[str] = None,
    ) -> CoreResponse:
        cleaned = (message or "").strip()
        if not cleaned:
            raise ValueError("Cannot send an empty message to the ULTRON core.")

        payload: dict[str, str] = {"message": cleaned}
        if session_id:
            payload["sessionId"] = session_id

        if self._external_client is not None:
            response = await self._external_client.post(
                f"{self.base_url}/api/chat",
                json=payload,
                timeout=self.timeout_seconds,
            )
        else:
            async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
                response = await client.post(
                    f"{self.base_url}/api/chat",
                    json=payload,
                )

        response.raise_for_status()
        data = response.json()
        reply = data.get("reply")
        if not isinstance(reply, str) or not reply.strip():
            raise ValueError("ULTRON core returned an empty or invalid reply.")

        return CoreResponse(
            reply=reply.strip(),
            session_id=data.get("sessionId"),
            model=data.get("model"),
        )
