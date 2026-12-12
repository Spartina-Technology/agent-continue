"""Content-free terminal protocol regressions; no child process or network."""

import importlib.util
import json
from pathlib import Path
import time
import unittest
from unittest.mock import MagicMock, patch


SOURCE = Path(__file__).resolve().parents[1] / "native/desktop-commander/test-fixtures/guided-conpty.py"
SPEC = importlib.util.spec_from_file_location("guided_conpty_fixture", SOURCE)
FIXTURE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(FIXTURE)


class Terminal:
    def __init__(self, query, response, replies=1):
        self.fileobj = self
        self.chunks = [query[:2], query[2:]]
        self.response = response
        self.replies = replies
        self.writes = []

    def settimeout(self, remaining):
        if remaining <= 0:
            raise AssertionError("invalid deadline")

    def recv(self, size):
        if self.chunks:
            return self.chunks.pop(0)
        if self.writes != [self.response] * self.replies:
            raise TimeoutError()
        return b"fixture ready\r\n" + FIXTURE.PROMPT_BYTES[0]

    def write(self, text):
        self.writes.append(text)
        return len(text.encode("utf-8"))


class ListenerShutdownTests(unittest.TestCase):
    def setUp(self):
        self.now = FIXTURE.DRIVE_SECONDS - 0.25
        clock = self.enterContext(patch.object(FIXTURE, "time"))
        clock.monotonic.side_effect = lambda: self.now
        clock.sleep.side_effect = self.advance
        self.connect = self.enterContext(patch.object(FIXTURE.socket, "create_connection"))

    def advance(self, seconds):
        self.now += seconds

    def test_on_time_exit_leaves_time_to_observe_a_slow_windows_refusal(self):
        def slow_refusal(address, timeout):
            self.assertEqual(address, (FIXTURE.LOOPBACK_HOST, 12345))
            self.advance(min(timeout, 2))
            if timeout < 2:
                raise TimeoutError()
            raise ConnectionRefusedError()

        self.connect.side_effect = slow_refusal
        FIXTURE.require_listener_stopped(12345, FIXTURE.DRIVE_SECONDS)
        self.assertEqual(self.connect.call_count, 1)
        self.assertGreater(self.now, FIXTURE.DRIVE_SECONDS)

    def test_shutdown_proof_does_not_extend_the_installer_deadline(self):
        self.advance(1)
        self.connect.side_effect = ConnectionRefusedError
        with self.assertRaisesRegex(FIXTURE.FixtureError, "^browser_listener_stop_unconfirmed$"):
            FIXTURE.require_listener_stopped(12345, FIXTURE.DRIVE_SECONDS)
        self.connect.assert_not_called()

    def test_no_refusal_is_a_bounded_failure_even_after_a_successful_exit(self):
        def timeout_only(address, timeout):
            self.advance(timeout)
            raise TimeoutError()

        for response in (MagicMock(), timeout_only):
            with self.subTest(open_listener=response is not timeout_only):
                started = self.now = FIXTURE.DRIVE_SECONDS - 0.25
                self.connect.side_effect = response
                with self.assertRaisesRegex(FIXTURE.FixtureError, "^browser_listener_stop_unconfirmed$"):
                    FIXTURE.require_listener_stopped(12345, FIXTURE.DRIVE_SECONDS)
                self.assertAlmostEqual(self.now - started, FIXTURE.CLOSE_SECONDS)
                self.assertLess(self.now, 270)  # Node's outer watchdog


