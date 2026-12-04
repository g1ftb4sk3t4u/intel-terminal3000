"""Passive adapters and HTTPS-only custom feeds for Intel Fusion."""

import asyncio
from calendar import timegm
from datetime import datetime, timezone
import http.client
import ipaddress
import json
import socket
import ssl
from urllib.parse import parse_qsl, urlsplit

import feedparser
import httpx

from . import cyberdash

LIMIT = 2_000_000
RIPE = "https://stat.ripe.net"
CA = ssl.create_default_context()

# Same publishers share an evidence origin, including when both apps use their feeds.
CHAT_ALIASES = {
    "bleep", "talos", "cyberscoop", "darkreading", "fulldisclosure", "ghsa", "ghlab",
    "google", "krebs", "oss", "portswigger", "projectzero", "securityweek", "thn",
    "record", "trailofbits", "unit42", "watchtowr", "wiz", "zdi", "kev",
}
ADDITIONAL = [
    ("chat-grey", "Threat labs", "GreyNoise · G1ftCh4t", "https://www.greynoise.io/blog", "https://api.greynoise.io/v3/articles/rss"),
    ("chat-osv", "Software security", "OSV Blog · G1ftCh4t", "https://osv.dev/", "https://osv.dev/blog/index.xml"),
    ("chat-ms", "Threat labs", "Microsoft Threat Intelligence · G1ftCh4t", "https://www.microsoft.com/en-us/security/blog/", "https://www.microsoft.com/en-us/security/blog/topic/threat-intelligence/feed/"),
    ("chat-sans", "News", "SANS ISC · G1ftCh4t", "https://isc.sans.edu/", "https://isc.sans.edu/rssfeed_full.xml"),
    ("chat-bbc", "News", "BBC World · G1ftCh4t", "https://www.bbc.com/news/world", "https://feeds.bbci.co.uk/news/world/rss.xml"),
    ("chat-guardian", "News", "Guardian World · G1ftCh4t", "https://www.theguardian.com/world", "https://www.theguardian.com/world/rss"),
    ("cert-eu", "Government", "CERT-EU", "https://cert.europa.eu/publications/security-advisories/", "https://cert.europa.eu/publications/security-advisories-rss"),
    ("cisa-ics", "Government", "CISA ICS Advisories", "https://www.cisa.gov/news-events/ics-advisories", "https://www.cisa.gov/cybersecurity-advisories/ics-advisories.xml"),
    ("cert-cc", "Government", "CERT/CC Vulnerability Notes", "https://kb.cert.org/vuls/", "https://kb.cert.org/vuls/atomfeed"),
    ("msrc", "Advisories", "Microsoft Security Response Center", "https://msrc.microsoft.com/update-guide", "https://api.msrc.microsoft.com/update-guide/rss"),
    ("ubuntu", "Advisories", "Ubuntu Security Notices", "https://ubuntu.com/security/notices", "https://ubuntu.com/security/notices/rss.xml"),
    ("siemens", "Advisories", "Siemens ProductCERT", "https://www.siemens.com/cert", "https://cert-portal.siemens.com/productcert/rss/advisories.atom"),
    ("ripe-labs", "Routing and DNS", "RIPE Labs", "https://labs.ripe.net/", "https://labs.ripe.net/rss/"),
    ("cloudflare", "Routing and DNS", "Cloudflare Blog", "https://blog.cloudflare.com/", "https://blog.cloudflare.com/rss/"),
    ("isc-dns", "Routing and DNS", "Internet Systems Consortium", "https://www.isc.org/blogs/", "https://www.isc.org/blogs/index.xml"),
    ("ripe-rpki-as26077", "Routing and DNS", "RIPE RPKI · AS26077", RIPE + "/AS26077", None),
    ("ripe-as26077", "Routing and DNS", "RIPE RIS · AS26077", RIPE + "/AS26077", None),
]
ORIGINS = {
    "ciscopsirt": "cisco", "talos": "cisco", "ciscocve": "cisco",
    "chat-ms": "microsoft", "msrc": "microsoft", "chat-sans": "sans",
    "chat-grey": "greynoise", "ghsa": "github", "ghlab": "github",
    "chat-osv": "google", "google": "google", "projectzero": "google",
    "cisa-ics": "cisa", "kev": "cisa", "nokiacve": "nokia", "nokiapsirt": "nokia",
}
CYBER = {source[0]: source for source in cyberdash.SOURCES}


