import json, os, pathlib, subprocess, tempfile, unittest

RUN = pathlib.Path(__file__).resolve().parents[1] / "alert-shadow" / "run.mjs"
HOLDS = {"migrations": 798, "shadow-setup": 10, "seed": 60, "reading-baseline": 25, "reading-drop": 75, "verify-a": 10,
         "restart-drop": 65, "verify-b": 10, "verify-fresh": 10, "rollback": 120, "cleanup": 10}  # 1193 held


class Ledger(unittest.TestCase):
    """A hosted run's ledger as precheck, proof and finish leave it, then late D1 totals recorded with `observe`."""

    def ledger(self, *tail, started=tuple(HOLDS), released=()):
        path = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory())) / "alert-shadow" / "writes-pr1r1.jsonl"
        path.parent.mkdir()
        lines = [{"t": "open", "run": "gh-1-1", "key": "pr1r1"}]
        lines += [{"t": "hold", "run": "gh-1-1", "id": i, "rows": r} for i, r in HOLDS.items()]
        lines += [{"t": "start", "run": "gh-1-1", "id": i} for i in started]
        lines += [{"t": "count", "run": "gh-1-1", "id": i, "rows": 0, "released": True} for i in released]
        path.write_text("".join(json.dumps(e) + "\n" for e in lines + list(tail)))
        return path

    def node(self, *args, **env):
        p = subprocess.run(["node", str(RUN), *args], capture_output=True, text=True,
                           env={"PATH": os.environ["PATH"], **env}, timeout=60)
        return p.returncode, [json.loads(l if l.startswith("{") else l.partition(" ")[2])
                              for l in p.stdout.splitlines() if l.strip()]

    def finish(self, path, deploy):
        """The workflow's finish step: no database was recorded, so D1's reading is missing."""
        code, out = self.node("hosted", "finish", RUNNER_TEMP=str(path.parent.parent), SITE_KEY="pr1r1",
                              GITHUB_RUN_ID="1", GITHUB_RUN_ATTEMPT="1", DEPLOY_OUTCOME=deploy, PROOF_OUTCOME="skipped")
        return code, out[0]

    def observe(self, path, *args):
        before = path.read_text()
        code, out = self.node("observe", str(path), "gh-1-1", *args)
        return code, out[-1], path.read_text() != before

    def run_total(self, path):
        return self.node("totals", str(path))[1][0]

    def test_a_final_never_erases_an_overrun(self):
        path = self.ledger({"t": "observed", "run": "gh-1-1", "rows": 1300}, {"t": "close", "run": "gh-1-1", "code": "overrun"})
        code, out, wrote = self.observe(path, "0", "final")
        self.assertEqual((code, wrote), (2, False))
        self.assertIn("under the 1300 rows", out["reason"])
        code, out, _ = self.observe(path, "1350", "final")
        self.assertEqual((code, out["state"], out["charge"], out["total"]), (5, "confirmed", 1350, 1350))

    def test_a_final_under_the_deployed_migrations_is_refused(self):
        path = self.ledger({"t": "observed", "run": "gh-1-1", "rows": 600}, {"t": "close", "run": "gh-1-1", "code": "success"})
        for rows in ("0", "797"):
            code, _, wrote = self.observe(path, rows, "final")
            self.assertEqual((code, wrote), (2, False))
        self.assertEqual((self.run_total(path)["state"], self.run_total(path)["charge"]), ("pending", 1193))

    def test_a_lower_final_settles_and_a_contradicting_one_keeps_the_reservation(self):
        path = self.ledger({"t": "observed", "run": "gh-1-1", "rows": 600}, {"t": "close", "run": "gh-1-1", "code": "success"})
        for _ in range(2):  # the same final again is a no-op
            code, out, _ = self.observe(path, "1040", "final")
            self.assertEqual((code, out["state"], out["charge"]), (0, "confirmed", 1040))
        code, out, _ = self.observe(path, "1100", "final")
        self.assertEqual((code, out["state"], out["charge"]), (5, "conflict", 1193))

    def test_a_partial_reading_never_confirms(self):
        path = self.ledger({"t": "close", "run": "gh-1-1", "code": "uncertain"})
        code, out, _ = self.observe(path, "900")
        self.assertEqual((code, out["state"], out["charge"]), (0, "pending", 1193))
        code, out, _ = self.observe(path, "1300")
        self.assertEqual((code, out["state"], out["charge"]), (5, "pending", 1300))

    def test_a_deploy_that_succeeded_keeps_its_migrations_when_the_proof_never_ran(self):
        path = self.ledger(started=("migrations",))
        self.assertEqual(self.finish(path, "success"), (0, {"closed": "skipped", "reading": "unknown", "total": None,
                                                            "held": 798, "charge": 798}))
        self.assertEqual(self.finish(path, "success")[0], 0)  # a rerun of finish changes nothing
        for args in (("0", "final"), ("797", "final")):
            code, _, wrote = self.observe(path, *args)
            self.assertEqual((code, wrote), (2, False))
        code, out, _ = self.observe(path, "300")  # a lagging reading
        self.assertEqual((code, out["state"], out["charge"]), (0, "pending", 798))
        code, out, _ = self.observe(path, "798", "final")
        self.assertEqual((code, out["state"], out["charge"], out["total"]), (0, "confirmed", 798, 798))

    def test_a_higher_reading_after_the_deploy_is_charged(self):
        path = self.ledger(started=("migrations",))
        self.finish(path, "success")
        code, out, _ = self.observe(path, "900")
        self.assertEqual((code, out["state"], out["charge"]), (5, "pending", 900))

    def test_zero_stays_possible_when_the_deploy_did_not_succeed(self):
        for deploy, held in (("skipped", 0), ("failure", 798), ("cancelled", 798)):
            path = self.ledger(started=("migrations",))
            self.assertEqual(self.finish(path, deploy)[1]["charge"], held)
            code, out, _ = self.observe(path, "0", "final")
            self.assertEqual((code, out["state"], out["charge"]), (0, "confirmed", 0))

    def test_an_existing_ledger_with_contradicting_finals_keeps_the_larger_charge(self):
        path = self.ledger({"t": "observed", "run": "gh-1-1", "rows": 1300}, {"t": "close", "run": "gh-1-1", "code": "overrun"},
                           {"t": "observed", "run": "gh-1-1", "rows": 0, "final": True},
                           {"t": "observed", "run": "gh-1-1", "rows": 1350, "final": True})
        total = self.run_total(path)
        self.assertEqual((total["state"], total["charge"], total["finals"]), ("conflict", 1350, [0, 1350]))


if __name__ == "__main__":
    unittest.main()
