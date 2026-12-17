import hashlib, http.server, json, os, pathlib, subprocess, tempfile, threading, unittest, zipfile

RUN = pathlib.Path(__file__).resolve().parents[1] / "alert-shadow" / "run.mjs"
IMAGE = "public.ecr.aws/docker/library/node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8"
HOLDS = {"migrations": 798, "pre-setup": 50, "shadow-setup": 10, "seed": 60, "reading-baseline": 25, "reading-drop": 75,
         "verify-a": 10, "restart-drop": 65, "verify-b": 10, "verify-fresh": 10, "rollback": 120, "cleanup": 10}  # 1243 held
BEFORE = ("migrations", "pre-setup")  # the deploy window precheck starts: 798 measured, 50 reserved beyond it
HOSTED_WINDOW = 811  # D1 rows two hosted runs wrote before shadow setup, against the 798 measured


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
        self.assertEqual((self.run_total(path)["state"], self.run_total(path)["charge"]), ("pending", 1243))

    def test_a_lower_final_settles_and_a_contradicting_one_keeps_the_reservation(self):
        path = self.ledger({"t": "observed", "run": "gh-1-1", "rows": 600}, {"t": "close", "run": "gh-1-1", "code": "success"})
        for _ in range(2):  # the same final again is a no-op
            code, out, _ = self.observe(path, "1040", "final")
            self.assertEqual((code, out["state"], out["charge"]), (0, "confirmed", 1040))
        code, out, _ = self.observe(path, "1100", "final")
        self.assertEqual((code, out["state"], out["charge"]), (5, "conflict", 1243))

    def test_a_partial_reading_never_confirms(self):
        path = self.ledger({"t": "close", "run": "gh-1-1", "code": "uncertain"})
        code, out, _ = self.observe(path, "900")
        self.assertEqual((code, out["state"], out["charge"]), (0, "pending", 1243))
        code, out, _ = self.observe(path, "1300")
        self.assertEqual((code, out["state"], out["charge"]), (5, "pending", 1300))

    def test_a_deploy_that_succeeded_reserves_its_whole_window_and_proves_only_the_measured_migrations(self):
        path = self.ledger(started=BEFORE)
        self.assertEqual(self.finish(path, "success"), (0, {"closed": "skipped", "reading": "unknown", "total": None,
                                                            "floor": 798, "held": 848, "charge": 848}))
        self.assertGreaterEqual(self.node("totals", str(path))[1][-1]["total"], HOSTED_WINDOW)
        self.assertEqual(self.finish(path, "success")[0], 0)  # a rerun of finish changes nothing
        for args in (("0", "final"), ("797", "final")):
            code, _, wrote = self.observe(path, *args)
            self.assertEqual((code, wrote), (2, False))
        code, out, _ = self.observe(path, "300")  # a lagging reading
        self.assertEqual((code, out["state"], out["charge"]), (0, "pending", 848))
        code, out, _ = self.observe(path, str(HOSTED_WINDOW), "final")  # over the measured 798, inside the reserve
        self.assertEqual((code, out["state"], out["charge"], out["total"]), (0, "confirmed", 811, 811))

    def test_a_record_lost_after_a_deploy_ran_keeps_its_cap_and_proven_minimum_through_restarts_until_settled(self):
        other = [{"t": "open", "run": "gh-1-2", "key": "pr1r1"}, {"t": "hold", "run": "gh-1-2", "id": "seed", "rows": 60}]
        opened = [{"t": "open", "run": "gh-1-1", "key": "pr1r1"}]
        awaiting = {"t": "awaiting", "run": "gh-1-1"}
        below, settled = [("0", 2, None), ("797", 2, None)], [("1040", 0, 1040), ("1040", 0, 1040)]
        cases = {  # ledger (None: no file, []: precheck's reservation), SITE_HALF, deploy, proof, MIGRATION_ROWS,
            # migrations started -> exit, key total, then finals in turn -> observe's exit and the charge (None: refused)
            "missing": (None, "success", "success", "skipped", "798", True, 5, 2500, below + settled),
            "missing, migration rows unknown": (None, "success", "success", "skipped", "", True, 5, 2500,
                                                [("0", 2, None), ("1040", 2, None)]),
            "another attempt's": (other, "success", "success", "skipped", "798", True, 5, 2500 + 60, below + settled),
            "cut before the site half passed": ([], "success", "success", "skipped", "798", True, 5, 2500, below + settled),
            "opened only, deploy job": (opened, "", "success", "failure", "798", True, 5, 2500, below + settled),
            "missing, deploy failed": (None, "", "failure", "skipped", "798", True, 5, 2500, [("0", 0, 0)]),
            "missing, deploy cancelled": (None, "", "cancelled", "skipped", "798", True, 5, 2500, [("0", 0, 0)]),
            "cut before migrations started, deploy failed": ([], "", "failure", "skipped", "798", False, 0, 848,
                                                              [("0", 0, 0)]),
            "whole": ([awaiting], "success", "success", "skipped", "798", True, 0, 848, below + [("798", 0, 798)]),
            "migrations only, deploy job": ([], "", "success", "skipped", "798", True, 0, 848, below),
            "missing, no deploy": (None, "", "skipped", "skipped", "", True, 0, 0, []),
        }
        for name, (tail, site_half, deploy, proof, rows, started, exit_code, total, finals) in cases.items():
            with self.subTest(name):
                path = self.ledger(*(tail or []) if name == "whole" else (), started=BEFORE * started)
                if tail is None:
                    path.unlink()
                elif tail and name != "whole":
                    path.write_text("".join(json.dumps(e) + "\n" for e in tail))
                before = path.read_text() if path.exists() else ""

                def finish():  # a fresh process with the inputs the workflow's finish step passes
                    code, out = self.node("hosted", "finish", RUNNER_TEMP=str(path.parent.parent), SITE_KEY="pr1r1",
                                          GITHUB_RUN_ID="1", GITHUB_RUN_ATTEMPT="1", PROOF_OUTCOME=proof, SITE_HALF=site_half,
                                          TEST_SITE_CLOUDFLARE_API="http://127.0.0.1:9",  # unreachable: no database found
                                          DEPLOY_OUTCOME=deploy, MIGRATION_ROWS=rows)
                    return code, self.node("totals", str(path))[1][-1]["total"] if path.exists() else 0

                self.assertEqual(finish(), (exit_code, total))
                after = path.read_text() if path.exists() else ""
                self.assertEqual(finish(), (exit_code, total))  # repeated after its close: the same answer, no new line
                self.assertEqual(path.read_text() if path.exists() else "", after)
                if exit_code:  # visible and kept: every earlier line, nothing released, and a restart cut after any line
                    self.assertTrue(after.startswith(before))
                    self.assertNotIn('"released"', after)
                    lines = after.splitlines(True)
                    for cut in range(len(before.splitlines()), len(lines)):
                        path.write_text("".join(lines[:cut]))
                        self.assertEqual(finish(), (5, total), f"restarted after line {cut}")
                # settled once, only by a final D1 total at or above what the deploy proves
                for final, code, charge in finals:
                    got, out, wrote = self.observe(path, final, "final")
                    self.assertEqual((got, out.get("charge"), wrote), (code, charge, charge is not None), final)
                if finals and finals[-1][2] is not None:
                    self.assertEqual(finish()[0], 0)

    def test_a_proof_whose_end_is_not_on_record_releases_nothing_until_a_final_settles_it(self):
        started = BEFORE + ("shadow-setup", "seed")
        ended = lambda phase: {"t": "ended", "run": "gh-1-1", "phase": phase, "code": 1}
        cases = {  # proof outcome, ledger tail -> exit, key total, released lines
            "failed, end on record": ("failure", [ended("proof")], 5, 918, True),
            "failed, record ends early": ("failure", [], 5, 1243, False),
            "cancelled, record ends early": ("cancelled", [], 5, 1243, False),
            "failed, only another phase's end": ("failure", [ended("recovery-site")], 5, 1243, False),
            "succeeded, record ends early": ("success", [], 5, 1243, False),
            "skipped": ("skipped", [], 5, 918, True),
        }
        for name, (proof, tail, exit_code, total, released) in cases.items():
            with self.subTest(name):
                path = self.ledger(*tail, started=started)
                before = path.read_text()

                def finish():  # a fresh process, as the deploy job's finish step runs it
                    code, _ = self.node("hosted", "finish", RUNNER_TEMP=str(path.parent.parent), SITE_KEY="pr1r1",
                                        GITHUB_RUN_ID="1", GITHUB_RUN_ATTEMPT="1", DEPLOY_OUTCOME="success",
                                        PROOF_OUTCOME=proof, MIGRATION_ROWS="798")
                    return code, self.node("totals", str(path))[1][-1]["total"]

                for _ in range(2):  # repeated after its close: the same answer
                    self.assertEqual(finish(), (exit_code, total))
                after = path.read_text()
                self.assertEqual('"released"' in after, released)
                lines = after.splitlines(True)
                for cut in range(len(before.splitlines()), len(lines)):  # restarted after any line it wrote
                    path.write_text("".join(lines[:cut]))
                    self.assertEqual(finish(), (exit_code, total), f"restarted after line {cut}")
                # D1's own final settles it once, never under the deployed migrations
                code, _, wrote = self.observe(path, "797", "final")
                self.assertEqual((code, wrote), (2, False))
                code, out, _ = self.observe(path, "900", "final")
                self.assertEqual((code, out["state"], out["charge"]), (0 if total >= 900 else 5, "confirmed", 900))

    def test_a_higher_reading_after_the_deploy_is_charged(self):
        path = self.ledger(started=BEFORE)
        self.finish(path, "success")
        code, out, _ = self.observe(path, "900")
        self.assertEqual((code, out["state"], out["charge"]), (5, "pending", 900))

    def test_zero_stays_possible_when_the_deploy_did_not_succeed(self):
        for deploy, held in (("skipped", 0), ("failure", 848), ("cancelled", 848)):
            path = self.ledger(started=BEFORE)
            self.assertEqual(self.finish(path, deploy)[1]["charge"], held)
            code, out, _ = self.observe(path, "0", "final")
            self.assertEqual((code, out["state"], out["charge"]), (0, "confirmed", 0))

    def test_a_reading_under_the_floor_closes_uncertain_and_a_simulated_api_never_gets_the_real_token(self):
        seen = []

        class Analytics(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                seen.append(self.headers["Authorization"])
                self.rfile.read(int(self.headers["Content-Length"]))
                body = {"data": {"viewer": {"accounts": [{"d1AnalyticsAdaptiveGroups": [{"sum": {"rowsWritten": 0}}]}]}}}
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(body).encode())

            def log_message(self, *args):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Analytics)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        path = self.ledger({"t": "db", "run": "gh-1-1", "id": "d1"}, {"t": "ended", "run": "gh-1-1", "phase": "proof", "code": 0})
        path.write_text(path.read_text().replace('"key": "pr1r1"}', '"key": "pr1r1", "at": 1797400000000}', 1))
        code, out = self.node("hosted", "finish", RUNNER_TEMP=str(path.parent.parent), SITE_KEY="pr1r1",
                              GITHUB_RUN_ID="1", GITHUB_RUN_ATTEMPT="1", DEPLOY_OUTCOME="success", PROOF_OUTCOME="success",
                              TEST_SITE_CLOUDFLARE_API=f"http://127.0.0.1:{server.server_port}",
                              CLOUDFLARE_API_TOKEN="real-token", CLOUDFLARE_ACCOUNT_ID="A")
        self.assertEqual((code, out[0]["closed"], out[0]["total"], out[0]["charge"]), (5, "uncertain", 0, 1243))
        self.assertEqual(seen, ["Bearer test-only-not-a-cloudflare-token"])

    def test_a_local_recovery_refuses_what_it_could_not_finish_before_starting_anything(self):
        run = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory())) / "run"
        run.mkdir()
        (run / "run-id").write_text("run-1")
        path = run.parent / "writes-alertrecovery.jsonl"
        path.write_text(json.dumps({"t": "open", "run": "run-1", "key": "alertrecovery"}) + "\n")
        before = path.read_text()
        for args, env, reason in [
            (["apply"], {"REPLAY_RESULT": "success", "FETCHED": "true"}, "missing <replay dir>"),
            (["apply", str(run)], {}, "missing REPLAY_RESULT, FETCHED"),
            (["site"], {"COUNTS": "delayed"}, "COUNTS=delayed cannot count a recovery run"),
        ]:
            code, out = self.node("recovery", str(run), *args, **env)
            self.assertEqual(code, 3, out)
            self.assertIn(reason, out[-1]["reason"])
            self.assertEqual(path.read_text(), before)  # the run stays open for the corrected command

    def test_an_append_the_process_died_in_is_dropped(self):
        path = self.ledger({"t": "close", "run": "gh-1-1", "code": "uncertain"})
        path.write_text(path.read_text() + '{"t": "observed", "run": "gh-1-1", "ro')
        code, out, _ = self.observe(path, "900")
        self.assertEqual((code, out["state"], out["charge"]), (0, "pending", 1243))
        self.assertTrue(all(json.loads(line) for line in path.read_text().splitlines()))

    def test_an_existing_ledger_with_contradicting_finals_keeps_the_larger_charge(self):
        path = self.ledger({"t": "observed", "run": "gh-1-1", "rows": 1300}, {"t": "close", "run": "gh-1-1", "code": "overrun"},
                           {"t": "observed", "run": "gh-1-1", "rows": 0, "final": True},
                           {"t": "observed", "run": "gh-1-1", "rows": 1350, "final": True})
        total = self.run_total(path)
        self.assertEqual((total["state"], total["charge"], total["finals"]), ("conflict", 1350, [0, 1350]))


