"""Fault-injection tests for the leak scanner and the anonymizer. Stdlib only.

    python tools/test_tools.py

Sample secrets are assembled at run time so no key-shaped literal sits in the repo.
"""
import json, subprocess, sys, tempfile, unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import check_leaks  # noqa: E402

BS = chr(92)  # backslash
A = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0"  # filler, 40 chars
SAMPLES = {
    "anthropic_key": "sk-" + "ant-api03-" + A,
    "openai_key": "sk-" + "proj-" + A,
    "github_token": "gh" + "p_" + A[:36],
    "aws_key": "AK" + "IA" + "ABCDEFGHIJKLMNOP",
    "google_key": "AI" + "za" + A[:35],
    "slack_token": "xo" + "xb-" + "123456789012-abcdefABCDEF",
    "private_key": "-----BEGIN " + "RSA PRIVATE KEY-----",
    "drive_path": "C:" + BS + "Users" + BS + "someone",
    "unc_path": BS * 2 + "fileserver" + BS + "share",
    "unix_home": "/ho" + "me/someone/project",
    "email": "someone" + "@" + "example.org",
}
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def claude_log(**over):
    rec = {"type": "assistant", "sessionId": "0f0e0d0c-0b0a-4908-8706-050403020100", "requestId": "req_011CVabcdefghijk",
           "uuid": "1f0e0d0c-0b0a-4908-8706-050403020100", "timestamp": "2026-03-04T05:06:07.000Z", "version": "2.1.335",
           "message": {"id": "msg_011CVabcdefghijk", "model": "claude-sonnet-5-5", "role": "assistant",
                       "content": [{"type": "text", "text": "hello there"}],
                       "usage": {"input_tokens": 1, "output_tokens": 2}}}
    for path, v in over.items():
        o = rec
        *parents, last = path.split(".")
        for p in parents: o = o[p]
        o[last] = v
    return json.dumps(rec) + "\n"


def run_make(text):
    d = Path(tempfile.mkdtemp(prefix="usagebench_test_"))
    src, dst = d / "in.jsonl", d / "out.jsonl"
    src.write_text(text, encoding="utf-8")
    r = subprocess.run([sys.executable, str(HERE / "make_fixture.py"), "claude", str(src), str(dst)],
                       capture_output=True, text=True, encoding="utf-8", timeout=60, creationflags=NO_WINDOW)
    return r, dst


class LeakScanner(unittest.TestCase):
    def test_every_pattern_fires(self):
        for name, s in SAMPLES.items():
            with self.subTest(name):
                self.assertIn(name, check_leaks.sensitive(s))
                self.assertIn(name, check_leaks.sensitive(json.dumps({"v": s})))  # also inside JSON text

    def test_scan_fails_on_planted_secret(self):
        d = Path(tempfile.mkdtemp(prefix="usagebench_test_"))
        (d / "x.jsonl").write_text(json.dumps({"k": SAMPLES["github_token"]}) + "\n", encoding="utf-8")
        r = subprocess.run([sys.executable, str(HERE / "check_leaks.py"), str(d)], capture_output=True, text=True,
                           encoding="utf-8", timeout=60, creationflags=NO_WINDOW)
        self.assertEqual(r.returncode, 1)
        self.assertNotIn(SAMPLES["github_token"], r.stdout)  # counts only, never the value

    def test_clean_fixture_text_passes(self):
        self.assertEqual(check_leaks.sensitive('{"id": "msg_fake000001", "model": "gpt-6.2-sol"}'), [])


class AnonymizerRefuses(unittest.TestCase):
    def test_clean_log_is_accepted(self):
        r, dst = run_make(claude_log())
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(dst.exists())

    def test_bedrock_and_vertex_model_ids_are_kept(self):
        for model in ("us.anthropic.claude-opus-4-6-v1:0", "claude-opus-4-6@20260514"):
            with self.subTest(model):
                r, dst = run_make(claude_log(**{"message.model": model}))
                self.assertEqual(r.returncode, 0, r.stderr)
                self.assertIn(model, dst.read_text(encoding="utf-8"))
        r, dst = run_make(claude_log(**{"message.model": "x@y.z"}))  # e-mail shape stays redacted
        self.assertNotIn("x@y.z", dst.read_text(encoding="utf-8"))

    def test_secret_in_structural_field_is_refused(self):
        cases = {"message.id": "anthropic_key", "sessionId": "drive_path", "requestId": "email",
                 "uuid": "github_token", "message.model": "openai_key", "version": "aws_key"}
        for field, kind in cases.items():
            with self.subTest(field=field, kind=kind):
                # kept enum values are at most 40 chars (make_fixture.ENUM_OK); longer ones are redacted anyway
                r, dst = run_make(claude_log(**{field: SAMPLES[kind][:32]}))
                self.assertEqual(r.returncode, 3)
                self.assertFalse(dst.exists(), "no output may be written")
                self.assertIn("REFUSED", r.stderr)
                self.assertNotIn(SAMPLES[kind][:32], r.stdout + r.stderr)

    def test_secret_in_kept_key_is_refused(self):
        r, dst = run_make(claude_log(**{"message.usage": {"input_tokens": 1, SAMPLES["github_token"][:30]: 2}}))
        self.assertEqual(r.returncode, 3)
        self.assertFalse(dst.exists())

    def test_secret_in_free_text_is_redacted_not_refused(self):
        r, dst = run_make(claude_log(**{"message.content": [{"type": "text", "text": SAMPLES["anthropic_key"]}]}))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn(SAMPLES["anthropic_key"], dst.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main(verbosity=1)
