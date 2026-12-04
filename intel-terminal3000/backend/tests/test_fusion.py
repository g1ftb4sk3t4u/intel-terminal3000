"""INTEL FUSION isolated contract and evidence regressions."""

import asyncio
from datetime import timedelta
import os
import tempfile
import unittest
from unittest.mock import patch

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import fusion, fusion_sources

READ = "integration-test-credential-for-reader"
EDIT = "integration-test-credential-for-editor"


class FusionTests(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {
            "FUSION_DB_PATH": directory + "/fusion.sqlite3",
            "FUSION_READ_TOKEN": READ, "FUSION_EDITOR_TOKEN": EDIT,
        }))
        fusion.initialize()
        app = FastAPI()
        app.include_router(fusion.router)
        self.client = self.enterContext(TestClient(app))

    def request(self, method, path, token=READ, **kwargs):
        headers = {"Authorization": "Bearer " + token} if token else {}
        return self.client.request(method, "/api/fusion/v1/" + path, headers=headers, **kwargs)

    def publish(self, source="kev", title="Test router vulnerability CVE-2026-9999", **fields):
        timestamp = fusion.now() - timedelta(seconds=10)
        item = {"title": title, "url": "https://example.org/advisory", "published_at": timestamp.isoformat(),
                "description": "This is a synthetic test report about affected router products.", **fields}
        fusion.persist_collection(fusion.SOURCES[source], [item], {}, timestamp)

    def test_auth_and_dashboard_lifecycle(self):
        self.assertEqual(self.request("GET", "dashboards", None).status_code, 401)
        self.assertEqual(self.request("GET", "dashboards", "invalid").status_code, 403)
        self.assertEqual(self.request("POST", "dashboards", json={"name": "Demo"}).status_code, 403)
        presets = self.request("GET", "dashboards").json()["dashboards"]
        self.assertEqual(len(presets), 13)
        first = self.request("POST", "dashboards", EDIT, json={"name": "Test A", "vendors": ["Cisco"]})
        second = self.request("POST", "dashboards", EDIT, json={"name": "Test B"})
        self.assertEqual(first.status_code, 201)
        self.assertEqual(second.status_code, 201)
        a, b = first.json()["id"], second.json()["id"]
        self.assertEqual(self.request("PUT", "dashboards/order", EDIT, json={"ids": [b, a]}).status_code, 200)
        self.assertEqual(self.request("PUT", "dashboards/order", EDIT, json={"ids": [b, b]}).status_code, 409)
        self.assertEqual(self.request("PUT", "dashboards/" + a, EDIT, json={"name": "Renamed"}).status_code, 200)
        fusion.initialize()
        self.assertEqual([d["name"] for d in self.request("GET", "dashboards").json()["dashboards"][-2:]], ["Test B", "Renamed"])
        self.assertEqual(self.request("DELETE", "dashboards/" + a, EDIT).status_code, 204)
        self.assertEqual(self.request("DELETE", "dashboards/overview", EDIT).status_code, 404)

    def test_dedupe_and_confirmed_evidence(self):
        self.publish(source="thn")
        self.publish(source="bleep", url="https://www.example.org/advisory?utm_source=mirror")
        delta = self.request("GET", "deltas?window=10m").json()
        self.assertEqual(delta["unique_reports"], 1)
        self.assertEqual(len(delta["items"][0]["reprints"]), 1)
        self.assertFalse(delta["emergencies"])
        self.publish(identity="CVE-2026-9999", status="confirmed exploitation", impact="ransomware",
                     url="https://example.gov/catalog?search=CVE-2026-9999")
        for window in fusion.WINDOWS:
            delta = self.request("GET", "deltas?window=" + window).json()
            self.assertEqual(delta["unique_reports"], 2)
            self.assertEqual(delta["emergencies"][0]["confidence"], "high")
        response = self.request("GET", "incidents/CVE-2026-9999?limit=2")
        self.assertEqual(len(response.json()["history"]), 2)
        self.assertIsNotNone(response.json()["next_before"])
        report = self.request("GET", "report.pdf")
        self.assertTrue(report.content.startswith(b"%PDF-"))
        self.assertIn("no-store", report.headers["Cache-Control"])

    def test_refetches_and_backfill(self):
        timestamp = fusion.now()
        source = fusion.SOURCES["thn"]
        item = {"title": "Old report", "url": "https://example.org/old",
                "published_at": (timestamp - timedelta(days=30)).isoformat()}
        state = {"status": "healthy", "last_success": timestamp.isoformat()}
        fusion.persist_collection(source, [item], state, timestamp)
        fusion.persist_collection(source, [item], state, fusion.now())
        self.assertEqual(self.request("GET", "deltas?window=7d").json()["unique_reports"], 0)
        fusion.persist_collection(source, [{**item, "title": "Material update"}], state, fusion.now())
        delta = self.request("GET", "deltas?window=10m").json()
        self.assertEqual((delta["unique_reports"], delta["updates"]), (1, 1))
        health = self.request("GET", "source-health").json()["sources"]
        self.assertEqual(next(source for source in health if source["id"] == "thn")["status"], "healthy")

    def test_custom_feed_url_and_false_alerts(self):
        for url in ("http://example.org/feed", "https://example.org:25/feed",
                    "https://user:pass@example.org/feed", "https://example.org/feed?api_key=secret"):
            self.assertEqual(self.request("POST", "dashboards", EDIT, json={
                "name": "Invalid", "custom_feeds": [{"name": "Invalid", "url": url}],
            }).status_code, 422)
        private = [(None, None, None, None, ("127.0.0.1", 443))]
        with patch.object(fusion_sources.socket, "getaddrinfo", return_value=private):
            with self.assertRaises(ValueError):
                fusion_sources.fetch_custom("https://example.org/", {})
        self.publish(source="netsec", title="Public PoC and confirmed exploitation claimed: CVE-2026-9999")
        delta = self.request("GET", "deltas?window=10m").json()
        self.assertEqual(delta["items"][0]["status"], "unverified claim")
        self.assertFalse(delta["emergencies"])

    def test_structured_adapters(self):
        def fixture(request):
            if "routing-status" in request.url.path:
                return httpx.Response(200, json={"data": {
                    "query_time": "2026-12-01T00:00:00",
                    "announced_space": {"v4": {"prefixes": 20}, "v6": {"prefixes": 4}},
                }})
            if "rpki-validation" in request.url.path:
                return httpx.Response(200, json={"data": {"status": "invalid_asn"}})
            return httpx.Response(429, headers={"Retry-After": "3650"})

        async def test():
            async with httpx.AsyncClient(transport=httpx.MockTransport(fixture)) as client:
                routing, _ = await fusion_sources.collect(client, fusion.SOURCES["ripe-as26077"], {})
                self.assertIn("20 IPv4 and 4 IPv6", routing[0]["description"])
                rpki, _ = await fusion_sources.collect(client, fusion.SOURCES["ripe-rpki-as26077"], {})
                self.assertIn("invalid_asn", rpki[0]["description"])
                with self.assertRaises(fusion_sources.Backoff) as backoff:
                    await fusion_sources.collect(client, fusion.SOURCES["ubuntu"], {})
                self.assertEqual(fusion.retry_seconds(backoff.exception.retry, 600), 3650)

        asyncio.run(test())


if __name__ == "__main__":
    unittest.main()
