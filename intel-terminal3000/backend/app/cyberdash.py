"""Read-only public intelligence for the CYBERDASH workspace."""

import asyncio
from collections import OrderedDict
from datetime import datetime, timezone
from html import unescape
import logging
import os
import re
import time
from urllib.parse import urlsplit

import feedparser
import httpx
from fastapi import APIRouter, HTTPException, Query, Response

router = APIRouter(prefix="/api/cyberdash", tags=["cyberdash"])
logger = logging.getLogger(__name__)
CVE_ID = re.compile(r"CVE-\d{4}-\d{4,19}", re.ASCII)
KEV_URL = "https://raw.githubusercontent.com/cisagov/kev-data/develop/known_exploited_vulnerabilities.json"

# ID, group, publisher, coverage, public landing page, optional machine-readable feed.
SOURCES = [
    ("ciscopsirt", "Advisories", "Cisco PSIRT", "Cisco product security advisories", "https://sec.cloudapps.cisco.com/security/center/publicationListing.x", "https://sec.cloudapps.cisco.com/security/center/psirtrss20/CiscoSecurityAdvisory.xml"),
    ("juniperpsirt", "Advisories", "Juniper Security Advisories", "Junos and Juniper product advisories", "https://supportportal.juniper.net/s/knowledge", "https://supportportal.juniper.net/knowledgerss?type=Security"),
    ("mikrotikpsirt", "Advisories", "MikroTik Security", "RouterOS and MikroTik product advisories", "https://mikrotik.com/supportsec", None),
    ("nokiapsirt", "Advisories", "Nokia PSIRT", "Nokia product security advisories", "https://www.nokia.com/we-are-nokia/security/product-security-advisory/", None),
    ("ciscocve", "Advisories", "Cisco IOS XE · NVD", "Public IOS XE records indexed by CIRCL", "https://vulnerability.circl.lu/search?vendor=Cisco&product=IOS%20XE", None),
    ("nokiacve", "Advisories", "Nokia SR Linux · NVD", "Public SR Linux records indexed by CIRCL", "https://vulnerability.circl.lu/search?vendor=Nokia&product=SR%20Linux", None),
    ("thn", "News", "The Hacker News", "Vulnerabilities and security news", "https://thehackernews.com/", "https://feeds.feedburner.com/TheHackersNews"),
    ("bleep", "News", "BleepingComputer", "Ransomware and patch alerts", "https://www.bleepingcomputer.com/", "https://www.bleepingcomputer.com/feed/"),
    ("securityweek", "News", "SecurityWeek", "Enterprise and infrastructure", "https://www.securityweek.com/", "https://www.securityweek.com/feed/"),
    ("record", "News", "The Record", "Nation-state activity and incidents", "https://therecord.media/", "https://therecord.media/feed"),
    ("darkreading", "News", "Dark Reading", "Enterprise security", "https://www.darkreading.com/", "https://www.darkreading.com/rss.xml"),
    ("krebs", "News", "KrebsOnSecurity", "Cybercrime investigations", "https://krebsonsecurity.com/", "https://krebsonsecurity.com/feed/"),
    ("cyberscoop", "News", "CyberScoop", "Government and national security", "https://cyberscoop.com/", "https://cyberscoop.com/feed/"),
    ("register", "News", "The Register", "Technology infrastructure", "https://www.theregister.com/security/", "https://www.theregister.com/security/headlines.atom"),
    ("sans", "News", "SANS Internet Storm Center", "Handler diaries and traffic observations", "https://isc.sans.edu/", "https://isc.sans.edu/rssfeed.xml"),
    ("kev", "Advisories", "CISA KEV", "Known exploited vulnerabilities", "https://www.cisa.gov/known-exploited-vulnerabilities-catalog", None),
    ("ghsa", "Advisories", "GitHub Advisory Database", "Reviewed dependency advisories", "https://github.com/advisories", None),
    ("ghlab", "Advisories", "GitHub Security Lab", "Original security research", "https://securitylab.github.com/", "https://securitylab.github.com/feed.xml"),
    ("ghrepo", "Advisories", "GitHub repository advisories", "Project-specific public disclosures", "https://docs.github.com/en/code-security/security-advisories/working-with-repository-security-advisories", None),
    ("osv", "Advisories", "OSV", "Open-source vulnerability database", "https://osv.dev/list", None),
    ("oss", "Advisories", "oss-security", "Open-source disclosures", "https://www.openwall.com/lists/oss-security/", "https://seclists.org/rss/oss-sec.rss"),
    ("fulldisclosure", "Advisories", "Full Disclosure", "Public disclosure archive", "https://seclists.org/fulldisclosure/", "https://seclists.org/rss/fulldisclosure.rss"),
    ("projectzero", "Advisories", "Google Project Zero", "Vulnerability research", "https://projectzero.google/", "https://projectzero.google/feed.xml"),
    ("zdi", "Advisories", "Zero Day Initiative", "Vendor disclosures", "https://www.zerodayinitiative.com/advisories/published/", "https://www.zerodayinitiative.com/rss/published/"),
    ("portswigger", "Advisories", "PortSwigger Research", "Web security research", "https://portswigger.net/research", "https://portswigger.net/research/rss"),
    ("trailofbits", "Advisories", "Trail of Bits", "Security engineering research", "https://blog.trailofbits.com/", "https://blog.trailofbits.com/feed/"),
    ("google", "Threat labs", "Google Threat Intelligence", "APTs and espionage", "https://cloud.google.com/blog/topics/threat-intelligence", "https://cloudblog.withgoogle.com/topics/threat-intelligence/rss/"),
    ("microsoft", "Threat labs", "Microsoft Security", "Nation-state and enterprise threats", "https://www.microsoft.com/en-us/security/blog/", "https://www.microsoft.com/en-us/security/blog/feed/"),
    ("unit42", "Threat labs", "Unit 42", "Malware, APTs and industrial threats", "https://unit42.paloaltonetworks.com/", "https://unit42.paloaltonetworks.com/feed/"),
    ("talos", "Threat labs", "Cisco Talos", "Network threats and malware", "https://blog.talosintelligence.com/", "https://blog.talosintelligence.com/rss/"),
    ("greynoise", "Threat labs", "GreyNoise", "Internet scanning observations", "https://www.greynoise.io/blog", "https://www.greynoise.io/blog/rss.xml"),
    ("watchtowr", "Threat labs", "watchTowr Labs", "Emerging vulnerability research", "https://labs.watchtowr.com/", "https://labs.watchtowr.com/rss/"),
    ("wiz", "Threat labs", "Wiz Research", "Cloud and supply-chain security", "https://www.wiz.io/blog/tag/research", "https://www.wiz.io/feed/rss.xml"),
    ("hn", "Community", "Hacker News", "Developer discussions on cybersecurity", "https://news.ycombinator.com/", None),
    ("netsec", "Community", "Reddit r/netsec", "Technical security discussion", "https://www.reddit.com/r/netsec/", "https://www.reddit.com/r/netsec/new/.rss"),
    ("reddit", "Community", "Reddit r/cybersecurity", "Practitioner discussions", "https://www.reddit.com/r/cybersecurity/", "https://www.reddit.com/r/cybersecurity/new/.rss"),
    ("nanog", "Community", "NANOG", "ISP, routing and network operations", "https://mailman.nanog.org/pipermail/nanog/", "https://seclists.org/rss/nanog.rss"),
]

