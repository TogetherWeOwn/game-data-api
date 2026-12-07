import unittest
from unittest.mock import patch

from test_site_selftest import probe, wait_for


URL = "https://ts-game-data-api-selftest-api.example.workers.dev/"


class SelfTestProbeTests(unittest.TestCase):
    @patch("test_site_selftest.urllib.request.urlopen")
    def test_sends_worker_probe_user_agent(self, urlopen):
        response = urlopen.return_value.__enter__.return_value
        response.status = 200
        response.read.return_value = b"test-site ok"

        self.assertEqual(probe(URL), (200, True))
        request = urlopen.call_args.args[0]
        self.assertEqual(request.get_header("User-agent"), "game-data-api-test-site-selftest/1.0")

    @patch("test_site_selftest.time.sleep")
    @patch("test_site_selftest.probe", side_effect=[(403, False), (404, False), (404, False)])
    def test_waits_for_confirmed_absence(self, request_probe, sleep):
        wait_for(URL, expected=False, consecutive=2)

        self.assertEqual(request_probe.call_count, 3)
        self.assertEqual(sleep.call_count, 2)