class RepeatedFinish(unittest.TestCase):
    """Each path's finish, as the workflow runs it, then the same step again after every line it wrote."""

    rows = None  # D1's reading the simulated analytics API serves; None answers 500

    @classmethod
    def setUpClass(cls):
        class Analytics(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                if RepeatedFinish.rows is None:
                    self.send_response(500)
                    self.end_headers()
                    return
                groups = [{"sum": {"rowsWritten": RepeatedFinish.rows}}]
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps({"data": {"viewer": {"accounts": [{"d1AnalyticsAdaptiveGroups": groups}]}}}).encode())

            def log_message(self, *args):
                pass

        cls.server = http.server.HTTPServer(("127.0.0.1", 0), Analytics)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def test_a_repeated_or_restarted_finish_keeps_an_overrun_failing_at_its_charge(self):
        paths = {  # ledger folder, finish phase, plan, the phase whose end the proof step records
            "standard": ("alert-shadow", "finish", "budget.json", "proof"),
            "recovery": ("alert-recovery", "recovery-finish", "recovery.json", "recovery-site"),
        }
        runs = [("success", "skipped"), ("failure", "skipped"), ("cancelled", "skipped"),
                ("success", "success"), ("success", "failure"), ("success", "cancelled")]  # deploy, proof
        for name, (folder, phase, plan, proof_phase) in paths.items():
            budget = json.loads((RUN.parent / plan).read_text())["steps"]
            holds = {i: 798 if i == "migrations" else b["rows"] * b["tries"] for i, b in budget.items()}
            for deploy, proof in runs:
                started = [i for i in holds if i != "cleanup"] if proof != "skipped" else list(BEFORE)
                # a proof with no end on record keeps every hold; otherwise what started is held
                held = sum(holds.values()) if proof == "cancelled" else sum(holds[i] for i in started)
                for rows in (held, held + 1, None):
                    with self.subTest(path=name, deploy=deploy, proof=proof, rows=rows):
                        RepeatedFinish.rows = rows
                        temp = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
                        path = temp / folder / "writes-k1.jsonl"
                        path.parent.mkdir()
                        lines = [{"t": "open", "run": "gh-1-1", "key": "k1", "at": 1797400000000}]
                        lines += [{"t": "hold", "run": "gh-1-1", "id": i, "rows": r} for i, r in holds.items()]
                        lines += [{"t": "start", "run": "gh-1-1", "id": i} for i in started]
                        lines += [{"t": "db", "run": "gh-1-1", "id": "d1"}]
                        if proof in ("success", "failure"):
                            lines += [{"t": "ended", "run": "gh-1-1", "phase": proof_phase, "code": 0}]
                        path.write_text("".join(json.dumps(e) + "\n" for e in lines))
                        before = path.read_text()

                        def finish():  # a fresh process with what the workflow's finish step passes
                            code, _ = Ledger.node(self, "hosted", phase, RUNNER_TEMP=str(temp), SITE_KEY="k1",
                                                  GITHUB_RUN_ID="1", GITHUB_RUN_ATTEMPT="1", DEPLOY_OUTCOME=deploy,
                                                  PROOF_OUTCOME=proof, MIGRATION_ROWS="798", CLOUDFLARE_ACCOUNT_ID="A",
                                                  TEST_SITE_CLOUDFLARE_API=f"http://127.0.0.1:{self.server.server_port}")
                            return code, Ledger.node(self, "totals", str(path))[1][-1]["total"]

                        first = finish()
                        if rows == held + 1:  # one row over what the run held: a failure, charged what D1 counted
                            self.assertEqual(first, (5, rows))
                        if (deploy, proof, rows) == ("success", "skipped", held):  # the boundary itself passes
                            self.assertEqual(first, (0, 848))
                        after = path.read_text()
                        self.assertEqual(finish(), first, "repeated")
                        self.assertEqual(path.read_text(), after)  # and it wrote nothing new
                        lines = after.splitlines(True)
                        for cut in range(len(before.splitlines()), len(lines)):
                            path.write_text("".join(lines[:cut]))
                            self.assertEqual(finish(), first, f"restarted after line {cut}")


    def test_a_restart_around_the_reading_and_the_close_answers_as_its_ledger_does(self):
        # the first finish reads `first`; a restart cut just before or after that reading, or after the close, reads
        # `again` (missing, lower, equal or higher). Whatever the ledger already proves stays proven: an overrun on record
        # fails at its charge however the next reading looks, and the restart's answer is the one a repeat gives.
        paths = {"standard": ("alert-shadow", "finish", "budget.json", "proof"),
                 "recovery": ("alert-recovery", "recovery-finish", "recovery.json", "recovery-site")}
        runs = [("success", "skipped"), ("failure", "skipped"), ("cancelled", "skipped"),
                ("success", "success"), ("success", "failure"), ("success", "cancelled")]
        for name, (folder, phase, plan, proof_phase) in paths.items():
            budget = json.loads((RUN.parent / plan).read_text())["steps"]
            holds = {i: 798 if i == "migrations" else b["rows"] * b["tries"] for i, b in budget.items()}
            for deploy, proof in runs:
                started = [i for i in holds if i != "cleanup"] if proof != "skipped" else list(BEFORE)
                held = sum(holds.values()) if proof == "cancelled" else sum(holds[i] for i in started)
                for first in (None, held, held + 1):
                    temp = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
                    path = temp / folder / "writes-k1.jsonl"
                    path.parent.mkdir()
                    lines = [{"t": "open", "run": "gh-1-1", "key": "k1", "at": 1797400000000}]
                    lines += [{"t": "hold", "run": "gh-1-1", "id": i, "rows": r} for i, r in holds.items()]
                    lines += [{"t": "start", "run": "gh-1-1", "id": i} for i in started]
                    lines += [{"t": "db", "run": "gh-1-1", "id": "d1"}]
                    if proof in ("success", "failure"):
                        lines += [{"t": "ended", "run": "gh-1-1", "phase": proof_phase, "code": 0}]
                    path.write_text("".join(json.dumps(e) + "\n" for e in lines))

                    def finish(rows):
                        RepeatedFinish.rows = rows
                        code, out = Ledger.node(self, "hosted", phase, RUNNER_TEMP=str(temp), SITE_KEY="k1",
                                                GITHUB_RUN_ID="1", GITHUB_RUN_ATTEMPT="1", DEPLOY_OUTCOME=deploy,
                                                PROOF_OUTCOME=proof, MIGRATION_ROWS="798", CLOUDFLARE_ACCOUNT_ID="A",
                                                TEST_SITE_CLOUDFLARE_API=f"http://127.0.0.1:{self.server.server_port}")
                        return code, out[-1]["runCharge"]

                    finish(first)
                    written = path.read_text().splitlines(True)
                    kinds = [json.loads(l)["t"] for l in written]
                    close = kinds.index("close")
                    reading = close - 1 if first is not None else close
                    for cut in sorted({kinds.index("observed") if "observed" in kinds else close, reading, close, len(written)}):
                        for again in (None, 811, held, held + 1):
                            with self.subTest(path=name, deploy=deploy, proof=proof, first=first, cut=kinds[cut:cut + 1],
                                              again=again):
                                path.write_text("".join(written[:cut]))
                                restarted = finish(again)
                                self.assertEqual(finish(None), restarted, "a repeat answers as the restart did")
                                if first == held + 1 and cut > reading:  # the overrun is on record before the cut
                                    self.assertEqual(restarted[0], 5)
                                    self.assertGreaterEqual(restarted[1], held + 1)
                                if again == held + 1 and cut <= reading:  # a reading over the holds is an overrun
                                    self.assertEqual(restarted, (5, held + 1))


