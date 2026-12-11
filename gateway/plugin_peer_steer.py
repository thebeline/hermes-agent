"""Try a peer delivery inside the keyed injection's authorized owner/profile scope."""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from agent.peer_steer import PeerMessage, offer_peer
from gateway.session_automation import snapshot_automation


@dataclass(frozen=True)
class PeerAttempt:
    note: PeerMessage
    queue: Callable[[], bool]

    async def deliver(self, runner: Any, authority: Any, adapter: Any, event: Any, identity: str) -> bool:
        key = event.metadata['gateway_session_key']
        if await runner._session_has_compression_in_flight(key):
            return False
        if authority is None:
            agent = runner._running_agents.get(key)
            return (getattr(agent, 'session_id', None) == event.metadata['gateway_session_id']
                    and offer_peer(agent, self.note, self.queue))
        # Use the FIFO's own route/provenance and ownership checks, not just a
        # name in the running-agent cache. A refusal is NOT a queue fallback.
        authority._require_admission_open()
        payload, _ = snapshot_automation(authority, adapter, event, identity)
        owner = (payload.get('local_automation_v1') or payload['native_text_v1']['automation'])['owner']
        live = authority.sessions.get(owner)
        if live is None or live.route != key:
            return False
        with live.event_stream.lock:
            generation, agent = authority.adopted.get(owner, (None, None))
            return (generation is not None and authority.executing.get(owner) == generation
                    and offer_peer(agent, self.note, self.queue))
