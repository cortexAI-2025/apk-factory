"""Run with python -m unittest discover -s tests (requires PyYAML, Bash and jq)."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
import zipfile

import yaml


WORKFLOW = Path(__file__).resolve().parents[1] / ".github/workflows/android-on-demand.yml"
STEPS = {s["name"]: s["run"] for s in yaml.safe_load(WORKFLOW.read_text())["jobs"]["build"]["steps"] if "run" in s}
UFUS = "AiWorkPay-SASU/AFUS-MA"
FACTORY = "cortexAI-2025/apk-factory"


class AndroidWorkflowTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.env = dict(os.environ, REPO=UFUS, GITHUB_REPOSITORY=UFUS, REF="a" * 40,
                        DIR="mobile/android", JAVA="21", SDK="36", FORMAT="apk",
                        STAGING_ORIGIN="https://ufus-recette.example.org",
                        GITHUB_ENV=str(self.root / "env"), PROJECT=str(self.root),
                        RUNNER_TEMP=str(self.root), SOURCE_SHA="a" * 40, GITHUB_RUN_ID="1")

    def step(self, name, **overrides):
        return subprocess.run(["bash", "-eo", "pipefail", "-c", STEPS[name]],
                              env={**self.env, **overrides}, capture_output=True, text=True)

    def test_shell_syntax(self):
        for script in STEPS.values():
            subprocess.run(["bash", "-n"], input=script, text=True, check=True)

    def test_inputs(self):
        cases = [
            ({}, True), ({"REF": "main"}, False), ({"DIR": "../mobile"}, False),
            ({"JAVA": "17"}, False), ({"SDK": "34"}, False),
            ({"GITHUB_REPOSITORY": FACTORY}, False), ({"REPO": "other/repo"}, False),
            ({"STAGING_ORIGIN": "https://afus-ma.pro"}, False),
            ({"STAGING_ORIGIN": "https://www.afus-ma.pro"}, False),
            ({"STAGING_ORIGIN": "http://staging.example.org"}, False),
            ({"STAGING_ORIGIN": "https://ok.example.org/?token=x"}, False),
            ({"REPO": FACTORY, "REF": "feature/test", "STAGING_ORIGIN": "", "JAVA": "17"}, True),
            ({"REPO": FACTORY, "REF": "refs/../heads/main", "STAGING_ORIGIN": ""}, False),
        ]
        for overrides, allowed in cases:
            with self.subTest(overrides=overrides):
                result = self.step("Validate source and build parameters", **overrides)
                self.assertEqual(result.returncode == 0, allowed, result.stderr)

    def test_missing_output_fails(self):
        self.assertNotEqual(self.step("Collect outputs and provenance").returncode, 0)

    def bundle(self, url):
        out = self.root / "app/build/outputs/bundle/debug/app-debug.aab"
        out.parent.mkdir(parents=True)
        with zipfile.ZipFile(out, "w") as archive:
            archive.writestr("base/assets/capacitor.config.json", json.dumps({
                "appId": "pro.afusma.app", "server": {"url": url, "cleartext": False}
            }))

    def test_staging_bundle_manifest_and_checksum(self):
        self.bundle(self.env["STAGING_ORIGIN"])
        result = self.step("Collect outputs and provenance", FORMAT="aab")
        self.assertEqual(result.returncode, 0, result.stderr)
        dest = self.root / "android-delivery"
        self.assertEqual(json.loads((dest / "manifest.json").read_text())["commit"], self.env["REF"])
        subprocess.run(["sha256sum", "-c", "SHA256SUMS"], cwd=dest, check=True)

    def test_bundle_rejects_production(self):
        self.bundle("https://afus-ma.pro")
        self.assertNotEqual(self.step("Collect outputs and provenance", FORMAT="aab").returncode, 0)