FAKE_DOCKER = r"""#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open(os.environ["DOCKER_LOG"], "a") as log:
    log.write(json.dumps(args) + "\n")
vols = dict(reversed(v.split(":")[:2]) for k, v in zip(args, args[1:]) if k == "--volume")
command = args[args.index(next(a for a in args if "@sha256:" in a)) + 1:]
if command[:2] == ["npm", "ci"]:
    os.mkdir(vols["/w"] + "/node_modules")
elif "vitest" in command:
    open(os.environ["DOCKER_LOG"] + ".test", "w").write(open(vols["/w"] + "/test/zz-verify.test.ts").read())
elif command[:2] == ["sh", "-c"]:  # the recovery replay: out/<case>.sql, .err, .code as the candidate leaves them
    mode, out = os.environ.get("FAKE_REPLAY", "clean"), vols["/w"] + "/out"
    os.mkdir(out)
    cases = {"hold": (0, "hold;\n", ""), "snapshot": (0, "snapshot;\n", ""), "end": (0, "end;\n", ""),
             "release": (0, "-- replayed\nDELETE;\n", "summary"),
             "stale-end": (1, "unexpected output" if mode == "stale-output" else "", "taken under hold"),
             "stale-start": (1, "", "not the one hold records")}
    for name, (code, sql, err) in cases.items():
        if mode == "stale-missing" and name == "stale-start":
            continue
        open(f"{out}/{name}.sql", "w").write(sql)
        open(f"{out}/{name}.err", "w").write(err)
        open(f"{out}/{name}.code", "w").write(f"{code}\n")
    sys.exit(1 if mode == "failed" else 0)
elif command[0] == "bash":
    os.makedirs(vols["/bundle"] + "/worker")
    open(vols["/bundle"] + "/worker/index.js", "w").write("built")
    if os.environ.get("FAKE_LINK"):
        os.symlink("/etc/passwd", vols["/bundle"] + "/worker/link.js")
"""


