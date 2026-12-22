"""Cross-topic contract: run in a worktree containing the wake and strict-smart topics."""
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from agent import auxiliary_client
from approval import context, gate
from tests.fixtures.local_result import local_result_turn


@pytest.mark.asyncio
@pytest.mark.parametrize('answer', ['APPROVE', 'DENY', 'ESCALATE', RuntimeError('provider'), TimeoutError(), 'unknown'],
                         ids=['approve', 'deny', 'escalate', 'error', 'timeout', 'invalid'])
async def test_strict_then_human(tmp_path, monkeypatch, answer):
    response = SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop', message=SimpleNamespace(content=answer))])
    guardian = Mock(side_effect=answer if isinstance(answer, Exception) else None, return_value=response)
    monkeypatch.setattr(auxiliary_client, 'call_llm', guardian)
    command = 'python3 -c "print(1)"'
    script = 'print(2)'

    def guarded(route):
        return [gate.check_all_command_guards(command, 'local'), gate.check_execute_code_guard(script, 'local'),
                gate.check_all_command_guards(command + ' && git push origin main', 'local')]

    decisions, cards = await local_result_turn(tmp_path, monkeypatch, 'completion', 'none', guarded,
                                               mode='smart', unattended='smart')
    assert [d['approved'] for d in decisions] == [True, True, False]
    assert cards == ([] if answer == 'APPROVE' else [command, f"execute_code <<'PY'\n{script}\nPY"])
    assert bool(decisions[1].get('fresh_process')) == (answer == 'APPROVE')
    assert guardian.call_count == 2
    for call in guardian.call_args_list:
        assert any(m['role'] == 'system' and 'Apply a strict standard.' in m['content'] for m in call.kwargs['messages'])


@pytest.mark.asyncio
@pytest.mark.parametrize('verdicts', [('DENY', 'ESCALATE'), ('ESCALATE', 'DENY')], ids=['deny-command', 'deny-script'])
async def test_owner_override_scope_tracks_this_review(tmp_path, monkeypatch, verdicts):
    replies = [SimpleNamespace(choices=[SimpleNamespace(finish_reason='stop', message=SimpleNamespace(content=v))])
               for v in verdicts]
    judge = Mock(side_effect=replies)
    monkeypatch.setattr(auxiliary_client, 'call_llm', judge)
    shown = []

    def guarded(route):
        owner = context.local_result_owner.get()
        assert owner is not None
        (authority, sid, _), _route = owner
        stream = authority.sessions[sid].event_stream

        def observe(frame):
            if frame['params']['type'] == 'approval.request':
                # Read while the request is pending: a subsequent human approval resets the breaker.
                shown.append((set(frame['params']['payload']['choices']), gate._denial_tally.get(route, 0)))

        command = 'python3 -c "print(1)"'
        # A prior session answer must not satisfy this request's strict DENY.
        if verdicts[0] == 'DENY':
            for key, _ in gate._command_findings(command):
                gate.approve_session(route, key)
        else:
            gate.approve_session(route, 'execute_code')
        stream.observers.add(observe)
        try:
            return [gate.check_all_command_guards(command, 'local'),
                    gate.check_execute_code_guard('print(2)', 'local'),
                    gate.request_tool_approval('fixture', 'requires a human')]
        finally:
            stream.observers.discard(observe)

    decisions, _ = await local_result_turn(tmp_path, monkeypatch, 'completion', 'none', guarded,
                                           mode='smart', unattended='smart')
    assert all(d['approved'] for d in decisions) and len(decisions) == 3
    full = ({'once', 'deny', 'session', 'always'}, 0)
    once = ({'once', 'deny'}, 1)
    assert shown == [*(once if v == 'DENY' else full for v in verdicts), full]
    assert judge.call_count == 2  # The plugin reserves its action for a human, not the guardian.
