"""A keyed plugin note joins a gateway-owned Desktop turn, not a second FIFO admission."""
import asyncio

import pytest

from gateway.config import GatewayConfig
from gateway.run import GatewayRunner
from gateway.session_authority import initialize_session_authority
from gateway.session_contract import SessionActor
from gateway.session_local import create_local_session
from run_agent import AIAgent
from tests.gateway.test_plugin_origin_injection_authority import _context, _publish


@pytest.mark.asyncio
async def test_peer_joins_claimed_desktop_turn_not_fifo(hermes_home, fake_llm):
    from agent.peer_steer import append_peer_at_tool_tail, peer_turn

    home = hermes_home.path
    runner = GatewayRunner(GatewayConfig(sessions_dir=home / 'sessions'))
    ctx, manager = _context(home)
    _publish(runner, manager)
    try:
        owner = await initialize_session_authority(runner, profile_id=str(home), instance_id='owner')
        actor = SessionActor('viewer', owner.profile_id, frozenset({'session:create', 'session:submit'}), 'fixture')
        ref = create_local_session(owner, actor, dict(request_id='desk', source='gui', model='fixture', toolsets=[]))
        live = owner.sessions[ref.session_id]
        # Drive the FIFO up to adoption without launching an actual gateway turn worker.
        owner.persistence.admissions.admit(epoch=owner.epoch, principal_id=actor.subject, session_id=ref.session_id,
                                          request_id='first', intent='queue', payload={'text': 'first'})
        claim, _ = await owner._claim_next(ref, live)
        agent = AIAgent(session_id=ref.session_id, base_url=fake_llm.base_url, provider='custom', model='fake-model',
                        api_key='unused', enabled_toolsets=[], quiet_mode=True, skip_memory=True, skip_context_files=True)
        owner.adopt_agent(ref.session_id, claim['generation'], agent)
        rows = [{"role": "tool", "content": "finished"}]
        with peer_turn(agent):
            assert ctx.inject_message('peer fact', delivery='steer', session_key=live.route,
                                      peer={'session_id': 's1', 'title': 'Ana'})
            assert all(await asyncio.gather(*tuple(runner._background_tasks)))
            assert append_peer_at_tool_tail(agent, rows)
        _, row = rows
        assert row['role'] == 'user' and "Sender: 'Ana' (s1)" in row['content']
        assert row['content'].endswith('\npeer fact\n[/PEER SESSION MESSAGE]')
        admissions = owner.persistence.admissions.list(session_id=ref.session_id, pending_only=False)
        assert [item.payload.get('text') for item in admissions] == ['first']
        # If the run ends on this row, repairing the next prompt must not rewrite it.
        following = [row, {'role': 'user', 'content': 'My next question'}]
        assert row['display_kind'] == 'peer_steer' and agent._repair_message_sequence(following) == 0
    finally:
        runner.session_store.close_all_db_handles()