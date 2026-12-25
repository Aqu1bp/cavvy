"""Lightweight transcript checks. No model weights or microphone needed."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "desktop-electron" / "voice"))
from guard import protect


class DictationGuard(unittest.TestCase):
    def test_rejected_edits_keep_the_original(self):
        for raw, proposed in [
            ("Keep it at 1.2 seconds", "Keep it at 12 seconds"),
            ("It takes about five minutes sometimes six", "It takes about 6 seconds sometimes."),
            ("Wait five seconds", "Wait five minutes"),
            ("Do not ship", "Ship"),
            ("Only apply it to the docs", "Apply it to the docs"),
            ("The label is no no no", "The label is no no."),
            ("Try --verbose", "Try verbose"),
            ("Use the exact phrase no no", "Use the exact phrase no"),
            ("Set threshold to -5", "Set threshold to 5"),
            ("use Server.ts", "Use server.ts"),
            ("Please leave it alone", ""),
        ]:
            with self.subTest(raw=raw):
                result, reason = protect(raw, proposed)
                self.assertEqual(result, raw)
                self.assertTrue(reason)

    def test_normalization_and_corrections(self):
        for raw, proposed in [
            ("um add five pixels", "Add 5px."),
            ("use 5 sorry 12 seconds", "Use 12 seconds."),
            ("please set it to 42", "Please set it to 42."),
            ("don't don't deploy", "Don't deploy."),
        ]:
            with self.subTest(raw=raw):
                self.assertEqual(protect(raw, proposed), (proposed, None))


if __name__ == "__main__":
    unittest.main()
