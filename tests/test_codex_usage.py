import importlib.util
import base64
import json
import unittest
from pathlib import Path
from unittest.mock import patch


SCRIPT = Path(__file__).parents[1] / "bin" / "ai-usage-fetch.py"
SPEC = importlib.util.spec_from_file_location("ai_usage_fetch", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class CodexUsageTest(unittest.TestCase):
    def test_weekly_primary_is_not_mislabeled_as_five_hour(self):
        result = MODULE.parse_codex_usage({
            "rate_limit": {
                "primary_window": {
                    "used_percent": 6,
                    "limit_window_seconds": 604800,
                    "reset_at": 123,
                },
                "secondary_window": None,
            },
        })

        self.assertIsNone(result["five_hour"]["pct"])
        self.assertEqual(result["seven_day"], {"pct": 6.0, "resets_at": 123.0})

    def test_primary_and_secondary_are_classified_by_duration(self):
        result = MODULE.parse_codex_usage({
            "rate_limit": {
                "primary_window": {
                    "used_percent": 12,
                    "limit_window_seconds": 18000,
                    "reset_at": 100,
                },
                "secondary_window": {
                    "used_percent": 34,
                    "limit_window_seconds": 604800,
                    "reset_at": 200,
                },
            },
        })

        self.assertEqual(result["five_hour"]["pct"], 12.0)
        self.assertEqual(result["seven_day"]["pct"], 34.0)

    def test_additional_model_limits_become_scoped_rows(self):
        result = MODULE.parse_codex_usage({
            "rate_limit": {},
            "additional_rate_limits": [{
                "limit_name": "GPT-5.3-Codex-Spark",
                "rate_limit": {
                    "primary_window": {
                        "used_percent": 10,
                        "limit_window_seconds": 18000,
                        "reset_at": 100,
                    },
                    "secondary_window": {
                        "used_percent": 20,
                        "limit_window_seconds": 604800,
                        "reset_at": 200,
                    },
                },
            }],
        })

        self.assertEqual(
            [item["label"] for item in result["scoped"]],
            ["GPT-5.3-Codex-Spark 5h", "GPT-5.3-Codex-Spark 7d"],
        )

    def test_only_available_supported_reset_deadlines_are_kept_in_order(self):
        available = {"status": "available", "reset_type": "codex_rate_limits"}
        with patch.object(MODULE.time, "time", return_value=1767225600):
            result = MODULE.codex_reset_credit_expirations({"credits": [
                {**available, "expires_at": "2026-01-03T00:00:00Z"},
                {**available, "expires_at": "2026-01-02T00:00:00+00:00"},
                {**available, "expires_at": "2026-01-01T00:00:00Z"},
                {**available, "expires_at": None},
                {**available, "expires_at": "bad timestamp"},
                {**available, "expires_at": "2026-01-02T00:00:00Z", "status": "redeemed"},
                {**available, "expires_at": "2026-01-02T00:00:00Z", "is_supported_by_plan": False},
            ]})
        self.assertEqual(result, [1767312000, 1767398400])

    def test_reset_lookup_failure_preserves_successful_usage(self):
        auth = {"tokens": {"access_token": "test-token", "account_id": "test-account"}}
        usage = {
            "rate_limit": {"primary_window": {
                "used_percent": 42, "limit_window_seconds": 604800, "reset_at": 123,
            }},
            "rate_limit_reset_credits": {"available_count": 1, "applicable_available_count": 0},
        }
        with patch.object(MODULE, "CODEX_CRED_PATH") as credentials, patch.object(
            MODULE, "http_request", side_effect=[usage, MODULE.FetchError("network", "offline")]
        ) as request, patch("sys.stderr"):
            credentials.open.return_value.__enter__.return_value.read.return_value = json.dumps(auth)
            result = MODULE.fetch_codex()

        self.assertEqual(result["seven_day"], {"pct": 42.0, "resets_at": 123.0})
        self.assertNotIn("reset_credit_expirations", result)
        self.assertEqual(request.call_args.args, (MODULE.CODEX_RESET_CREDITS_URL,))


class TiboResetTest(unittest.TestCase):
    def test_timeline_includes_tibos_reply(self):
        post = {"url": "https://x.com/thsottiaux/status/2137714741552595054",
                "text": "We will reset again tomorrow", "is_reply": True,
                "at": "2026-12-29T00:58:05Z"}
        now = MODULE.to_epoch("2026-12-29T02:30:00Z")
        feed = {"stale": False, "tweets": [post]}
        self.assertEqual(MODULE.parse_tibo_timeline(feed, now),
                         MODULE.to_epoch("2026-12-30T07:59:59Z"))
        self.assertIsNone(MODULE.parse_tibo_timeline({**feed, "stale": True}, now))
        self.assertIsNone(MODULE.parse_tibo_timeline(
            {**feed, "tweets": [{**post, "url": "https://x.com/someone/status/123"}]}, now))


    def test_tomorrow_uses_the_announced_timezone_and_expires(self):
        xml = b"""<rss><channel><item>
          <title>Tomorrow there is another reset. Lands by 4pm PST.</title>
          <link>https://teapawt.org/thsottiaux/status/123</link>
          <pubDate>Sun, 27 Dec 2026 01:21:52 GMT</pubDate>
        </item></channel></rss>"""
        deadline = MODULE.to_epoch("2026-12-28T00:00:00Z")
        self.assertEqual(MODULE.parse_tibo_reset(xml, deadline - 60), deadline)
        self.assertIsNone(MODULE.parse_tibo_reset(xml, deadline))
        self.assertIsNone(MODULE.parse_tibo_reset(xml.replace(b"another reset", b"a banked reset"), deadline - 60))
        date_only = xml.replace(b" Lands by 4pm PST.", b"")
        estimated = MODULE.to_epoch("2026-12-28T07:59:59Z")
        self.assertEqual(MODULE.parse_tibo_reset(date_only, deadline - 60), estimated)
        self.assertIsNone(MODULE.parse_tibo_reset(date_only, estimated))
        self.assertIsNone(MODULE.parse_tibo_reset(date_only.replace(b"Tomorrow", b"Soon"), deadline - 60))


class JwtPayloadTest(unittest.TestCase):
    def test_reads_user_id_for_kimi_account_deduplication(self):
        payload = base64.urlsafe_b64encode(json.dumps({
            "user_id": "same-account",
            "exp": 123,
        }).encode()).decode().rstrip("=")
        token = f"header.{payload}.signature"

        self.assertEqual(MODULE.jwt_payload(token)["user_id"], "same-account")
        self.assertEqual(MODULE.jwt_exp(token), 123.0)


if __name__ == "__main__":
    unittest.main()