class Sandbox(unittest.TestCase):
    """build and verify run the candidate only through docker, on copies; a fake docker records each container."""

    def setUp(self):
        self.tmp = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        (self.tmp / "bin").mkdir()
        (self.tmp / "bin" / "docker").write_text(FAKE_DOCKER)
        (self.tmp / "bin" / "docker").chmod(0o755)
        self.src = self.tmp / "candidate"
        (self.src / "test").mkdir(parents=True)
        (self.src / "vitest.config.ts").write_text('d1Databases: { UNMIGRATED_DB: "unmigrated" }\n')
        (self.src / "test" / "a.test.ts").write_text("")
        (self.src / "migrations").mkdir()
        (self.src / "migrations" / "0001_a.sql").write_text("SELECT 1;\n")

    def commit(self):
        """The pinned candidate, as the hosted proof pins it: the merge of a base and a source, with its record."""
        git = lambda *a: subprocess.run(["git", "-C", str(self.src), "-c", "user.name=t", "-c", "user.email=t@example.invalid",
                                         *a], check=True, capture_output=True, text=True).stdout.strip()
        git("init", "-q", "-b", "base")
        git("commit", "-q", "--allow-empty", "-m", "base")
        git("checkout", "-q", "-b", "source")
        git("add", ".")
        git("commit", "-qm", "candidate")
        git("checkout", "-q", "base")
        git("merge", "-q", "--no-ff", "-m", "merge", "source")
        migration = hashlib.sha256(b"SELECT 1;\n").hexdigest()
        self.record = {"commit": git("rev-parse", "HEAD"), "tree": git("rev-parse", "HEAD^{tree}"),
                       "base": git("rev-parse", "HEAD^1"), "source": git("rev-parse", "HEAD^2"),
                       "frozen": {"0001_a.sql": migration}, "bundle": {"migrations/0001_a.sql": migration}}
        (self.tmp / "pins.json").write_text(json.dumps(self.record))
        return self.record["commit"]

    def run_mjs(self, *args, **env):
        p = subprocess.run(["node", str(RUN), *args], capture_output=True, text=True, timeout=60, cwd=self.tmp,
                           env={"PATH": f"{self.tmp / 'bin'}:{os.environ['PATH']}", "TMPDIR": str(self.tmp),
                                "PINS": str(self.tmp / "pins.json"), "DOCKER_LOG": str(self.tmp / "docker.log"),
                                "CLOUDFLARE_API_TOKEN": "secret", **env})
        log = self.tmp / "docker.log"
        return p.returncode, p.stdout, [json.loads(l) for l in log.read_text().splitlines()] if log.exists() else []

    def verify(self, untracked=None):
        side = lambda fault: {"at": 1, "rules": [], "captures": [], "catalog": {"store_product_slug": [{"slug": "a-$&-b"}]},
                              "previous": None, "fault": fault}
        data = {"commit": self.commit(), "a": side("malformed JSON"), "b": side(None), "c": side(None), "siteDrops": []}
        if untracked:
            (self.src / "test" / "zz-verify.test.ts").write_text(untracked)
        (self.tmp / "input.json").write_text(json.dumps(data))
        return self.run_mjs("verify", str(self.tmp / "input.json"), str(self.src), str(self.tmp / "out"))

    def test_the_candidate_runs_only_in_pinned_containers_and_never_overwrites_a_verifier_file(self):
        code, out, calls = self.verify(untracked="the maintainer's own file")
        self.assertEqual(code, 1)  # the fake runs no tests
        self.assertIn("verifier a exited", out)
        self.assertEqual((self.src / "test" / "zz-verify.test.ts").read_text(), "the maintainer's own file")
        self.assertEqual([c[c.index("--network") + 1] for c in calls], ["bridge", "none"])  # npm ci, then pass A
        for c in calls:
            self.assertIn(IMAGE, c)
            self.assertEqual(c[c.index("--cap-drop") + 1], "ALL")
            self.assertNotIn("secret", json.dumps(c))
            work = next(v for k, v in zip(c, c[1:]) if k == "--volume" and v.endswith(":/w"))
            self.assertFalse(work.startswith(f"{self.src}:"))  # a copy, never the checkout
        self.assertFalse(list(self.tmp.glob("alert-shadow-*")))
        self.assertIn('"slug":"a-$&-b"', (self.tmp / "docker.log.test").read_text())  # the input exactly as exported

    def test_a_candidate_that_tracks_a_verifier_file_is_refused(self):
        (self.src / "test" / "zz-ledger.ts").write_text("the candidate's own file")
        code, out, calls = self.verify()
        self.assertEqual(code, 1)
        self.assertIn("the candidate has its own", out)
        self.assertEqual(len(calls), 1)  # npm ci only: no pass ran
        self.assertEqual((self.src / "test" / "zz-ledger.ts").read_text(), "the candidate's own file")

    def test_a_candidate_that_links_its_config_out_of_the_tree_is_refused(self):
        (self.tmp / "outside.ts").write_text("outside")
        (self.src / "vitest.config.ts").unlink()
        (self.src / "vitest.config.ts").symlink_to(self.tmp / "outside.ts")
        code, out, calls = self.verify()
        self.assertEqual((code, len(calls)), (1, 1))
        self.assertIn("links its test files", out)
        self.assertEqual((self.tmp / "outside.ts").read_text(), "outside")

    def test_a_build_keeps_only_plain_files(self):
        self.commit()
        code, out, _ = self.run_mjs("build", str(self.src), str(self.tmp / "bundle"))
        self.assertEqual(code, 0, out)
        self.assertEqual((self.tmp / "bundle" / "worker" / "index.js").read_text(), "built")
        code, out, _ = self.run_mjs("build", str(self.src), str(self.tmp / "linked"), FAKE_LINK="1")
        self.assertEqual(code, 1)
        self.assertIn("the build left a link or special file", out)
        (self.src / "vitest.config.ts").write_text("edited")
        self.assertEqual(self.run_mjs("build", str(self.src), str(self.tmp / "dirty"))[0], 3)

    def test_a_replay_runs_no_container_with_a_credential_set_or_another_recovery_tool(self):
        self.commit()
        given = self.tmp / "in"
        given.mkdir()
        for name in ("start.sql", "stale.sql", "end.sql", "final.json"):
            (given / name).write_text("")
        replay = lambda **env: self.run_mjs("replay", str(self.src), str(given), str(self.tmp / "out"), **env)
        code, out, calls = replay(GITHUB_TOKEN="t")
        self.assertEqual((code, calls), (3, []))
        self.assertIn("no credential may be set: CLOUDFLARE_API_TOKEN, GITHUB_TOKEN", out)
        code, out, calls = replay(CLOUDFLARE_API_TOKEN="")
        self.assertEqual((code, calls), (3, []))
        self.assertIn("scripts/alert-recovery.mjs is not the reviewed one", out)

    def test_a_replay_that_did_not_pass_leaves_no_release(self):
        tool = b"// the reviewed recovery tool\n"
        (self.src / "scripts").mkdir()
        (self.src / "scripts" / "alert-recovery.mjs").write_bytes(tool)
        self.commit()
        (self.tmp / "pins.json").write_text(json.dumps({**self.record, "tool": {
            "scripts/alert-recovery.mjs": hashlib.sha256(tool).hexdigest()}}))
        given = self.tmp / "in"
        given.mkdir()
        for name in ("start.sql", "stale.sql", "end.sql", "final.json"):
            (given / name).write_text("")
        out = self.tmp / "out"  # one directory: each replay follows a clean one there
        for mode, want in [("clean", 0), ("failed", 1), ("clean", 0), ("stale-output", 1), ("clean", 0),
                           ("stale-missing", 1)]:
            code, text, calls = self.run_mjs("replay", str(self.src), str(given), str(out),
                                             CLOUDFLARE_API_TOKEN="", FAKE_REPLAY=mode)
            self.assertEqual(code, want, (mode, text))
            self.assertEqual(calls[-1][calls[-1].index("--network") + 1], "none")
            left = sorted(f.name for f in out.iterdir())
            if mode == "clean":
                self.assertEqual(left, ["release.sql", "replay.json", "replay.log", "results.jsonl"])
                self.assertIs(json.loads((out / "replay.json").read_text())["passed"], True)
            else:  # whatever the container left, nothing here can authorize a release
                self.assertEqual(left, ["replay.log", "results.jsonl"], mode)

    def test_a_record_that_does_not_describe_the_pinned_commit_is_refused_before_any_container(self):
        self.commit()
        stale = {"tree": "0" * 40, "base": self.record["source"], "source": self.record["base"], "patches": [],
                 "frozen": {"0001_a.sql": "0" * 64}, "bundle": {"migrations/0001_a.sql": "0" * 64}}
        for field, reason in [("tree", "is not the commit's"), ("base", "are not the commit's parents"),
                              ("patches", "patches are listed"), ("frozen", "frozen 0001_a.sql"),
                              ("bundle", "bundle migrations/0001_a.sql")]:
            (self.tmp / "pins.json").write_text(json.dumps({**self.record, field: stale[field]}))
            for mode in (["build", str(self.src), str(self.tmp / f"b-{field}")],
                         ["ledger", str(self.src), str(self.tmp / f"l-{field}")]):
                code, out, calls = self.run_mjs(*mode)
                self.assertEqual((code, calls), (3, []), (field, mode[0], out))
                self.assertIn(reason, out)