def catalog():
    result = {}
    for key, group, name, _, link, feed in cyberdash.SOURCES:
        result[key] = {
            "id": key, "group": group, "name": name, "url": link, "feed": feed,
            "origin": ORIGINS.get(key, key),
            "integrations": ["Cyberdash"] + (["G1ftCh4t"] if key in CHAT_ALIASES else []),
            "adapter": "wire" if feed or key in {"hn", "ghsa"} else "reference",
            "interval": 600,
        }
    for key, group, name, link, feed in ADDITIONAL:
        result[key] = {
            "id": key, "group": group, "name": name, "url": link, "feed": feed,
            "origin": ORIGINS.get(key, key),
            "integrations": ["G1ftCh4t"] if key.startswith("chat-") else ["INTEL FUSION"],
            "adapter": "rss" if feed else "routing", "interval": 600 if feed else 1800,
        }
    result["ripe-rpki-as26077"]["adapter"] = "rpki"
    result["ghsa"]["adapter"] = "github"
    result["kev"].update(adapter="kev", interval=900)
    return result


def iso(value):
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return parsed.astimezone(timezone.utc).isoformat() if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc).isoformat()
    except (ValueError, OverflowError):
        return None


def public_feed_url(value):
    url = urlsplit(value)
    if (
        url.scheme != "https" or not url.hostname or url.username is not None
        or url.password is not None or url.port not in (None, 443) or url.fragment
        or not url.hostname.isascii() or "." not in url.hostname
        or any(character in value for character in "\\ \r\n\t")
    ):
        raise ValueError("Enter a public HTTPS feed URL on port 443")
    credential_fields = {"key", "token", "secret", "password", "auth", "sig", "apikey", "signature"}
    if any(set(key.casefold().replace("-", "_").split("_")) & credential_fields for key, _ in parse_qsl(url.query)):
        raise ValueError("Custom feeds must be public and cannot use credentials in the URL")
    return url


def fetch_custom(value, headers):
    """Validate all answers and pin the actual TLS connection to a public address."""
    url = public_feed_url(value)
    addresses = socket.getaddrinfo(url.hostname, 443, type=socket.SOCK_STREAM)
    if not addresses or any(
        not ipaddress.ip_address(info[4][0]).is_global
        or ipaddress.ip_address(info[4][0]).is_multicast for info in addresses
    ):
        raise ValueError("Custom feed host must resolve to public addresses")

    class PinnedHTTPSConnection(http.client.HTTPSConnection):
        def connect(self):
            raw = socket.create_connection((addresses[0][4][0], 443), self.timeout)
            try:
                self.sock = CA.wrap_socket(raw, server_hostname=url.hostname)
            except BaseException:
                raw.close()
                raise

    connection = PinnedHTTPSConnection(url.hostname, timeout=6, context=CA)
    try:
        path = url.path or "/"
        if url.query:
            path += "?" + url.query
        connection.request("GET", path, headers=headers)
        response = connection.getresponse()
        if response.status not in {200, 304, 429, 503}:
            raise ValueError(f"HTTP {response.status} (custom feeds require a direct URL)")
        body = response.read(LIMIT + 1) if response.status == 200 else b""
        if len(body) > LIMIT:
            raise ValueError("Feed exceeds size limit")
        return response.status, response.headers, body
    finally:
        connection.close()


def parse_rss(content):
    parsed = feedparser.parse(content)
    if not parsed.version:
        raise ValueError("Source did not return RSS or Atom")
    items = []
    for entry in parsed.entries[:60]:
        link = cyberdash.safe_url(entry.get("link", ""))
        if not link or not entry.get("title"):
            continue
        published = entry.get("published_parsed")
        updated = entry.get("updated_parsed")
        items.append({
            "title": cyberdash.excerpt(entry.title), "url": link,
            "description": cyberdash.excerpt(entry.get("summary") or (entry.get("content") or [{}])[0].get("value")),
            "published_at": datetime.fromtimestamp(timegm(published), timezone.utc).isoformat() if published else None,
            "updated_at": datetime.fromtimestamp(timegm(updated), timezone.utc).isoformat() if updated else None,
        })
    return items


