"""Persistent collection and authenticated access for INTEL FUSION."""

import asyncio
from collections import Counter, defaultdict
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
import fcntl
import hashlib
import hmac
import io
import json
import logging
import os
from pathlib import Path
import re
import sqlite3
from typing import Literal
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from uuid import uuid4
from xml.sax.saxutils import escape

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy.engine import make_url

from . import cyberdash, fusion_sources as feeds
from .config import get_settings
from .fusion_presets import PRESETS, WIDGETS

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/fusion/v1", tags=["INTEL FUSION"])
bearer = HTTPBearer(auto_error=False)
SOURCES = feeds.catalog()
WINDOWS = {"10m": 600, "1h": 3600, "6h": 21600, "24h": 86400, "7d": 604800}
Window = Literal["10m", "1h", "6h", "24h", "7d"]
SEVERITY = {"unknown": 0, "low": 1, "moderate": 2, "medium": 2, "high": 3, "critical": 4}
COUNTRIES = {
    "US": ("united states", "u.s."), "GB": ("united kingdom", "britain", "u.k."),
    "CN": ("china", "chinese"), "RU": ("russia", "russian"), "UA": ("ukraine", "ukrainian"),
    "IR": ("iran", "iranian"), "IL": ("israel", "israeli"), "TW": ("taiwan",),
    "KP": ("north korea", "dprk"), "KR": ("south korea",), "JP": ("japan",),
    "AU": ("australia",), "CA": ("canada",), "DE": ("germany",), "FR": ("france",),
    "PL": ("poland",), "IN": ("india",), "BR": ("brazil",), "BY": ("belarus",),
    "CH": ("switzerland",), "IT": ("italy",), "NL": ("netherlands",),
}
SCHEMA = """
CREATE TABLE IF NOT EXISTS config (id TEXT PRIMARY KEY, data TEXT NOT NULL, position INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS source_health (id TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS report (
    id TEXT PRIMARY KEY, source TEXT NOT NULL, first_seen TEXT NOT NULL,
    last_change TEXT NOT NULL, fingerprint TEXT NOT NULL, data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS report_changed ON report (last_change DESC);
CREATE TABLE IF NOT EXISTS event (
    id INTEGER PRIMARY KEY, report_id TEXT NOT NULL, recorded TEXT NOT NULL,
    kind TEXT NOT NULL, data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS event_time ON event (recorded DESC, id DESC);
CREATE INDEX IF NOT EXISTS event_report ON event (report_id, id DESC);
"""


def now():
    return datetime.now(timezone.utc)


def db_path():
    override = os.getenv("FUSION_DB_PATH")
    if override:
        return Path(override)
    database = make_url(get_settings().database_url)
    return Path(database.database or "./intel1000.db").with_name("intel-fusion.sqlite3") if database.get_backend_name() == "sqlite" else Path("data/intel-fusion.sqlite3")


@contextmanager
def db():
    connection = sqlite3.connect(db_path(), timeout=10)
    connection.row_factory = sqlite3.Row
    try:
        with connection:
            yield connection
    finally:
        connection.close()


def initialize():
    db_path().parent.mkdir(parents=True, exist_ok=True)
    with db() as connection:
        connection.execute("PRAGMA journal_mode=WAL")
        connection.executescript(SCHEMA)


class CustomFeed(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=90)
    url: str = Field(min_length=10, max_length=500)

    @field_validator("url")
    @classmethod
    def validate_url(cls, value):
        feeds.public_feed_url(value)
        return value