CHECK_RELEASE = """
import { checkRelease, releaseStatements } from %s;
const { commit, token, hold, readings, products, falls, extra, said } = JSON.parse(process.argv[1]);
const rows = falls.map(([previous_minor, final_minor, observed_at]) => ({
  id: `release:${JSON.stringify(["steam", "us", "USD", "990001", observed_at])}`, store: "steam", region: "us",
  product_id: "990001", currency: "USD", previous_minor, final_minor, observed_at }));
const head = `-- replayed ${said[0]} readings (${said[1]} applied) with seq 2 to 4 on ${commit}, releasing what production's alerts cover of ${rows.length} price falls from seq 3 to 4 under hold ${token}\\n`;
const file = head + releaseStatements([["steam", "us", 200], ["steam", "us", 300]], rows).map((s) => `${s};\\n`).join("") + extra;
const { problems, falls: released } = checkRelease(file, { hold, readings, commit: "c".repeat(40), products });
console.log(JSON.stringify({ problems, released: released?.length ?? 0 }));
"""


class Recovery(unittest.TestCase):
    """The apply job applies a replayed release only when it is exactly the reviewed statements for the live hold."""

    def check(self, **change):
        token = "a" * 32
        case = {"commit": "c" * 40, "token": token, "products": ["990001"], "extra": "", "said": [3, 3],
                "falls": [[1800, 1500, 200], [1500, 1200, 300]],
                "hold": {"token": token, "start_after": 1, "held_after": 2, "lifted_through": 4},
                "readings": [{"seq": s, "store": "steam", "region": "us", "check_key": "990001", "fetched_at": a,
                              "body_hash": f"h{s}", "part": 0, "reading": "{}"} for s, a in ((2, 100), (3, 200), (4, 300))]}
        case.update(change)
        module = json.dumps((RUN.parent / "recovery-sql.mjs").as_uri())
        p = subprocess.run(["node", "--input-type=module", "-e", CHECK_RELEASE % module, json.dumps(case)],
                           capture_output=True, text=True, timeout=60, check=True)
        return json.loads(p.stdout)

    def test_only_the_reviewed_release_for_the_live_hold_is_applied(self):
        self.assertEqual(self.check(), {"problems": [], "released": 2})
        hold = {"token": "a" * 32, "start_after": 1, "held_after": 2, "lifted_through": 4}
        for change, reason in [
            ({"token": "b" * 32}, "not the site's"),
            ({"commit": "d" * 40}, "not cccc"),
            ({"hold": {**hold, "lifted_through": None}}, "not lifted"),
            ({"hold": {**hold, "held_after": 1}}, "released seq 3 to 4, not 2 to 4"),
            ({"readings": []}, "not the hold's"),
            ({"products": ["990002"]}, "not a fall the rehearsal can release"),
            ({"falls": [[1500, 1800, 200], [1500, 1200, 300]]}, "not a fall the rehearsal can release"),
            ({"extra": "DELETE FROM accounts;\n"}, "not exactly the reviewed statements"),
            ({"said": [0, 0]}, "says it replayed 0 readings (0 applied), not the site's 3 (3 not private)"),
            ({"said": [3, 2]}, "not the site's 3 (3 not private)"),
        ]:
            result = self.check(**change)
            self.assertEqual(result["released"], 0, change)
            self.assertTrue(any(reason in p for p in result["problems"]), (change, result))


