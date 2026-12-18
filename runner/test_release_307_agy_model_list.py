import unittest
from pathlib import Path
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import codex_runner


class Release307AgyModelListTest(unittest.TestCase):
    def test_loaded_available_models_missing_requested_model_is_provider_permanent(self):
        error = (
            'invalid model selection (--model "gemini-4-neon-high" --effort ""): '
            'model gemini-4-neon-high is not recognized as a known model or custom model in settings\n'
            'Available models:\n'
            '  Gemini Helium (High)\n'
            '  Gemini Hydrogen (High)'
        )
        self.assertTrue(codex_runner.agy_model_list_loaded(error))
        with tempfile.TemporaryDirectory() as tmp:
            # Even when the account previously ran Neon (model_ran_here / resumed),
            # a non-empty Available models list proves the network call succeeded.
            for extra in ({"model_ran_here": True}, {"resumed": True}):
                state = {**codex_runner.attempt_state(None), "engine": "gemini", "failed": True, "error": error, **extra}
                self.assertEqual(codex_runner.classify(state, Path(tmp)), ("provider_permanent", False))
                self.assertEqual(codex_runner.release_error(state), error)

    def test_missing_or_empty_available_models_keeps_transient_network_behavior(self):
        bare = (
            'invalid model selection (--model "gemini-4-neon-high" --effort ""): '
            'model gemini-4-neon-high is not recognized as a known model or custom model in settings'
        )
        empty = bare + "\nAvailable models:\n   \n"
        self.assertFalse(codex_runner.agy_model_list_loaded(bare))
        self.assertFalse(codex_runner.agy_model_list_loaded(empty))
        with tempfile.TemporaryDirectory() as tmp:
            for msg in (bare, empty):
                state = {**codex_runner.attempt_state(None), "engine": "gemini", "failed": True, "error": msg, "model_ran_here": True}
                self.assertEqual(codex_runner.classify(state, Path(tmp)), ("transient", True))
                self.assertEqual(codex_runner.release_error(state), codex_runner.AGY_MODEL_UNRESOLVED_RELEASE)


if __name__ == "__main__":
    unittest.main()
