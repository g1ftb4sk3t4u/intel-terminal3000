# INTEL FUSION

Open **INTEL FUSION** from Intel Terminal 3000's Dashboard selector. The page uses the existing Cyberdash theme, country centers, Leaflet and OpenStreetMap. Markers show country mentions in collected reports. They do not represent attack coordinates.

## Server configuration

Set two distinct randomly generated secrets in the existing service's environment or secret store.

| Setting | Purpose |
| --- | --- |
| `FUSION_READ_TOKEN` | Read-only access for assistants such as Tessera |
| `FUSION_EDITOR_TOKEN` | Dashboard editor access, including reads |
| `FUSION_DB_PATH` | Optional SQLite path on the persistent data volume. Defaults to `intel-fusion.sqlite3` alongside the existing SQLite database. |

Each token must have at least 24 characters. The browser holds the supplied token in page memory until lock, refresh or navigation. Serve the page and API over HTTPS and disable edge caching for `/intel3000/api/fusion/*`. Use the read-only credential for assistant integrations. Keep the editor credential in the operator's secure store.

## Read-only API

Base path on the existing mount is `/intel3000/api/fusion/v1`. Send the header `Authorization: Bearer <read-token>` over TLS. The server returns 401 for an absent token and 403 for an invalid token or an editor-only action. API responses with intelligence or configuration data use `Cache-Control: private, no-store`.

| Method and route | Response |
| --- | --- |
| `GET /dashboards` | Presets, ordered custom dashboards, widget labels |
| `GET /intelligence?dashboard=overview&window=24h` | Reports, CVE correlations, alerts, trends and geographic mentions |
| `GET /deltas?dashboard=overview&window=10m` | New and changed evidence for the requested duration |
| `GET /source-health` | Source capabilities, state, last attempt, last successful check and next due time |
| `GET /incidents/{cve}?limit=75&before={cursor}` | Recorded evidence snapshots for a CVE. Omit `before` on the first request. Continue with `next_before`. |
| `GET /report.pdf?dashboard=overview&window=24h` | PDF of the selected time window |

Supported windows are `10m`, `1h`, `6h`, `24h` and `7d`. Use a dashboard ID from `GET /dashboards`. Times in responses are ISO 8601 UTC. The dashboard and delta responses are limited to 150 displayed reports, 100 CVE correlations and 30 emergency correlations. Report counts are calculated before those display limits. The PDF contains up to 50 recent reports plus selected alert evidence.

## Collection and evidence

- A background scheduler checks which sources are due. Typical feeds are due every 10 minutes. CISA KEV uses 15 minutes and RIPE endpoints use 30 minutes. Failures back off and HTTP Retry-After extends the delay where supplied. Foreground dashboard refresh intervals control only the display request.
- The catalog reuses Cyberdash's source definitions and consolidates public cybersecurity RSS feeds from G1ftCh4t. Duplicate feed aliases share publisher origins. Link-only sources show as references.
- Publication, collection and change timestamps are distinct. A first-time backfill of old dated reports does not count as a new delta. An item with an unknown publication date keeps that field blank. Collection history begins at activation.
- Reprints are grouped by canonical URL or matching title and excerpt. Different publisher names alone do not establish independent confirmation. CVE records can include several linked observations with different evidence states. Confirmed exploitation currently comes from CISA KEV. Text-based PoC and attempted-exploitation classifications remain reported states, and community claims stay unverified.
- The automatic emergency rule currently requires recent confirmed exploitation plus a known ransomware association or high/critical structured severity in the confirming record. KEV provides known ransomware associations but does not supply CVSS. The system does not assign emergency status to an ASN observation, a spike in report volume, or a public PoC. Delivery preferences currently apply in the open dashboard.
- RIPE records provide periodic AS26077 BGP visibility snapshots and RPKI status for the observed reference prefix `132.147.146.0/24`. These measurements describe collector visibility and a single origin validation. DNS coverage uses publisher feeds. Custom ASN filters match collected evidence and do not provision network probes.
- The IOC widget displays explicitly labeled SHA-256 indicators found in source excerpts. Geographic identification covers common named countries. Vendor and product filters use structured values when available and otherwise use source text.

## Deployment verification and rollback

1. Record the actual deployed Git revision, checkout path, service configuration and Cloudflare Worker/version and route mappings. Check the deployed app and G1ftCh4t before changing traffic.
2. Save a UTC-stamped copy of the actual Linode reverse proxy, Compose or systemd configuration and secret environment files in a restricted directory. Record the current images and verify the data volume is writable by the app. Take SQLite online backups using the database backup API or `sqlite3 .backup`. Export Cloudflare routing and cache rules and preserve the previous Worker version. Do not commit backups or secret files.
3. Deploy this branch to staging with its own database first. Verify the Dashboard selector, TLS, authenticated requests with both roles, denial without a token, the PDF and feed collection across more than one cycle. Check the configured Cloudflare route serves `intel-fusion.html`, its assets and the API under the existing mount with no cache on the private API.
4. Roll out using the existing Linode/Cloudflare deployment path once staging passes. Check Intel3000, Cyberdash, the existing navigation, G1ftCh4t and the enabled briefing automation again. If private data is cacheable at the edge or a regression appears, roll back the release before reverting any data.
5. Rollback redeploys the recorded previous Git revision/images and restores the saved reverse proxy or Cloudflare version only if they changed. Keep the Fusion SQLite file for later recovery. Fusion uses a separate database and requires no rollback migration for existing Intel Terminal tables.

Local Python contract checks run with `cd backend && python -m unittest discover -s tests -v`.