REPLAY_PROBLEMS = """
import { createHash } from "node:crypto";
import { replayProblems } from %s;
const cases = JSON.parse(process.argv[1]);
const release = "-- replayed\\nDELETE;\\n";
const clean = () => ({ status: 0, codes: { hold: 0, snapshot: 0, end: 0 },
  cases: { release: { code: 0, error: "summary" }, "stale-end": { code: 1, sql: "", error: "taken under hold" },
           "stale-start": { code: 1, sql: "", error: "not the one hold records" } },
  releaseSha256: createHash("sha256").update(release).digest("hex") });
const out = {};
for (const [name, change] of Object.entries(cases)) {
  const record = clean();
  let text = release, result = ["success"];
  new Function("record", "set", "unset", change)(record, (t, r) => { if (t !== undefined) text = t; if (r !== undefined) result = [r]; },
    () => { result = []; });
  out[name] = replayProblems(name === "no record" ? null : record, text, ...result);
}
console.log(JSON.stringify(out));
"""


class ReplayGate(unittest.TestCase):
    """The apply job's gate: only a replay job that succeeded, with a complete record, authorizes a release."""

    def test_only_a_successful_complete_replay_authorizes_a_release(self):
        cases = {
            "clean": "",
            "job failed": "set(undefined, 'failure')",
            "job cancelled": "set(undefined, 'cancelled')",
            "job skipped": "set(undefined, 'skipped')",
            "no job result": "set(undefined, '')",
            "job result unset": "unset()",
            "container failed": "record.status = 1",
            "container killed": "record.status = null",
            "release failed": "record.cases.release.code = 1",
            "hold unknown": "record.codes.hold = null",
            "stale end with output": "record.cases['stale-end'].sql = 'unexpected output'",
            "stale end accepted": "record.cases['stale-end'].code = 0",
            "stale start missing": "delete record.cases['stale-start']",
            "stale start without output field": "delete record.cases['stale-start'].sql",
            "stale refusal without reason": "record.cases['stale-start'].error = ''",
            "release truncated": "set('-- replayed\\n')",
            "release empty": "set('')",
            "no record": "",
        }
        module = json.dumps((RUN.parent / "recovery-sql.mjs").as_uri())
        p = subprocess.run(["node", "--input-type=module", "-e", REPLAY_PROBLEMS % module, json.dumps(cases)],
                           capture_output=True, text=True, timeout=60, check=True)
        problems = json.loads(p.stdout)
        self.assertEqual(problems["clean"], [])
        for name in cases:
            if name != "clean":
                self.assertTrue(problems[name], name)

    def test_the_workflow_releases_only_after_a_successful_replay_and_deletes_only_a_confirmed_site(self):
        workflow = (RUN.parents[2] / "workflows" / "test-site.yml").read_text()
        job = lambda name: workflow.split(f"\n  {name}:\n")[1].split("\n  delete:\n")[0].split("\n  recovery-apply:\n")[0]
        step = lambda text, name: next(s for s in text.split("\n      - ") if s.startswith(f"name: {name}"))
        replay, apply = job("recovery-replay"), workflow.split("\n  recovery-apply:\n")[1].split("\n  delete:\n")[0]
        self.assertIn("if: success()", step(replay, "Keep the replay's release"))
        log = step(replay, "Keep the failed replay's log")
        self.assertIn("if: failure()", log)
        self.assertNotIn("release.sql", log)
        self.assertNotIn("replay.json", log)
        self.assertIn("REPLAY_RESULT: ${{ needs.recovery-replay.result }}", step(apply, "Apply the release"))
        self.assertIn("if: always() && steps.apply.outputs.confirmed == 'true'", step(apply, "Delete the site"))
        self.assertIn("if: always()\n", step(apply, "Record the rehearsal's writes"))
        self.assertIn("SITE_HALF: ${{ needs.deploy.outputs.recovery }}", step(apply, "Record the rehearsal's writes"))
        # the rows precheck measured for the migrations reach both finish steps outside the ledger
        self.assertIn("migration_rows: ${{ steps.shadow_precheck.outputs.migration_rows }}", workflow.split("\n  deploy:\n")[1])
        self.assertIn("MIGRATION_ROWS: ${{ needs.deploy.outputs.migration_rows }}", step(apply, "Record the rehearsal's writes"))
        self.assertIn("MIGRATION_ROWS: ${{ steps.shadow_precheck.outputs.migration_rows }}",
                      step(workflow.split("\n  deploy:\n")[1], "Record the alert shadow proof's writes"))
        self.assertNotIn("environment:", replay)
        self.assertNotIn("secrets.", replay)

    def test_a_failed_fetch_never_releases_and_still_lets_apply_confirm_roll_back_and_delete(self):
        workflow = (RUN.parents[2] / "workflows" / "test-site.yml").read_text()
        apply = workflow.split("\n  recovery-apply:\n")[1].split("\n  delete:\n")[0]
        step = lambda name: next(s for s in apply.split("\n      - ") if s.startswith(f"name: {name}"))
        run = step("Fetch the site half's").split("run: |\n")[1]
        script = "\n".join(line[10:] for line in run.splitlines())
        self.assertIn("if: ${{ !cancelled() }}", step("Apply the release"))
        before_apply = apply.split("\n      - name: Apply the release")[0].split("\n    steps:\n")[1]
        self.assertEqual(before_apply.count("\n      - "), 3)  # checkout, setup-node, fetch
        for s in before_apply.split("\n      - ")[1:]:
            self.assertIn("if: always()\n", s)  # a cancelled run still brings the ledger to finish
        self.assertIn("FETCHED: ${{ steps.fetch.outputs.fetched }}", step("Apply the release"))
        site, inp, rep = "alert-recovery-site-k-1", "alert-recovery-input-42", "alert-recovery-replay-42"
        files = {site: ["site.json", "writes-k.jsonl", "tables-after-setup.json"],
                 inp: ["start.sql", "stale.sql", "end.sql", "final.json"], rep: ["replay.json", "release.sql"]}
        # gh as the step calls it: the run's artifact listing, or one artifact's zip; FAIL names artifacts whose download
        # breaks after the bytes before it were written, BAD those whose zip holds a name the unpacker refuses
        gh = """gh() { case "$2" in
          */zip) id="${2%/zip}"; id="${id##*/}"; n="$(sed -n "${id}p" "$RUNNER_TEMP/names")"
            if [[ " $FAIL " == *" $n "* ]]; then head -c 40 "$RUNNER_TEMP/$n.zip"; return 1; fi; cat "$RUNNER_TEMP/$n.zip";;
          *) echo "$LIST";; esac; }\n"""
        cases = {  # saved artifacts, replay job result, broken downloads, refused zips -> fetched
            "all whole": ([site, inp, rep], "success", "", "", "true"),
            "input missing": ([site, rep], "success", "", "", "false"),
            "site missing": ([inp, rep], "success", "", "", "false"),
            "replay missing": ([site, inp], "success", "", "", "false"),
            "replay job failed": ([site, inp, rep], "failure", "", "", "false"),
            "input breaks after the site arrived": ([site, inp, rep], "success", inp, "", "false"),
            "replay breaks part way": ([site, inp, rep], "success", rep, "", "false"),
            "input zip refused part way": ([site, inp, rep], "success", "", inp, "false"),
        }
        for name, (saved, result, fail, bad, fetched) in cases.items():
            with self.subTest(name), tempfile.TemporaryDirectory() as d:
                tmp = pathlib.Path(d)
                for artifact, names in files.items():
                    with zipfile.ZipFile(tmp / f"{artifact}.zip", "w") as z:
                        for n in names[:1] + ([".hidden"] if artifact == bad else []) + names[1:]:
                            z.writestr(n, artifact)
                (tmp / "names").write_text("".join(f"{n}\n" for n in saved))
                listing = {"artifacts": [{"name": n, "id": i + 1, "size_in_bytes": 800, "expired": False}
                                         for i, n in enumerate(saved)]}
                p = subprocess.run(["bash", "-eo", "pipefail", "-c", gh + script], capture_output=True, text=True,
                                   timeout=60, env={"PATH": os.environ["PATH"], "RUNNER_TEMP": d, "GITHUB_OUTPUT": f"{d}/out",
                                                    "SITE_KEY": "k", "GITHUB_RUN_ATTEMPT": "1", "GITHUB_RUN_ID": "42",
                                                    "GITHUB_REPOSITORY": "fixture", "REPLAY_RESULT": result,
                                                    "LIST": json.dumps(listing), "FAIL": fail})
                self.assertEqual(p.returncode, 0, p.stderr)
                self.assertEqual((tmp / "out").read_text(), f"fetched={fetched}\n")
                # the site half's files arrive whenever they were saved whole, so apply can still confirm the site,
                # and no artifact's files land in another's place
                self.assertEqual((tmp / "alert-recovery" / "site.json").exists(), site in saved, p.stdout)
                for artifact, where in [(inp, "alert-recovery/recovery-input"), (rep, "alert-recovery-replay")]:
                    for f in (tmp / where).glob("*") if (tmp / where).exists() else []:
                        self.assertEqual(f.read_text(), artifact, f)


if __name__ == "__main__":
    unittest.main()