CACHE = OrderedDict()
LOCKS = {"kev": asyncio.Lock(), "wire": asyncio.Lock(), "lookup": asyncio.Lock(), "radar": asyncio.Lock()}


def timestamp():
    return datetime.now(timezone.utc).isoformat()


async def cached(key, family, ttl, load, *, stale_for=3600):
    """Coalesce refreshes and retain the last usable upstream response."""
    async with LOCKS[family]:
        now = time.monotonic()
        entry = CACHE.get(key)
        if entry and now - entry[0] < ttl:
            CACHE.move_to_end(key)
            return entry[1], False
        try:
            result = await load()
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as error:
            logger.info("CYBERDASH %s unavailable: %s", family, type(error).__name__)
            if entry and now - entry[0] < stale_for:
                return entry[1], True
            raise HTTPException(502, "Upstream data unavailable") from error
        CACHE[key] = time.monotonic(), result
        CACHE.move_to_end(key)
        while len(CACHE) > 300:
            CACHE.popitem(last=False)
        return result, False


def client():
    return httpx.AsyncClient(
        timeout=httpx.Timeout(8, connect=4), follow_redirects=True,
        headers={"User-Agent": "IntelTerminal3000/1.0 (public security headlines and advisories)"},
    )


async def read_json(http, url, **kwargs):
    response = await http.get(url, **kwargs)
    response.raise_for_status()
    return response.json()


def safe_url(value):
    try:
        url = urlsplit(value)
        return value if url.scheme in ("https", "http") and url.hostname and not url.username else None
    except ValueError:
        return None


