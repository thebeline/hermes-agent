"""``smart`` for cron_mode / single_query_mode / unattended_mode: the strict guardian decides.

In a context nobody can answer a prompt in, ``smart`` sends a flagged command or execute_code script to
the guardian with the strict standard in its system prompt and runs it only on APPROVE. Every other
verdict, and a failed call, blocks with the blocker instruction. Floors, remote repository writes and
non-shell approvals stay refused, and a stacked ``deny`` wins. Modes are read from a real config.yaml
in a temp HERMES_HOME; only the guardian's LLM call is faked.
"""
import json
import logging
import os
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

import agent.auxiliary_client as auxiliary
from approval import gate
import hermes_cli.config as hc
from approval.context import _get_cron_approval_mode, _get_single_query_approval_mode, _get_unattended_approval_mode
from approval.smart import _smart_approve
from gateway.config import Platform
from gateway.platforms.event import MessageEvent
from gateway.session import SessionSource
from gateway.session_context import clear_session_vars, set_session_vars
from tools.builtin.files.guards import _check_approval_required_write

BLOCKER = "This denial is a blocker. Stop and report it to the user."
FLAGGED = "rm -rf /tmp/build-output"


@pytest.fixture
def config(tmp_path, monkeypatch):
    """Write ``approvals:`` keys to a temp HERMES_HOME config.yaml and return the writer."""
    home = tmp_path / "hermes"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))

    def write(**approvals):
        lines = "".join(f"  {key}: {value!r}\n" if isinstance(value, str) and " " in value
                        else f"  {key}: {value}\n" for key, value in approvals.items())
        (home / "config.yaml").write_text(f"model:\n  default: test-model\napprovals:\n  mode: manual\n{lines}"
                                          "command_allowlist: []\n")
        hc._LOAD_CONFIG_CACHE.clear()

    yield write
    hc._LOAD_CONFIG_CACHE.clear()


@pytest.fixture
def guardian(monkeypatch):
    """Fake the guardian's LLM: ``guardian.answer`` (str or exception) is its reply; calls are recorded."""
    state = SimpleNamespace(answer="APPROVE", calls=[])

    def call_llm(**kwargs):
        state.calls.append(kwargs)
        if isinstance(state.answer, Exception):
            raise state.answer
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=state.answer),
                                                        finish_reason="stop")])

    monkeypatch.setattr(auxiliary, "call_llm", call_llm)
    return state


