"""An execute_code script the unattended guardian approved runs from fresh imports.

Under ``approvals.unattended_mode: smart`` the guardian reads one script. Kernel state left by
earlier cells is not in that text, so an approved script must not inherit it: a value bound in one
reviewed cell is gone in the next. ``approve`` mode keeps the session kernel as before. Real kernels,
real config.yaml in the child's HERMES_HOME; only the guardian's LLM call is faked.
"""
import json
from types import SimpleNamespace
from unittest.mock import patch

import pytest

import agent.auxiliary_client as auxiliary
import hermes_cli.config as hc
from approval import gate
from gateway.config import Platform
from gateway.platforms.event import MessageEvent
from gateway.session import SessionSource
from gateway.session_context import clear_session_vars, set_session_vars
from tests.tools import _child_env_fixtures

child_env = _child_env_fixtures.child_env


@pytest.fixture
def result_turn(child_env, monkeypatch):
    """A delegation-result turn (unattended) with the guardian answering APPROVE; returns a config writer."""
    for name in ("HERMES_CRON_SESSION", "HERMES_SINGLE_QUERY_SESSION", "HERMES_INTERACTIVE", "HERMES_YOLO_MODE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("HERMES_GATEWAY_SESSION", "1")
    monkeypatch.setenv("HERMES_EXEC_ASK", "1")
    monkeypatch.setattr(gate, "_YOLO_MODE_FROZEN", False)
    reply = SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content="APPROVE"), finish_reason="stop")])
    monkeypatch.setattr(auxiliary, "call_llm", lambda **_: reply)
    event = MessageEvent(text="result", source=SessionSource(platform=Platform.TELEGRAM, chat_id="1"), internal=True)
    event.set_turn_origin("delegation_result")
    tokens = set_session_vars(platform="telegram", chat_id="1", session_key="agent:main:telegram:dm:1",
                              turn_event=event)
    home = child_env / "hermes"
    home.mkdir(exist_ok=True)

    def configure(mode: str) -> None:
        (home / "config.yaml").write_text(f"approvals:\n  mode: manual\n  unattended_mode: {mode}\n")
        hc._LOAD_CONFIG_CACHE.clear()

    yield configure
    clear_session_vars(tokens)
    hc._LOAD_CONFIG_CACHE.clear()


def _run(code: str) -> dict:
    from tools.code_execution_tool import execute_code
    with patch("tools.code_execution_tool._load_config", return_value={"mode": "project"}):
        return json.loads(execute_code(code=code, task_id="fresh-kernel-test", enabled_tools=["read_file"]))


def test_guardian_approved_script_does_not_see_earlier_cell_state(result_turn):
    result_turn("smart")
    assert _run("target = 41\nprint('bound')")["status"] == "success"
    second = _run("print(target + 1)")
    assert "NameError" in json.dumps(second)
    assert "42" not in second.get("output", "")


def test_approve_mode_keeps_the_session_kernel(result_turn):
    result_turn("approve")
    assert _run("target = 41\nprint('bound')")["status"] == "success"
    second = _run("print(target + 1)")
    assert second["status"] == "success" and "42" in second["output"]
