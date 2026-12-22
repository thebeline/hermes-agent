"""The local dispatch transport is not itself evidence that someone can answer."""
import asyncio
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import create_autospec

import pytest

from agent import auxiliary_client
from agent.subagents import background
from approval import gate
from gateway.run_turn_runner import TurnRunner
from gateway.session_context import clear_session_vars, set_session_vars
from gateway.session_contract import Submission
from gateway.session_policy import policy_for_source, policy_scope
from gateway.turn_context import TurnContext
from tests.waiting import async_wait_until

pytest_plugins = ['tests.gateway.test_local_background_child_approval']


@pytest.mark.asyncio
async def test_dispatch_with_a_card_channel_never_uses_stranded_policy(
    local_viewer, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    runner, authority, viewer, ref, subscription = local_viewer
    live = authority.sessions[ref.session_id]
    (tmp_path / 'config.yaml').write_text('approvals:\n  mode: manual\n  unattended_mode: smart\n  timeout: 3\n')
    judge = create_autospec(auxiliary_client.call_llm, return_value=SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content='APPROVE'), finish_reason='stop')]))
    monkeypatch.setattr(auxiliary_client, 'call_llm', judge)
    ask, done = threading.Event(), threading.Event()
    decisions = []
    loop = asyncio.get_running_loop()
    script = 'print("late probe")'

    def child() -> dict:
        try:
            assert ask.wait(10)
            decisions.append(gate.check_execute_code_guard(script, 'local'))
            return {'status': 'completed'}
        finally:
            done.set()

    def dispatch(_message: str, **kwargs) -> dict:
        result = background.dispatch_async_delegation(goal='probe', context=None, toolsets=None, role='leaf',
                                                      model=None, session_key=live.route, runner=child)
        assert result['status'] == 'dispatched'
        return {'final_response': 'ok'}

    async def parent(event) -> str:
        ctx = TurnContext(source=event.source, session_id=ref.session_id, session_key=live.route,
                          message=event.text, _loop_for_step=loop, user_config={})
        ctx.bind_status_adapter(lambda: runner._delivery_adapter_for(live.source))
        tokens = set_session_vars(platform='local', session_key=live.route, session_id=ref.session_id, turn_event=event)
        try:
            # The real run_sync binds this session's frozen launch policy around the conversation.
            with policy_scope(policy_for_source(runner, event.source), authority=authority):
                result = await asyncio.to_thread(TurnRunner(runner, ctx)._run_conversation_with_approval,
                                                 SimpleNamespace(run_conversation=dispatch), [], None, None, None)
            return result['final_response']
        finally:
            clear_session_vars(tokens)

    monkeypatch.setattr(runner, '_handle_message', parent)
    background._reset_for_tests()
    try:
        receipt = await authority.submit(viewer, Submission('parent', ref, {'text': 'Dispatch'}, 'queue'))
        await asyncio.wait_for(asyncio.shield(live.task), 10)
        assert authority.persistence.admissions.get(admission_id=receipt.admission_id).outcome == 'completed'
        await authority.detach(viewer, subscription)
        ask.set()
        (pending,) = await async_wait_until(lambda: live.controls.snapshot(ref.session_id, None) or decisions,
                                            what='dispatch card or stranded decision')
        assert 'prompt_id' in pending and not done.is_set(), pending
        (card,) = (await authority.attach(viewer, ref, history=False)).prompts
        assert card['prompt_id'] == pending['prompt_id'] and card['lifetime'] == 'dispatch'
        await authority.respond(viewer, ref, card['execution_generation'], card['prompt_id'], {'choice': 'once'})
        assert await asyncio.to_thread(done.wait, 10)
        assert decisions[0].get('user_approved') and not gate.has_blocking_approval(live.route)
        judge.assert_not_called()
    finally:
        ask.set()
        gate.clear_session(live.route)
        background.interrupt_all()
        background._reset_for_tests()