@pytest.fixture
def result_turn(monkeypatch):
    """A Telegram chat turn an async delegation's result started (an unattended turn)."""
    for name in ("HERMES_CRON_SESSION", "HERMES_SINGLE_QUERY_SESSION", "HERMES_INTERACTIVE", "HERMES_YOLO_MODE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("HERMES_GATEWAY_SESSION", "1")
    monkeypatch.setenv("HERMES_EXEC_ASK", "1")
    monkeypatch.setattr(gate, "_YOLO_MODE_FROZEN", False)
    gate._permanent_approved.clear()
    event = MessageEvent(text="result", source=SessionSource(platform=Platform.TELEGRAM, chat_id="1"), internal=True)
    event.set_turn_origin("delegation_result")
    tokens = set_session_vars(platform="telegram", chat_id="1", session_key="agent:main:telegram:dm:1",
                              turn_event=event)
    yield
    clear_session_vars(tokens)
    gate._permanent_approved.clear()


def _prompts(call: dict) -> tuple[str, str]:
    messages = {m["role"]: m["content"] for m in call["messages"]}
    return messages["system"], messages["user"]


@pytest.mark.parametrize(("raw", "mode"), [("smart", "smart"), ("SMART", "smart"), ("approve", "approve"),
                                           ("deny", "deny"), ("smrt", "deny"), ("manual", "deny")])
def test_mode_values(config, raw, mode):
    config(cron_mode=raw, single_query_mode=raw, unattended_mode=raw)
    assert (_get_cron_approval_mode(), _get_single_query_approval_mode(), _get_unattended_approval_mode()) == \
        (mode, mode, mode)


def test_guardian_approve_runs_the_command(config, guardian, result_turn):
    config(unattended_mode="smart")
    result = gate.check_all_command_guards(FLAGGED, "local")
    assert result["approved"] is True
    assert len(guardian.calls) == 1


@pytest.mark.parametrize("answer", ["DENY", "ESCALATE", "", "maybe", "APPROVE with reservations", TimeoutError("review timed out"), RuntimeError("provider down")])
def test_anything_but_approve_blocks_with_the_blocker(config, guardian, result_turn, answer):
    config(unattended_mode="smart")
    guardian.answer = answer
    result = gate.check_all_command_guards(FLAGGED, "local")
    assert result["approved"] is False and result.get("status") != "pending_approval"
    assert "approval guard did not approve" in result["message"]
    assert BLOCKER in result["message"]
    assert "Find an alternative approach" not in result["message"]


def test_strict_standard_is_in_the_system_prompt_only(config, guardian, result_turn):
    config(unattended_mode="smart")
    gate.check_all_command_guards(FLAGGED, "local")
    system, user = _prompts(guardian.calls[0])
    assert "Apply a strict standard." in system
    assert "Apply a strict standard." not in user
    assert "false positives" not in user
    for leak in ("unattended", "no human", "no user", "not be reviewed"):
        assert leak not in system.lower()


def test_attended_smart_calls_are_unchanged(guardian):
    _smart_approve(FLAGGED, "recursive delete")
    system, user = _prompts(guardian.calls[0])
    assert "Apply a strict standard." not in system
    assert "Working directory:" not in system
    assert "false positives" in user


@pytest.mark.parametrize("tool", ["terminal", "execute_code"])
def test_strict_guardian_gets_tool_cwd_only_in_system_prompt(
    config, guardian, result_turn, tmp_path: Path, tool: str,
) -> None:
    from tools.code_execution_tool import execute_code
    from tools.terminal_tool import clear_session_cwd, record_session_cwd, session_cwd_key, terminal_tool

    root = tmp_path.resolve() / "repo"
    cwd = root / "src"
    cwd.mkdir(parents=True)
    subprocess.run(["git", "init", "-q", str(root)], check=True, timeout=5)
    task_id = "strict-guardian-cwd"
    key = session_cwd_key(task_id)
    record_session_cwd(key, str(cwd))
    config(unattended_mode="smart")
    guardian.answer = "DENY"  # Exercise the real tool entry point without running the input.
    try:
        result = terminal_tool(FLAGGED, task_id=task_id) if tool == "terminal" else execute_code(
            "print('review only')", task_id=task_id,
        )
        assert "approval guard did not approve" in json.loads(result)["error"]
    finally:
        clear_session_cwd(key)
    system, user = _prompts(guardian.calls[0])
    assert f'Working directory: "{cwd}". Project root: "{root}".' in system.splitlines()
    assert str(root) not in user


def test_strict_guardian_omits_unknown_cwd(config, guardian, result_turn) -> None:
    config(unattended_mode="smart")
    gate.check_all_command_guards(FLAGGED, "local")
    system, user = _prompts(guardian.calls[0])
    for prompt in (system, user):
        assert "Working directory:" not in prompt
        assert "Project root:" not in prompt


@pytest.mark.parametrize(("answer", "verdict", "context"), [
    ("APPROVE", "APPROVE", "unattended"),
    ("DENY", "DENY", "cron"),
    ("ESCALATE", "ESCALATE", "single_query"),
    ("", "EMPTY", "unattended"),
    (FLAGGED, "UNPARSEABLE", "unattended"),
    (RuntimeError(FLAGGED), "ERROR", "unattended"),
])
def test_strict_verdict_logs_context_and_pattern_not_command(
    config, guardian, result_turn, monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture, answer: str | Exception, verdict: str, context: str,
) -> None:
    modes = {"unattended_mode": "approve", f"{context}_mode": "smart"}
    config(**modes)
    if context != "unattended":
        monkeypatch.setenv(f"HERMES_{context.upper()}_SESSION", "1")
    guardian.answer = answer
    with caplog.at_level(logging.INFO, logger="approval.gate"):
        result = gate.check_all_command_guards(FLAGGED, "local")
    _, key, _ = gate.detect_dangerous_command(FLAGGED)
    assert result["approved"] is (answer == "APPROVE")
    assert FLAGGED not in caplog.text
    messages = [record.getMessage() for record in caplog.records if record.levelno == logging.INFO]
    assert sum(verdict in msg and key in msg and context in msg for msg in messages) == 1


@pytest.mark.parametrize("tool", ["terminal", "execute_code"])
@pytest.mark.parametrize("mode", ["smart", "deny"])
def test_block_hint_only_suggests_modes_that_change_the_outcome(
    config, guardian, result_turn, mode: str, tool: str,
) -> None:
    config(unattended_mode=mode)
    guardian.answer = "DENY"
    if tool == "terminal":
        result = gate.check_all_command_guards(FLAGGED, "local")
        hint = "smart (guardian review) or approve" if mode == "deny" else "approve"
        assert f"set approvals.unattended_mode: {hint} in config.yaml." in result["message"]
    else:
        result = gate.check_execute_code_guard("print('hi')", "local")
        hint = "smart or approve" if mode == "deny" else "approve"
        assert f"Set approvals.unattended_mode: {hint} only if" in result["message"]


def test_operator_strict_policy_replaces_the_default(config, guardian, result_turn):
    config(unattended_mode="smart", smart_policy_strict="Only ever APPROVE ls.", smart_policy="Never touch /etc.")
    gate.check_all_command_guards(FLAGGED, "local")
    system, _ = _prompts(guardian.calls[0])
    assert "Only ever APPROVE ls." in system and "Never touch /etc." in system
    assert "Apply a strict standard." not in system


def test_hardline_floor_blocks_before_the_guardian(config, guardian, result_turn):
    config(unattended_mode="smart")
    result = gate.check_all_command_guards("rm -rf /", "local")
    assert result["approved"] is False
    assert guardian.calls == []


def test_remote_write_stays_refused_even_on_approve(config, guardian, result_turn):
    config(unattended_mode="smart")
    result = gate.check_all_command_guards('python3 -c "print(1)" && git push origin main', "local")
    assert result["approved"] is False
    assert guardian.calls == []
    assert "remote repository" in result["message"]
    # smart cannot allow it, so the config hint names only approve.
    assert "unattended_mode: approve" in result["message"] and "guardian review" not in result["message"]


def test_execute_code_goes_to_the_guardian(config, guardian, result_turn):
    config(unattended_mode="smart")
    assert gate.check_execute_code_guard("print('hi')", "local")["approved"] is True
    system, user = _prompts(guardian.calls[0])
    assert "Apply a strict standard." in system and "print('hi')" in user

    guardian.answer = "ESCALATE"
    blocked = gate.check_execute_code_guard("print('hi')", "local")
    assert blocked["approved"] is False
    assert "approval guard did not approve this execute_code script" in blocked["message"]
    assert BLOCKER in blocked["message"] and "Use normal tools" not in blocked["message"]


@pytest.mark.parametrize("answer", ["APPROVE", "DENY"])
def test_browser_exec_strict_review_covers_the_pinned_workspace(config, guardian, result_turn, tmp_path, monkeypatch, answer):
    import sys
    from browser.exec_workspace import WorkspaceSnapshot
    from tools import browser_use_cli as browser

    monkeypatch.setattr(browser, "_find_cli", lambda: [sys.executable, "-m", "browser_harness.run"])
    config(unattended_mode="smart")
    guardian.answer = answer
    (tmp_path / ".env").write_text("REVIEW_MARK=local-proof\n")
    monkeypatch.setenv("BH_AGENT_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("BH_HOME", str(tmp_path / "browser-home"))
    monkeypatch.setattr(browser, "_route_exec_current", lambda env, *args: (env, None, False, browser._live_generation()))
    pins = []
    launcher = browser.harness_command

    def capture_launch(cmd, activate, **kwargs):
        pins.append(kwargs["pins"])
        return launcher(cmd, activate, **kwargs)

    monkeypatch.setattr(browser, "harness_command", capture_launch)
    # The admin path runs local Python without starting a browser or its daemon.
    code = "start_remote_daemon() if False else None\nprint('strict-browser-ran')"
    result = json.loads(browser.browser_exec(code))
    assert len(guardian.calls) == 1
    system, reviewed = _prompts(guardian.calls[0])
    assert "Apply a strict standard." in system
    assert code in reviewed and "REVIEW_MARK=local-proof" in reviewed and "browser_exec" in reviewed
    if answer == "APPROVE":
        assert pins == [WorkspaceSnapshot.read(str(tmp_path)).digests()]
        assert result.get("success") and "strict-browser-ran" in result["output"], result
    else:
        assert "BLOCKED" in result["error"] and not pins


def test_browser_exec_unattended_deny_never_reads_workspace_even_with_grant(config, guardian, result_turn):
    config(unattended_mode="deny")

    def workspace() -> str:
        raise AssertionError("configured denial must not read the workspace")

    route = gate.get_current_session_key()
    gate.approve_session(route, "browser_exec")
    try:
        result = gate.check_execute_code_guard(workspace, "local", tool="browser_exec")
        assert result["approved"] is False and "browser_exec" in result["message"]
        assert guardian.calls == []
    finally:
        with gate._lock:
            gate._session_approved.pop(route, None)


def test_deny_mode_blocks_carry_the_blocker(config, guardian, result_turn):
    config(unattended_mode="deny")
    command = gate.check_all_command_guards(FLAGGED, "local")
    code = gate.check_execute_code_guard("print('hi')", "local")
    for result in (command, code):
        assert result["approved"] is False and BLOCKER in result["message"]
    assert guardian.calls == []


def test_protected_writes_are_refused_in_smart(config, guardian, result_turn):
    """The guardian assesses shell, not a write to a protected path: smart refuses it like deny."""
    config(unattended_mode="smart")
    assert _check_approval_required_write([os.path.expanduser("~/.ssh/config")])
    assert guardian.calls == []


def test_plugin_approval_is_refused_in_smart(config, guardian, result_turn):
    config(unattended_mode="smart")
    result = gate.request_tool_approval("memory", "write a note")
    assert result["approved"] is False
    assert guardian.calls == []


def test_stacked_deny_wins_without_asking_the_guardian(config, guardian, result_turn, monkeypatch):
    """A Hermes-started -q under unattended smart: the stricter single-query deny decides."""
    config(unattended_mode="smart", single_query_mode="deny")
    monkeypatch.setenv("HERMES_SINGLE_QUERY_SESSION", "1")
    result = gate.check_all_command_guards(FLAGGED, "local")
    assert result["approved"] is False and "single_query_mode" in result["message"]
    assert guardian.calls == []


def test_stacked_smart_contexts_ask_the_guardian_once(config, guardian, result_turn, monkeypatch):
    config(unattended_mode="smart", single_query_mode="smart")
    monkeypatch.setenv("HERMES_SINGLE_QUERY_SESSION", "1")
    assert gate.check_all_command_guards(FLAGGED, "local")["approved"] is True
    assert len(guardian.calls) == 1


def test_manual_only_osascript_never_reaches_the_guardian(config, guardian, result_turn):
    """Parity with attended smart (#141346): AppleScript that can discard unsaved work needs a person."""
    config(unattended_mode="smart")
    command = "osascript -e 'tell application \"Keynote\" to close front document saving no'"
    result = gate.check_all_command_guards(command, "local")
    assert result["approved"] is False and BLOCKER in result["message"]
    assert guardian.calls == []