class Backoff(Exception):
    def __init__(self, retry):
        self.retry = retry


async def collect(http, source, previous):
    kind = source["adapter"]
    headers = {"User-Agent": "IntelFusion/1.0", "Accept-Encoding": "identity"}
    for key, header in (("etag", "If-None-Match"), ("last_modified", "If-Modified-Since")):
        if previous.get(key):
            headers[header] = previous[key]
    if kind == "wire" and source["id"] in {"hn", "ghsa"}:
        return await cyberdash.wire_headlines(http, CYBER[source["id"]]), {}
    if kind == "rpki":
        prefix = "132.147.146.0/24"
        payload = await cyberdash.read_json(http, RIPE + "/data/rpki-validation/data.json",
                                            params={"resource": "26077", "prefix": prefix})
        data = payload["data"]
        status = data["status"]
        if status not in {"valid", "invalid_asn", "invalid_length", "unknown"}:
            raise ValueError("Unexpected RPKI validation result")
        return [{
            "title": f"AS26077 RPKI validation for {prefix}: {status}", "url": source["url"],
            "identity": "rpki-26077-" + prefix, "asns": ["AS26077"], "description": f"RIPE NCC validation status: {status}.",
            "status": "routing observation",
        }], {}
    if kind == "routing":
        payload = await cyberdash.read_json(http, RIPE + "/data/routing-status/data.json", params={"resource": "AS26077"})
        data = payload["data"]
        observed = iso(data["query_time"])
        space = data["announced_space"]
        if not observed or any(not isinstance(space[key]["prefixes"], int) for key in ("v4", "v6")):
            raise ValueError("Invalid RIPE routing snapshot")
        return [{
            "title": "AS26077 routing snapshot", "url": source["url"],
            "identity": "ripe-ris-AS26077-" + observed, "asns": ["AS26077"],
            "description": f'RIS observed {space["v4"]["prefixes"]} IPv4 and {space["v6"]["prefixes"]} IPv6 prefixes.',
            "published_at": observed, "status": "routing observation",
        }], {}
    url = cyberdash.KEV_URL if kind == "kev" else source["feed"]
    if kind == "github":
        url = "https://api.github.com/advisories?type=reviewed&per_page=30&sort=updated&direction=desc"
    if kind == "custom":
        status, response_headers, data = await asyncio.to_thread(fetch_custom, url, headers)
    else:
        async with http.stream("GET", url, headers=headers) as response:
            status, response_headers = response.status_code, response.headers
            data = bytearray()
            if status == 200:
                async for chunk in response.aiter_bytes():
                    data.extend(chunk)
                    if len(data) > LIMIT:
                        raise ValueError("Feed exceeds size limit")
    if status in {429, 503}:
        raise Backoff(response_headers.get("Retry-After"))
    if status == 304:
        return [], previous
    if status != 200:
        raise ValueError(f"HTTP {status}")
    if kind == "github":
        items = [{
            "title": row["summary"], "url": row["html_url"], "identity": row["ghsa_id"],
            "description": row.get("description"), "published_at": row.get("published_at"),
            "updated_at": row.get("updated_at"), "severity": row.get("severity"),
            "cves": [row["cve_id"]] if row.get("cve_id") else [],
        } for row in json.loads(data) if row.get("summary") and cyberdash.safe_url(row.get("html_url", ""))]
    elif kind != "kev":
        items = await asyncio.to_thread(parse_rss, bytes(data))
    else:
        rows = json.loads(data)["vulnerabilities"]
        if not rows:
            raise ValueError("Empty KEV catalog")
        items = [{
            "title": item["vulnerabilityName"], "url": source["url"] + "?search=" + item["cveID"],
            "identity": item["cveID"], "cves": [item["cveID"]],
            "published_at": item["dateAdded"], "vendor": item["vendorProject"],
            "product": item["product"], "description": item["shortDescription"],
            "action": item["requiredAction"], "status": "confirmed exploitation",
            "impact": "ransomware" if item.get("knownRansomwareCampaignUse") == "Known" else None,
        } for item in rows if cyberdash.CVE_ID.fullmatch(item.get("cveID", ""))]
    return items, {"etag": response_headers.get("ETag"), "last_modified": response_headers.get("Last-Modified")}
