"""Cross-topic contract: run in a worktree containing the wake and strict-smart topics."""
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from agent import auxiliary_client
from approval import gate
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

    decisions, cards = await local_result_turn(tmp_path, monkeypatch, 'completion', 'approver', guarded,
                                               mode='smart', unattended='smart')
    assert [d['approved'] for d in decisions] == [True, True, False]
    assert cards == ([] if answer == 'APPROVE' else [command, f"execute_code <<'PY'\n{script}\nPY"])
    assert bool(decisions[1].get('fresh_process')) == (answer == 'APPROVE')
    assert guardian.call_count == 2
    for call in guardian.call_args_list:
        assert any(m['role'] == 'system' and 'Apply a strict standard.' in m['content'] for m in call.kwargs['messages'])