class GuidedTerminalTests(unittest.TestCase):
    def test_pair_timeout_distinguishes_a_valid_receipt_from_other_output_without_retaining_content(self):
        ready = {
            "ok": True, "action": "install-local", "mode": "command-only",
            "configured": True, "registered": False, "connected": True,
            "chatAuthorizationVerified": False,
            "manager": {"ok": True, "managerRunning": True, "connected": True,
                        "paused": False, "operationStatus": "settled",
                        "operationId": "ae8e10c9-3791-4a13-a425-6bd41805bcaf"},
        }
        for line, receipt in ((b"PRIVATE_TEXT", "not-observed"),
                              (b'{"text":"PRIVATE_TEXT"}', "unverified"),
                              (json.dumps(ready).encode("ascii"), "ready")):
            with self.subTest(receipt=receipt):
                terminal = Terminal(b"", "unused")
                terminal.chunks = [b"CONNECT\r\n" + line + b"\r\n"]
                with self.assertRaisesRegex(FIXTURE.FixtureError, "^terminal_timeout_pair_other_output$"):
                    FIXTURE.read_stage(terminal, time.monotonic() + 1, "pair", prompt=FIXTURE.PAIR_PROMPT)
                self.assertEqual(terminal.pair_protocol_observation, {
                    "phase": "pair", "state": "other_output",
                    "receivedBytes": len(line) + len(b"CONNECT\r\n\r\n"), "receipt": receipt,
                })
                self.assertEqual(terminal.writes, [])

    def test_close_stage_observes_exited_child_even_when_terminal_stream_stays_open(self):
        terminal = Terminal(b"", "unused")
        terminal.pty = terminal
        terminal.isalive = lambda: False
        terminal.recv = lambda size: (_ for _ in ()).throw(TimeoutError())
        self.assertEqual(FIXTURE.read_stage(terminal, time.monotonic() + 0.03, "skip_pair"), "")

    def test_close_stage_does_not_treat_a_quiet_live_child_as_exited(self):
        terminal = Terminal(b"", "unused")
        terminal.pty = terminal
        terminal.isalive = lambda: True
        terminal.recv = lambda size: (_ for _ in ()).throw(TimeoutError())
        with self.assertRaisesRegex(FIXTURE.FixtureError, "^terminal_timeout_skip_pair_no_bytes$"):
            FIXTURE.read_stage(terminal, time.monotonic() + 0.03, "skip_pair")

    def test_close_stage_keeps_observed_output_for_the_callers_strict_check(self):
        terminal = Terminal(b"UNEXPECTED_POST_PAIR\r\n", "unused")
        terminal.pty = terminal
        terminal.isalive = lambda: False
        def read(size):
            if terminal.chunks:
                return terminal.chunks.pop(0)
            raise TimeoutError()
        terminal.recv = read
        self.assertEqual(FIXTURE.read_stage(terminal, time.monotonic() + 1, "skip_pair"),
                         "UNEXPECTED_POST_PAIR\r\n")

    def test_registration_reads_delayed_result_tail_after_foreground_exit(self):
        terminal = Terminal(b"", "unused")
        terminal.pty = terminal
        terminal.isalive = lambda: False
        chunks = iter((b'REGISTER\r\n{"configured":', TimeoutError(), b'true}\r\n', b""))

        def read(size):
            chunk = next(chunks)
            if isinstance(chunk, Exception):
                raise chunk
            return chunk

        terminal.recv = read
        self.assertEqual(FIXTURE.read_stage(terminal, time.monotonic() + 1, "register"),
                         'REGISTER\r\n{"configured":true}\r\n')

    def test_registration_exit_without_result_tail_keeps_the_original_deadline(self):
        terminal = Terminal(b'REGISTER\r\n{"private":"UNREPORTED', "unused")
        terminal.pty = terminal
        terminal.isalive = lambda: False

        def read(size):
            if terminal.chunks:
                return terminal.chunks.pop(0)
            raise TimeoutError()

        terminal.recv = read
        with self.assertRaisesRegex(FIXTURE.FixtureError, "^terminal_timeout_register_other_output$"):
            FIXTURE.read_stage(terminal, time.monotonic() + 0.03, "register")

    def test_registration_result_still_obeys_the_output_limit(self):
        terminal = Terminal(b"", "unused")
        terminal.pty = terminal
        terminal.isalive = lambda: False
        terminal.recv = lambda size: b"X" * 4096
        with self.assertRaisesRegex(FIXTURE.FixtureError, "^terminal_output_limit$"):
            FIXTURE.read_stage(terminal, time.monotonic() + 1, "register")

    def test_initial_cursor_query_is_answered_before_waiting_for_the_prompt(self):
        for query, response in ((b"\x1b[6n", "\x1b[1;1R"), (b"\x1b[?6n", "\x1b[?1;1R")):
            with self.subTest(query=query):
                terminal = Terminal(query, response)
                result = FIXTURE.read_stage(terminal, time.monotonic() + 1, 1,
                                            prompt=FIXTURE.PROMPT_BYTES[0])
                self.assertEqual(result, "fixture ready\r")
                self.assertEqual(terminal.writes, [response])

    def test_sgr_before_startup_query_is_harmless(self):
        for sgr in (b"\x1b[m", b"\x1b[0m", b"\x1b[1;31m"):
            for query, reply in ((b"\x1b[6n", "\x1b[1;1R"),
                                 (b"\x1b[?6n", "\x1b[?1;1R")):
                raw = sgr + query
                for split in range(1, len(raw)):
                    with self.subTest(sgr=sgr, query=query, split=split):
                        terminal = Terminal(raw, reply)
                        terminal.chunks = [raw[:split], raw[split:]]
                        result = FIXTURE.read_stage(terminal, time.monotonic() + 1, 1,
                                                    prompt=FIXTURE.PROMPT_BYTES[0])
                        self.assertEqual(result, "fixture ready\r")
                        self.assertEqual(terminal.writes, [reply])

    def test_plain_prompt_requires_no_input(self):
        terminal = Terminal(b"", "unused")
        terminal.chunks = [b"fixture ready\r\n" + FIXTURE.PROMPT_BYTES[0]]
        self.assertEqual(FIXTURE.read_stage(terminal, time.monotonic() + 1, 1,
                                          prompt=FIXTURE.PROMPT_BYTES[0]), "fixture ready\r")
        self.assertEqual(terminal.writes, [])

    def test_queries_after_visible_text_are_not_answered_with_a_guessed_position(self):
        for prefix in (b"visible text", b"\x1b[2;5H", b"\r\n", b" ",
                       b"\x1b[0m\x1b[2;5H", b"\x1b[0m "):
            with self.subTest(prefix=prefix):
                terminal = Terminal(prefix + b"\x1b[6n", "unused")
                with self.assertRaisesRegex(FIXTURE.FixtureError, "^terminal_late_cursor_query$"):
                    FIXTURE.read_stage(terminal, time.monotonic() + 1, 1, prompt=FIXTURE.PROMPT_BYTES[0])
                self.assertEqual(terminal.writes, [])

    def test_query_flood_is_bounded_before_responses(self):
        terminal = Terminal(b"\x1b[6n" * 9, "unused")
        with self.assertRaisesRegex(FIXTURE.FixtureError, "^terminal_cursor_query_limit$"):
            FIXTURE.read_stage(terminal, time.monotonic() + 1, 1, prompt=FIXTURE.PROMPT_BYTES[0])
        self.assertEqual(terminal.writes, [])

    def test_eight_startup_queries_are_each_answered_once(self):
        terminal = Terminal(b"\x1b[6n" * 8, "\x1b[1;1R", replies=8)
        FIXTURE.read_stage(terminal, time.monotonic() + 1, 1, prompt=FIXTURE.PROMPT_BYTES[0])
        self.assertEqual(terminal.writes, ["\x1b[1;1R"] * 8)

    def test_incremental_ninth_query_does_not_receive_a_reply(self):
        terminal = Terminal(b"", "\x1b[1;1R")
        terminal.chunks = [b"\x1b[6n"] * 9
        with self.assertRaisesRegex(FIXTURE.FixtureError, "^terminal_cursor_query_limit$"):
            FIXTURE.read_stage(terminal, time.monotonic() + 1, 1, prompt=FIXTURE.PROMPT_BYTES[0])
        self.assertEqual(terminal.writes, ["\x1b[1;1R"] * 8)

    def test_partial_cursor_reply_is_a_fixed_protocol_failure(self):
        terminal = Terminal(b"\x1b[6n", "unused")
        terminal.write = lambda text: 0
        with self.assertRaisesRegex(FIXTURE.FixtureError, "^terminal_cursor_reply_failed$"):
            FIXTURE.read_stage(terminal, time.monotonic() + 1, 1, prompt=FIXTURE.PROMPT_BYTES[0])

    def test_timeouts_report_no_transcript(self):
        for raw, suffix in ((b"", "no_bytes"), (b"\x1b[?25l", "control_only"),
                            (b"PRIVATE_TEXT", "other_output"),
                            (FIXTURE.PROMPT_BYTES[0] + b"\r\nPRIVATE_TEXT", "prompt_present")):
            with self.subTest(suffix=suffix):
                terminal = Terminal(raw, "unused")
                terminal.chunks = [chunk for chunk in terminal.chunks if chunk]
                with self.assertRaisesRegex(FIXTURE.FixtureError, f"^terminal_timeout_1_{suffix}$"):
                    FIXTURE.read_stage(terminal, time.monotonic() + 1, 1, prompt=FIXTURE.PROMPT_BYTES[0])

    def test_initial_timeout_retains_only_content_free_protocol_facts(self):
        private = b"PRIVATE_KEY_PATH_AND_MESSAGE"
        terminal = Terminal(b"\x1b[?25l\x1b[0m" + private, "unused")
        with self.assertRaisesRegex(FIXTURE.FixtureError, "^terminal_timeout_1_other_output$"):
            FIXTURE.read_stage(terminal, time.monotonic() + 1, 1, prompt=FIXTURE.PROMPT_BYTES[0])
        observation = terminal.initial_protocol_observation
        self.assertEqual(observation, {
            "state": "other_output", "receivedBytes": len(b"\x1b[?25l\x1b[0m" + private),
            "cursorReplies": 0, "controls": ["cursor-hide", "sgr"], "startupPhase": "not-observed",
        })
        self.assertNotIn("PRIVATE", repr(observation))

    def test_control_only_timeout_reports_answered_startup_query(self):
        terminal = Terminal(b"\x1b[0m\x1b[6n", "\x1b[1;1R")
        def timeout_after_chunks(size):
            if terminal.chunks:
                return terminal.chunks.pop(0)
            raise TimeoutError()
        terminal.recv = timeout_after_chunks
        with self.assertRaisesRegex(FIXTURE.FixtureError, "^terminal_timeout_1_control_only$"):
            FIXTURE.read_stage(terminal, time.monotonic() + 1, 1, prompt=FIXTURE.PROMPT_BYTES[0])
        self.assertEqual(terminal.initial_protocol_observation, {
            "state": "control_only", "receivedBytes": 8, "cursorReplies": 1,
            "controls": ["cursor-query", "sgr"], "startupPhase": "not-observed",
        })

    def test_startup_failure_retains_only_the_last_fixed_preparation_phase(self):
        for markers, expected in (
                ([b"Preparing Windows management module."], "management"),
                ([b"Preparing Windows utility module."], "utility"),
                ([b"Preparing Windows utility module.", b"Preparing Windows archive module."], "archive"),
                ([b"Windows setup modules ready."], "ready")):
            with self.subTest(phase=expected):
                terminal = Terminal(b"\r\n".join(markers) + b"\r\nPRIVATE_PATH_AND_INPUT", "unused")
                with self.assertRaises(FIXTURE.FixtureError):
                    FIXTURE.read_stage(terminal, time.monotonic() + 1, 1,
                                       prompt=FIXTURE.PROMPT_BYTES[0])
                self.assertEqual(terminal.initial_protocol_observation["startupPhase"], expected)
                self.assertNotIn("PRIVATE", repr(terminal.initial_protocol_observation))


if __name__ == "__main__":
    unittest.main()
