"""A real local result turn, with a viewer joining after FIFO admission."""
import asyncio
from dataclasses import replace
from types import SimpleNamespace

from gateway.config import GatewayConfig
from gateway.run import GatewayRunner
from gateway.run_turn_runner import TurnRunner
from gateway.session_authority import initialize_session_authority
from gateway.session_context import clear_session_vars, set_session_vars
from gateway.session_contract import SessionActor
from gateway.session_local import create_local_session
from gateway.turn_context import TurnContext


async def local_result_turn(tmp_path, monkeypatch, kind, viewer, operation, *, mode='manual', unattended='deny'):
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    (tmp_path / 'config.yaml').write_text(f'approvals:\n  mode: {mode}\n  unattended_mode: {unattended}\n  timeout: 3\n')
    monkeypatch.setenv('HERMES_EXEC_ASK', '1')
    runner = GatewayRunner(GatewayConfig(sessions_dir=tmp_path / 'sessions'))
    authority = await initialize_session_authority(runner, profile_id=str(tmp_path), instance_id='owner')
    owner = SessionActor('test-owner', authority.profile_id,
                         frozenset({'session:create', 'session:read', 'session:approve'}), 'viewer')
    ref = create_local_session(authority, owner, dict(request_id='desk', source='gui', model='fixture', toolsets=[]))
    live = authority.sessions[ref.session_id]
    loop = asyncio.get_running_loop()
    decisions, prompts = [], []

    async def respond(card: dict) -> None:
        if viewer != 'approver':
            (pending,) = (await authority.attach(owner, ref, history=False)).prompts
            assert pending['prompt_id'] == card['prompt_id']
            card = pending
        await authority.respond(owner, ref, card['execution_generation'], card['prompt_id'], {'choice': 'once'})

    def observe(frame):
        if frame['params']['type'] == 'approval.request':
            card = frame['params']['payload']
            prompts.append(card['command'])
            asyncio.run_coroutine_threadsafe(respond(card), loop)

    live.event_stream.observers.add(observe)

    async def answer(event):
        if viewer != 'none':
            actor = owner if viewer == 'approver' else replace(owner, capabilities=frozenset({'session:read'}))
            await authority.attach(actor, ref)
        ctx = TurnContext(source=event.source, session_key=live.route, session_id=ref.session_id,
                          _loop_for_step=loop, _status_chat_id=ref.session_id, user_config={})
        ctx.bind_status_adapter(lambda: runner._adapter_for_source(event.source))
        turn = TurnRunner(runner, ctx)

        def conversation(message, **kwargs):
            decisions.extend(operation(live.route))
            return {'final_response': 'ok'}

        tokens = set_session_vars(platform='local', session_key=live.route, session_id=ref.session_id, turn_event=event)
        try:
            await asyncio.to_thread(turn._run_conversation_with_approval,
                                    SimpleNamespace(run_conversation=conversation), [], None, None, None)
        finally:
            clear_session_vars(tokens)
        return 'ok'

    monkeypatch.setattr(runner, '_handle_message', answer)
    try:
        entry = runner.session_store.lookup_by_session_key(live.route)
        assert entry is not None
        evt = dict(type=kind, session_id='proc_job', started_at=1.0, delegation_id='deleg_job',
                   session_key=live.route, parent_session_id=entry.session_id)
        assert await runner._inject_watch_notification('done', evt, raise_not_accepted=True) is True
        assert live.task is not None
        await asyncio.wait_for(live.task, timeout=10)
        return decisions, prompts
    finally:
        runner.session_store.close_all_db_handles()