@router.get("/kev")
async def kev(response: Response):
    async def load():
        async with client() as http:
            result = await read_json(http, KEV_URL)
        allowed = ("cveID", "vendorProject", "product", "vulnerabilityName", "dateAdded",
                   "dueDate", "requiredAction", "knownRansomwareCampaignUse", "cwes")
        records = [
            {key: item[key] for key in allowed if key in item}
            for item in result["vulnerabilities"]
            if CVE_ID.fullmatch(item.get("cveID", ""))
        ]
        if not records:
            raise ValueError("Empty CISA catalog")
        return {"records": records, "published_at": result["dateReleased"], "fetched_at": timestamp()}

    result, stale = await cached("kev", "kev", 900, load, stale_for=86400)
    response.headers["Cache-Control"] = "public, max-age=60"
    return {**result, "stale": stale}


def excerpt(value):
    value = re.sub(r"<(script|style)\b[^>]*>[\s\S]*?</\1\s*>", " ", value or "", flags=re.I)
    value = " ".join(unescape(re.sub(r"<[^>]+>", " ", value)).split())
    if len(value) <= 280:
        return value
    return value[:277].rsplit(" ", 1)[0] + "…"


async def wire_headlines(http, source):
    source_id, _, _, _, _, feed = source
    if source_id == "hn":
        data = await read_json(http, "https://hn.algolia.com/api/v1/search_by_date", params={
            "query": "cybersecurity", "tags": "story", "hitsPerPage": 8,
        })
        return [
            {"title": item["title"], "url": "https://news.ycombinator.com/item?id=" + item["objectID"],
             "published_at": item["created_at"], "description": excerpt(item.get("story_text"))}
            for item in data["hits"] if item.get("title") and item["objectID"].isdigit()
        ]
    if source_id == "ghsa":
        advisories = await read_json(http, "https://api.github.com/advisories", params={
            "type": "reviewed", "per_page": 8, "sort": "published", "direction": "desc",
        })
        return [
            {"title": item["summary"], "url": item["html_url"], "published_at": item["published_at"], "description": excerpt(item.get("description")), "updated_at": item.get("updated_at")}
            for item in advisories if item.get("summary") and safe_url(item.get("html_url", ""))
        ]

    async with http.stream("GET", feed) as response:
        response.raise_for_status()
        content = bytearray()
        async for chunk in response.aiter_bytes():
            content.extend(chunk)
            if len(content) > 2_000_000:
                raise ValueError("Feed exceeds size limit")
    parsed = await asyncio.to_thread(feedparser.parse, bytes(content))
    if not parsed.version:
        raise ValueError("Source did not return RSS or Atom")
    headlines = []
    for entry in parsed.entries:
        link = safe_url(entry.get("link", ""))
        title = entry.get("title")
        published = entry.get("published_parsed") or entry.get("updated_parsed")
        if title and link:
            headlines.append({
                "title": title[:350], "url": link,
                "updated_at": datetime(*entry.updated_parsed[:6], tzinfo=timezone.utc).isoformat() if entry.get("updated_parsed") else None,
                "description": excerpt(entry.get("summary") or (entry.get("content") or [{}])[0].get("value")),
                "published_at": datetime(*published[:6], tzinfo=timezone.utc).isoformat() if published else None,
            })
    return sorted(headlines, key=lambda item: item["published_at"] or "", reverse=True)[:8]


@router.get("/wire")
async def wire(response: Response):
    semaphore = asyncio.Semaphore(12)

    async def source_result(http, source):
        source_id, group, name, coverage, url, feed = source
        info = {"id": source_id, "group": group, "name": name, "coverage": coverage, "url": url}
        if not feed and source_id not in {"hn", "ghsa"}:
            return {**info, "status": "catalog" if source_id == "kev" else "link", "headlines": []}
        try:
            async with semaphore:
                # Lock already held by wire(). This cache is per publisher so a
                # temporary failure leaves other feeds available and fresh.
                key = "feed:" + source_id
                previous = CACHE.get(key)
                try:
                    headlines = await wire_headlines(http, source)
                except (httpx.HTTPError, ValueError, TypeError, KeyError):
                    if previous and time.monotonic() - previous[0] < 86400:
                        return {**info, "status": "stale", "headlines": previous[1]}
                    return {**info, "status": "unavailable", "headlines": []}
                CACHE[key] = time.monotonic(), headlines
                CACHE.move_to_end(key)
                return {**info, "status": "feed", "headlines": headlines}
        except Exception:
            logger.exception("Could not process CYBERDASH source %s", source_id)
            return {**info, "status": "unavailable", "headlines": []}

    async def load():
        async with client() as http:
            data = await asyncio.gather(*(source_result(http, source) for source in SOURCES))
        return {"sources": data, "fetched_at": timestamp()}

    result, _ = await cached("wire", "wire", 585, load)
    response.headers["Cache-Control"] = "public, max-age=60"
    return result