class Widget(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: str
    width: int = Field(default=1, ge=1, le=3)
    height: int = Field(default=300, ge=200, le=850)

    @field_validator("kind")
    @classmethod
    def known_kind(cls, value):
        if value not in WIDGETS:
            raise ValueError("Unknown widget")
        return value


class Config(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=90)
    sources: list[str] = Field(default_factory=list, max_length=100)
    custom_feeds: list[CustomFeed] = Field(default_factory=list, max_length=10)
    keywords: list[str] = Field(default_factory=list, max_length=60)
    exclusions: list[str] = Field(default_factory=list, max_length=60)
    vendors: list[str] = Field(default_factory=list, max_length=40)
    products: list[str] = Field(default_factory=list, max_length=40)
    cves: list[str] = Field(default_factory=list, max_length=40)
    asns: list[str] = Field(default_factory=list, max_length=40)
    regions: list[str] = Field(default_factory=list, max_length=40)
    severity: Literal["any", "low", "medium", "high", "critical"] = "any"
    refresh_minutes: int = Field(default=10, ge=1, le=120)
    notifications: Literal["off", "emergency", "delta"] = "off"
    widgets: list[Widget] = Field(default_factory=lambda: [Widget(kind=k, width=2 if k in {"ticker", "map"} else 1) for k in WIDGETS], max_length=len(WIDGETS))

    @field_validator("keywords", "exclusions", "vendors", "products", "cves", "asns", "regions")
    @classmethod
    def clean_terms(cls, values):
        if any(len(value) > 120 for value in values):
            raise ValueError("Filter terms must be at most 120 characters")
        return list(dict.fromkeys(value.strip() for value in values if value.strip()))

    @model_validator(mode="after")
    def validate_dashboard(self):
        if set(self.sources) - SOURCES.keys():
            raise ValueError("Unknown source ID")
        if len({widget.kind for widget in self.widgets}) != len(self.widgets):
            raise ValueError("Widget types must be unique")
        if any(not cyberdash.CVE_ID.fullmatch(value.upper()) for value in self.cves):
            raise ValueError("Invalid CVE filter")
        if any(not re.fullmatch(r"(?:AS)?[0-9]{1,10}", value, re.I) for value in self.asns):
            raise ValueError("Invalid ASN filter")
        return self


class DashboardOrder(BaseModel):
    ids: list[str] = Field(max_length=80)


def enabled():
    return any(len(os.getenv(key, "")) >= 24 for key in ("FUSION_READ_TOKEN", "FUSION_EDITOR_TOKEN"))


def secrets_match(value, expected):
    return bool(expected and len(expected) >= 24 and hmac.compare_digest(value.encode(), expected.encode()))


def check_token(credentials, write=False):
    token = credentials.credentials if credentials else ""
    if secrets_match(token, os.getenv("FUSION_EDITOR_TOKEN")):
        return
    if not write and secrets_match(token, os.getenv("FUSION_READ_TOKEN")):
        return
    raise HTTPException(403 if token else 401, "INTEL FUSION access required",
                        headers={"WWW-Authenticate": "Bearer", "Cache-Control": "no-store"})


def reader(credentials: HTTPAuthorizationCredentials | None = Depends(bearer)):
    check_token(credentials)


def editor(credentials: HTTPAuthorizationCredentials | None = Depends(bearer)):
    check_token(credentials, write=True)


def private_response(response: Response):
    response.headers["Cache-Control"] = "private, no-store"


def custom_id(url):
    return "custom-" + hashlib.sha256(url.encode()).hexdigest()[:24]


def list_dashboards(connection):
    presets = [
        {"id": key, "preset": True, **Config(name=name, keywords=terms).model_dump()}
        for key, name, terms in PRESETS
    ]
    return presets + [
        {"id": row["id"], "preset": False, **json.loads(row["data"])}
        for row in connection.execute("SELECT id, data FROM config ORDER BY position, id")
    ]


def get_dashboard(connection, key):
    result = next((item for item in list_dashboards(connection) if item["id"] == key), None)
    if result is None:
        raise HTTPException(404, "Dashboard unavailable")
    return result


def all_sources(connection):
    sources = dict(SOURCES)
    for dashboard in list_dashboards(connection):
        for feed in dashboard["custom_feeds"]:
            key = custom_id(feed["url"])
            sources[key] = {
                "id": key, "name": feed["name"], "group": "Custom", "url": feed["url"],
                "feed": feed["url"], "origin": urlsplit(feed["url"]).hostname,
                "adapter": "custom", "interval": 600, "integrations": ["INTEL FUSION"],
            }
    return sources


def source_health(connection, sources):
    health = {row["id"]: json.loads(row["data"]) for row in connection.execute("SELECT * FROM source_health")}
    result = []
    for key, source in sources.items():
        health_state = {k: v for k, v in health.get(key, {}).items() if k not in {"etag", "last_modified"}}
        state = health_state.pop("status", "reference" if source["adapter"] == "reference" else "pending")
        if state == "healthy" and health_state.get("last_success"):
            if datetime.fromisoformat(health_state["last_success"]) < now() - timedelta(seconds=source["interval"] * 3):
                state = "stale"
        result.append({**source, **health_state, "status": state})
    return result


def contains(text, term):
    return bool(re.search(r"(?<!\w)" + re.escape(term.casefold()) + r"(?!\w)", text.casefold()))


def canonical_url(value):
    parts = urlsplit(value)
    query = [(key, val) for key, val in parse_qsl(parts.query) if not key.lower().startswith("utm_") and key.lower() not in {"fbclid", "gclid", "mc_cid", "mc_eid"}]
    return urlunsplit((parts.scheme.lower(), parts.netloc.lower().removeprefix("www."),
                       parts.path.rstrip("/") or "/", urlencode(sorted(query)), ""))


def normalize(source, item, collected):
    title = cyberdash.excerpt(item["title"])
    description = cyberdash.excerpt(item.get("description"))
    text = f"{title} {description}"
    cves = sorted(set(item.get("cves") or re.findall(r"\bCVE-\d{4}-\d{4,19}\b", text.upper())))
    asns = sorted(set(item.get("asns") or re.findall(r"\bAS\d{1,10}\b", text.upper())))
    status = item.get("status")
    if not status:
        if source["group"] in {"Community", "Custom"} or source["id"] in {"oss", "fulldisclosure"}:
            status = "unverified claim"
        elif re.search(r"\b(?:public|published|released) (?:proof.of.concept|poc)\b|\bproof.of.concept (?:released|published|available)\b", text, re.I):
            status = "reported public PoC"
        elif re.search(r"\b(?:observed|detected|blocked) (?:attempted exploitation|exploitation attempts)\b", text, re.I):
            status = "reported exploitation attempts"
        elif source["group"] in {"Advisories", "Government"}:
            status = "disclosed vulnerability" if cves else "published advisory"
        else:
            status = "publisher report"
    confidence = "high" if status == "confirmed exploitation" else "low" if status == "unverified claim" else "moderate"
    severity = str(item.get("severity", "unknown")).lower()
    iocs = re.findall(r"\b(?:SHA-?256|IOC)\s*[:=]\s*([a-f0-9]{64})\b", text, re.I)
    regions = [code for code, terms in COUNTRIES.items() if any(contains(text, term) for term in terms)]
    return {
        "title": title, "description": description, "url": item["url"],
        "source": source["id"], "publisher": source["name"], "origin": source["origin"],
        "group": source["group"], "published_at": feeds.iso(item.get("published_at")),
        "updated_at": feeds.iso(item.get("updated_at")), "collected_at": collected,
        "status": status, "confidence": confidence, "severity": severity if severity in SEVERITY else "unknown",
        "vendor": item.get("vendor"), "product": item.get("product"), "cves": cves, "asns": asns,
        "regions": regions, "iocs": list(dict.fromkeys(iocs)), "impact": item.get("impact"),
        "action": cyberdash.excerpt(item.get("action")) or (
            "Check affected versions and remediation in the linked advisory." if cves else None),
    }


def persist_collection(source, items, state, when):
    collected = when.isoformat()
    with db() as connection:
        for item in items:
            record = normalize(source, item, collected)
            identity = item.get("identity") or canonical_url(record["url"])
            key = hashlib.sha256(f'{source["id"]}\n{identity}'.encode()).hexdigest()
            stable = {k: v for k, v in record.items() if k != "collected_at"}
            fingerprint = hashlib.sha256(json.dumps(stable, sort_keys=True).encode()).hexdigest()
            old = connection.execute("SELECT first_seen, fingerprint FROM report WHERE id=?", (key,)).fetchone()
            if old and old["fingerprint"] == fingerprint:
                continue
            record.update(id=key, first_seen=old["first_seen"] if old else collected)
            payload = json.dumps(record)
            connection.execute(
                """INSERT INTO report VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET last_change=excluded.last_change,
                fingerprint=excluded.fingerprint, data=excluded.data""",
                (key, source["id"], record["first_seen"], collected, fingerprint, payload),
            )
            connection.execute("INSERT INTO event(report_id, recorded, kind, data) VALUES (?, ?, ?, ?)",
                               (key, collected, "updated" if old else "new", payload))
        connection.execute("INSERT OR REPLACE INTO source_health VALUES (?, ?)",
                           (source["id"], json.dumps(state)))


def retry_seconds(value, fallback):
    if not value:
        return fallback
    try:
        return max(fallback, int(value))
    except ValueError:
        try:
            return max(fallback, int((parsedate_to_datetime(value) - now()).total_seconds()))
        except (ValueError, TypeError, OverflowError):
            return fallback


def source_snapshot():
    with db() as connection:
        sources = all_sources(connection)
        previous = {row["id"]: json.loads(row["data"]) for row in connection.execute("SELECT * FROM source_health")}
        return sources, previous


async def collect_due():
    # A file lock prevents duplicate collection when multiple server workers share this volume.
    with db_path().with_suffix(".lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        sources, previous = await asyncio.to_thread(source_snapshot)
        concurrency = asyncio.Semaphore(6)
        async with cyberdash.client() as http:
            async def poll(source):
                key = source["id"]
                old = previous.get(key, {})
                when = now()
                if source["adapter"] == "reference" or (old.get("next_check") and old["next_check"] > when.isoformat()):
                    return
                interval = source["interval"]
                async with concurrency:
                    try:
                        async with asyncio.timeout(20):
                            items, validators = await feeds.collect(http, source, old)
                        state = {**validators, "status": "healthy", "last_success": when.isoformat(),
                                 "failures": 0, "error": None}
                    except (TimeoutError, OSError, ValueError, TypeError, KeyError, httpx.HTTPError, feeds.Backoff) as error:
                        items = []
                        failures = old.get("failures", 0) + 1
                        interval = min(43200, interval * 2 ** min(failures, 6))
                        if isinstance(error, feeds.Backoff):
                            interval = retry_seconds(error.retry, interval)
                        state = {**old, "status": "stale" if old.get("last_success") else "unavailable",
                                 "failures": failures, "error": type(error).__name__}
                    state.update(last_attempt=when.isoformat(), next_check=(when + timedelta(seconds=interval)).isoformat())
                    await asyncio.to_thread(persist_collection, source, items, state, when)

            results = await asyncio.gather(*(poll(source) for source in sources.values()), return_exceptions=True)
            for result in results:
                if isinstance(result, Exception):
                    logger.error("Fusion source processing failed: %s", type(result).__name__)


def match(report, dashboard):
    selected_feeds = {custom_id(item["url"]) for item in dashboard["custom_feeds"]}
    if report["group"] == "Custom" and report["source"] not in selected_feeds:
        return False
    if dashboard["sources"] and report["source"] not in set(dashboard["sources"]) | selected_feeds:
        return False
    text = " ".join(str(report.get(key) or "") for key in
                    ("title", "description", "vendor", "product", "publisher", "impact"))
    text += " " + " ".join(report["cves"] + report["asns"])
    if any(contains(text, term) for term in dashboard["exclusions"]):
        return False
    if any(terms and not any(contains(text, term) for term in terms)
           for terms in (dashboard["keywords"], dashboard["vendors"], dashboard["products"])):
        return False
    if dashboard["cves"] and not set(map(str.upper, dashboard["cves"])).intersection(report["cves"]):
        return False
    if dashboard["asns"] and not {"AS" + value.upper().removeprefix("AS") for value in dashboard["asns"]}.intersection(report["asns"]):
        return False
    if dashboard["regions"] and not any(
        term.upper() in report["regions"] or any(
            contains(term, name) for code in report["regions"] for name in COUNTRIES.get(code, ()))
        for term in dashboard["regions"]
    ):
        return False
    return SEVERITY.get(report["severity"], 0) >= SEVERITY.get(dashboard["severity"], 0)


def syndicated_key(report):
    title = re.sub(r"[^\w]+", " ", report["title"].casefold()).strip()
    description = re.sub(r"[^\w]+", " ", report["description"].casefold()).strip()
    if len(title) >= 40 and len(description) >= 80:
        return title, description[:100]
    return None


def deduplicate(records):
    groups = []
    urls = {}
    syndicated = {}
    for record in records:
        # Structured catalog records each have independent item identities.
        url = canonical_url(record["url"]) if record["source"] != "ripe-as26077" else record["id"]
        fingerprint = syndicated_key(record)
        index = urls.get(url)
        if index is None and fingerprint is not None:
            index = syndicated.get(fingerprint)
        if index is None:
            index = len(groups)
            groups.append({**record, "reprints": []})
        else:
            groups[index]["reprints"].append({k: record[k] for k in ("id", "publisher", "url", "source")})
        urls[url] = index
        if fingerprint is not None:
            syndicated[fingerprint] = index
    return groups


def incidents(records):
    groups = defaultdict(list)
    for report in records:
        for cve in report["cves"]:
            groups[cve].append(report)
    result = []
    for cve, reports in groups.items():
        evidence = [r for r in reports if r["status"] == "confirmed exploitation"]
        emergency = any(
            row["published_at"] and datetime.fromisoformat(row["published_at"]) > now() - timedelta(days=7)
            and (row["impact"] == "ransomware" or SEVERITY.get(row["severity"], 0) >= 3)
            for row in evidence
        )
        result.append({
            "id": cve, "confidence": "high" if evidence else
            "moderate" if any(row["confidence"] == "moderate" for row in reports) else "low",
            "statuses": sorted({r["status"] for r in reports}),
            "emergency": emergency,
            "reason": "Recent confirmed exploitation with known ransomware use or a high/critical severity rating." if emergency else None,
            "publisher_origins": sorted({r["origin"] for r in reports}),
            "first_seen": min(r["first_seen"] for r in reports),
            "updated_at": max(r["collected_at"] for r in reports),
            "reports": reports[:30],
        })
    return sorted(result, key=lambda row: (row["emergency"], row["updated_at"]), reverse=True)


def intelligence(connection, dashboard, window, until):
    lower = (until - timedelta(seconds=WINDOWS[window])).isoformat()
    upper = until.isoformat()
    snapshots = connection.execute(
        """SELECT event.kind, event.data FROM event JOIN (
        SELECT report_id, MAX(id) AS id FROM event WHERE recorded > ? AND recorded <= ? GROUP BY report_id
        ) selected ON selected.id = event.id ORDER BY event.recorded DESC, event.id DESC""", (lower, upper))
    records = []
    for row in snapshots:
        record = json.loads(row["data"])
        if not match(record, dashboard):
            continue
        if row["kind"] == "new" and record["published_at"] and record["published_at"] <= lower:
            continue
        records.append({**record, "change": row["kind"]})
    unique = deduplicate(records)
    related = incidents(unique)
    region_counts = Counter(code for record in unique for code in record["regions"])
    timestamps = Counter(record["collected_at"][:10] for record in unique)
    return {
        "window": window, "since": lower, "through": upper, "dashboard": dashboard["id"],
        "unique_reports": len(unique), "updates": sum(r["change"] == "updated" for r in unique),
        "unverified": sum(r["status"] == "unverified claim" for r in unique),
        "first_collection": connection.execute("SELECT MIN(recorded) FROM event").fetchone()[0],
        "items": unique[:150], "incidents": related[:100], "emergencies": [row for row in related if row["emergency"]][:30],
        "regions": dict(region_counts), "trend": dict(sorted(timestamps.items())),
    }


@router.get("/dashboards", dependencies=[Depends(reader), Depends(private_response)])
def dashboards(credentials: HTTPAuthorizationCredentials = Depends(bearer)):
    with db() as connection:
        return {"dashboards": list_dashboards(connection), "widgets": WIDGETS,
                "can_edit": secrets_match(credentials.credentials, os.getenv("FUSION_EDITOR_TOKEN"))}


@router.post("/dashboards", status_code=201, dependencies=[Depends(editor), Depends(private_response)])
def create_dashboard(config: Config):
    key = uuid4().hex
    with db() as connection:
        connection.execute("BEGIN IMMEDIATE")
        if connection.execute("SELECT COUNT(*) FROM config").fetchone()[0] >= 80:
            raise HTTPException(409, "Custom dashboard limit reached")
        connection.execute("INSERT INTO config VALUES (?, ?, (SELECT COALESCE(MAX(position), 0)+1 FROM config))",
                           (key, config.model_dump_json()))
    return {"id": key, "preset": False, **config.model_dump()}


@router.put("/dashboards/order", dependencies=[Depends(editor), Depends(private_response)])
def reorder_dashboards(order: DashboardOrder):
    with db() as connection:
        connection.execute("BEGIN IMMEDIATE")
        keys = {row["id"] for row in connection.execute("SELECT id FROM config")}
        if len(order.ids) != len(keys) or set(order.ids) != keys:
            raise HTTPException(409, "Dashboard list changed. Reload and retry.")
        connection.executemany("UPDATE config SET position=? WHERE id=?", enumerate(order.ids))
    return {"ids": order.ids}


@router.put("/dashboards/{key}", dependencies=[Depends(editor), Depends(private_response)])
def change_dashboard(key: str, config: Config):
    with db() as connection:
        if not connection.execute("UPDATE config SET data=? WHERE id=?", (config.model_dump_json(), key)).rowcount:
            raise HTTPException(404, "Custom dashboard unavailable")
    return {"id": key, "preset": False, **config.model_dump()}


@router.delete("/dashboards/{key}", status_code=204, dependencies=[Depends(editor), Depends(private_response)])
def remove_dashboard(key: str):
    with db() as connection:
        if not connection.execute("DELETE FROM config WHERE id=?", (key,)).rowcount:
            raise HTTPException(404, "Custom dashboard unavailable")


@router.get("/source-health", dependencies=[Depends(reader), Depends(private_response)])
def health():
    with db() as connection:
        return {"sources": source_health(connection, all_sources(connection))}


@router.get("/intelligence", dependencies=[Depends(reader), Depends(private_response)])
@router.get("/deltas", dependencies=[Depends(reader), Depends(private_response)])
def current(dashboard: str = "overview", window: Window = "24h"):
    with db() as connection:
        return intelligence(connection, get_dashboard(connection, dashboard), window, now())


@router.get("/incidents/{cve}", dependencies=[Depends(reader), Depends(private_response)])
def incident_history(cve: str, limit: int = Query(75, ge=1, le=200), before: int | None = Query(None, ge=1)):
    cve = cve.upper()
    if not cyberdash.CVE_ID.fullmatch(cve):
        raise HTTPException(422, "Expected a CVE ID")
    with db() as connection:
        rows = connection.execute(
            """SELECT event.id, event.recorded, event.kind, event.data FROM event
            WHERE EXISTS (SELECT 1 FROM json_each(event.data, '$.cves') WHERE value=?)
            AND (? IS NULL OR event.id < ?) ORDER BY event.id DESC LIMIT ?""",
            (cve, before, before, limit + 1)).fetchall()
    return {
        "id": cve, "history": [{**dict(row), "data": json.loads(row["data"])} for row in rows[:limit]],
        "next_before": rows[limit - 1]["id"] if len(rows) > limit else None,
    }


@router.get("/report.pdf", dependencies=[Depends(reader)])
def report_pdf(dashboard: str = "overview", window: Window = "24h"):
    from reportlab.lib.styles import getSampleStyleSheet
    from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer

    with db() as connection:
        config = get_dashboard(connection, dashboard)
        report = intelligence(connection, config, window, now())
        health_rows = source_health(connection, all_sources(connection))
    file = io.BytesIO()
    styles = getSampleStyleSheet()
    flow = [
        Paragraph("INTEL FUSION", styles["Title"]),
        Paragraph(escape(config["name"]), styles["Heading2"]),
        Paragraph(f'{report["since"]} through {report["through"]} (UTC)', styles["Normal"]),
        Paragraph(f'{report["unique_reports"]} unique reports · {report["updates"]} updated · {len(report["emergencies"])} emergency alerts', styles["Normal"]),
        Paragraph(escape("Source health: " + ", ".join(f"{count} {state}" for state, count in
                  sorted(Counter(row["status"] for row in health_rows).items()))), styles["Normal"]),
    ]
    if not report["first_collection"]:
        flow.append(Paragraph("Collection has not recorded any reports.", styles["Normal"]))
    report_items = list({item["id"]: item for item in
                         [*(row["reports"][0] for row in report["emergencies"]), *report["items"][:50]]}.values())
    for item in report_items:
        flow.extend([
            Spacer(1, 8),
            Paragraph(escape(item["title"]), styles["Heading3"]),
            Paragraph(escape(f'{item["publisher"]} · {item["status"]} · {item["confidence"]} confidence'), styles["Normal"]),
            Paragraph(escape(f'Published {item["published_at"] or "unknown"} · collected {item["collected_at"]}'), styles["Normal"]),
            Paragraph(escape(item["description"] or ""), styles["Normal"]),
            Paragraph(escape(item["action"] or ""), styles["Normal"]),
            Paragraph(escape(item["url"]), styles["Normal"]),
        ])
    SimpleDocTemplate(file, title="INTEL FUSION Intelligence Report").build(flow)
    return Response(file.getvalue(), media_type="application/pdf", headers={
        "Content-Disposition": 'attachment; filename="intel-fusion.pdf"', "Cache-Control": "private, no-store",
    })