def published_advisory(record):
    authority = record.get("containers", {}).get("cna")
    if not authority:
        return None

    affected = []
    for product in authority.get("affected", []):
        name = " ".join(value for value in (product.get("vendor"), product.get("product"))
                        if value and value.lower() not in ("n/a", "unknown"))
        for version in product.get("versions", []):
            if not name or version.get("status") != "affected":
                continue
            start = version.get("version", "")
            end = ""
            if version.get("lessThan"):
                end = "before " + version["lessThan"]
            elif version.get("lessThanOrEqual"):
                end = "through " + version["lessThanOrEqual"]
            if start == "0":
                start = ""
            elif start and end:
                start = "from " + start
            changes = ", ".join(f'{step["atLeast"]}: {step["status"]}' for step in version.get("changes", []))
            range_text = " · ".join(part for part in (start, end, f"status changes: {changes}" if changes else "") if part)
            if range_text:
                affected.append({"product": name[:150], "range": range_text[:220]})

    url = next((ref["url"] for ref in authority.get("references", [])
                if set(ref.get("tags", [])) & {"vendor-advisory", "patch"} and safe_url(ref.get("url", ""))), None)
    metadata = record.get("cveMetadata", {})
    return {
        "authority": authority.get("providerMetadata", {}).get("shortName"),
        "updated_at": metadata.get("dateUpdated"),
        "affected": affected[:20],
        "actions": [excerpt(item["value"]) for item in authority.get("solutions", [])
                    if item.get("value") and item.get("lang", "en").lower().startswith("en")][:3],
        "url": url or "https://www.cve.org/CVERecord?id=" + metadata.get("cveId", ""),
    }


@router.get("/lookup")
async def lookup(response: Response, cve: str = Query(..., min_length=13, max_length=28)):
    cve = cve.upper()
    if not CVE_ID.fullmatch(cve):
        raise HTTPException(422, "Enter a CVE ID such as CVE-2021-44228")

    async def load():
        _, year, sequence = cve.split("-")
        cve_list = f"https://raw.githubusercontent.com/CVEProject/cvelistV5/main/cves/{year}/{sequence[:-3]}xxx/{cve}.json"
        async with client() as http:
            nvd, epss, published = await asyncio.gather(
                read_json(http, "https://services.nvd.nist.gov/rest/json/cves/2.0", params={"cveId": cve}),
                read_json(http, "https://api.first.org/data/v1/epss", params={"cve": cve}),
                read_json(http, cve_list),
                return_exceptions=True,
            )
        if all(isinstance(result, Exception) for result in (nvd, epss, published)):
            raise ValueError("Both scoring sources unavailable")

        record = (nvd.get("vulnerabilities") or [{}])[0].get("cve", {}) if isinstance(nvd, dict) else {}
        score = (epss.get("data") or [{}])[0] if isinstance(epss, dict) else {}
        cvss = None
        for version in ("cvssMetricV40", "cvssMetricV31", "cvssMetricV30", "cvssMetricV2"):
            metrics = record.get("metrics", {}).get(version, [])
            if metrics:
                selected = next((item for item in metrics if item.get("source") == "nvd@nist.gov"), metrics[0])
                data = selected["cvssData"]
                cvss = {"version": data["version"], "score": data["baseScore"],
                        "severity": data.get("baseSeverity", selected.get("baseSeverity")),
                        "source": selected.get("source")}
                break
        return {
            "cve": cve, "cvss": cvss, "advisory": published_advisory(published) if isinstance(published, dict) else None,
            "nvd_available": isinstance(nvd, dict), "nvd_found": bool(record),
            "epss_available": isinstance(epss, dict),
            "epss": {"score": score["epss"], "date": score["date"]} if score else None,
        }

    result, stale = await cached("lookup:" + cve, "lookup", 900, load)
    response.headers["Cache-Control"] = "public, max-age=60"
    return {**result, "stale": stale}


@router.get("/radar")
async def radar(response: Response):
    token = os.environ.get("CLOUDFLARE_RADAR_TOKEN")
    if not token:
        return {"configured": False}

    async def load():
        async with client() as http:
            data = await read_json(
                http, "https://api.cloudflare.com/client/v4/radar/attacks/layer3/top/locations/target",
                params={"dateRange": "7d", "limit": 20},
                headers={"Authorization": f"Bearer {token}"},
            )
        result = data["result"]
        return {"configured": True, "targets": result["top_0"], "meta": result["meta"]}

    result, stale = await cached("radar", "radar", 900, load, stale_for=7200)
    response.headers["Cache-Control"] = "public, max-age=60"
    return {**result, "stale": stale}
