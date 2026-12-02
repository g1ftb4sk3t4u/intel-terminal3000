(() => {
    'use strict';

    const storageKey = 'intel3000.cyberdash.presets';
    const sectors = [
        ['isp', 'ISP, telecom & networking', /\b(cisco|juniper|mikrotik|ubiquiti|broadcom|f5|fortinet|palo alto networks|sonicwall|watchguard|ivanti|citrix|cambium|arista|huawei|zte|arris|netgear|d-link|zyxel|tp-link|router|switches?|bgp|firewall|vpn|sd-wan|gateway|load balanc)/i],
        ['cloud', 'Cloud & SaaS', /\b(kubernetes|docker|vmware|openstack|azure|aws|amazon web services|google cloud|atlassian|gitlab|jenkins|sharepoint|exchange server|kibana|elastic|grafana|container|oauth)\b/i],
        ['industrial', 'Industrial, energy & utilities', /\b(siemens|schneider|rockwell|aveva|abb|honeywell|mitsubishi|emerson|yokogawa|scada|industrial|plc|control system|modbus)\b/i],
        ['health', 'Healthcare', /\b(healthcare|medical|hospital|patient|fresenius|hillrom|bd alaris|philips|dicom|pacs|ehr|electronic health)\b/i],
        ['finance', 'Finance & payments', /\b(banking|bank|payment|fintech|finastra|point.of.sale|financial|merchant|progress moveit|moveit transfer|goanywhere|cleo harmony)\b/i],
        ['government', 'Government & public sector', /\b(government|public sector|identity|active directory|adfs|sharepoint|exchange server|windows server|remote desktop|vpn|firewall)\b/i],
        ['education', 'Education', /\b(education|school|university|student|moodle|blackboard|canvas lms|powerschool|zoom|google chrome|chromium)\b/i],
    ];
    const fields = ['query', 'sector', 'period', 'ransomware', 'group', 'publisher', 'headlineQuery'];
    const defaults = {query: '', sector: '', period: '0', ransomware: '', group: '', publisher: '', headlineQuery: '', selected: null};
    const pageSize = 15;
    const number = new Intl.NumberFormat();
    const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
    const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    const wireClock = new Intl.DateTimeFormat(undefined, {hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
    const wireDay = new Intl.DateTimeFormat(undefined, {month: 'short', day: 'numeric'});
    const refreshInterval = 10 * 60 * 1000;
    const month = new Intl.DateTimeFormat(undefined, { month: 'short', timeZone: 'UTC' });
    const $ = id => document.getElementById(id);
    const escape = value => String(value ?? '').replace(/[&<>"']/g, char =>
        ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[char]);
    const safe = value => {
        try {
            const parsed = new URL(value);
            return ['https:', 'http:'].includes(parsed.protocol) && !parsed.username ? parsed.href : '';
        } catch {
            return '';
        }
    };
    const stamp = (value, formatter) => value && Number.isFinite(Date.parse(value))
        ? formatter.format(new Date(value)) : 'Unavailable';
    const day = value => stamp(value, date);
    const link = (url, label) => {
        const href = safe(url);
        return href ? `<a href="${escape(href)}" target="_blank" rel="noopener noreferrer">${escape(label)}</a>` : escape(label);
    };

    let profiles = [];
    try {
        const saved = JSON.parse(localStorage.getItem(storageKey) || '[]');
        if (Array.isArray(saved)) profiles = saved.filter(item => typeof item?.id === 'string' && typeof item.name === 'string' && item.filters);
    } catch { /* Browser storage is optional for viewing. */ }
    let filters = {...defaults};
    let records;
    let sourceData;
    let refreshPending = false;
    let page = 0;
    let headlineLimit = 18;
    let map;
    let mapMarkers;
    let tickerItems = [];
    let tickerIndex = 0;
    let tickerPaused = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let centersRequest;
    let geoMatchers;
    let areaGeneration = 0;
    let areaGroups = [];
    let areaMap;
    let areaMarkers;
    let lastRefresh = 0;
    let lookupSequence = 0;
    const renderState = { kev: 'pending', wire: 'pending' };

    for (const [id, label] of sectors) $('sector').add(new Option(label, id));

    function utcDay(offset = 0) {
        const now = new Date();
        now.setUTCDate(now.getUTCDate() + offset);
        return now.toISOString().slice(0, 10);
    }

    function searchText(entry) {
        return [entry.cveID, entry.vendorProject, entry.product, entry.vulnerabilityName, ...(entry.cwes || [])].join(' ');
    }

    function sectorMatch(entry, sector) {
        const rule = sectors.find(([id]) => id === sector)?.[2];
        const product = [entry.vendorProject, entry.product, entry.vulnerabilityName].join(' ');
        return !rule || rule.test(product);
    }

    function filteredRows() {
        const terms = filters.query.toLowerCase().trim().split(/\s+/);
        const min = utcDay(-Math.max(0, Number(filters.period) - 1));
        return (records || []).filter(entry => {
            const text = searchText(entry).toLowerCase();
            return terms.every(term => text.includes(term))
                && sectorMatch(entry, filters.sector)
                && (filters.period === '0' || entry.dateAdded >= min)
                && (!filters.ransomware || (entry.knownRansomwareCampaignUse || 'Unknown') === filters.ransomware);
        });
    }

    function drawRows() {
        const matches = filteredRows();
        const start = page * pageSize;
        const pageRows = matches.slice(start, start + pageSize);
        $('cveRows').innerHTML = pageRows.length ? pageRows.map(entry => `
            <tr><td><details>
                <summary><strong>${escape(entry.cveID)}</strong></summary>
                <p>${escape(entry.vulnerabilityName)}</p>
                <p>${escape(entry.requiredAction || 'See the vendor advisory for remediation.')}</p>
                ${entry.cwes?.length ? `<p>Weaknesses · ${escape(entry.cwes.join(', '))}</p>` : ''}
                <div class="detail-actions"><button type="button" data-cve="${escape(entry.cveID)}">Get CVSS and EPSS</button>
                ${link('https://nvd.nist.gov/vuln/detail/' + entry.cveID, 'NVD record')}</div>
            </details></td>
            <td><strong>${escape(entry.vendorProject)}</strong><br><span>${escape(entry.product)}</span></td>
            <td>${day(entry.dateAdded)}</td><td>${day(entry.dueDate)}</td>
            <td>${entry.knownRansomwareCampaignUse === 'Known' ? '<span class="tag hot">Known use</span>' : '<span class="tag">Unknown</span>'}</td></tr>`).join('')
            : `<tr><td colspan="5">${records ? 'No CVEs match these filters.' : renderState.kev === 'pending' ? 'Loading CISA KEV…' : 'CISA KEV is unavailable. You can still look up an exact CVE below.'}</td></tr>`;
        $('results').textContent = matches.length
            ? `${number.format(start + 1)}–${number.format(start + pageRows.length)} of ${number.format(matches.length)}`
            : records ? '0 matches' : '';
        $('previous').disabled = page <= 0;
        $('next').disabled = start + pageSize >= matches.length;
    }

    function drawCharts() {
        if (!records) {
            $('trend').textContent = $('vendors').textContent = 'CISA catalog unavailable.';
            return;
        }
        $('total').textContent = number.format(records.length);
        $('recent').textContent = number.format(records.filter(row => row.dateAdded >= utcDay(-29)).length);
        const ransomware = records.filter(row => row.knownRansomwareCampaignUse === 'Known').length;
        $('ransom').textContent = number.format(ransomware);
        $('ransomwareChart').innerHTML = `
            <div><span>Known ransomware use</span><strong>${number.format(ransomware)} of ${number.format(records.length)}</strong></div>
            <meter aria-label="Share of KEV entries with confirmed ransomware use" value="${ransomware}" max="${records.length}"></meter>`;
        $('due').textContent = number.format(records.filter(row => row.dueDate >= utcDay() && row.dueDate <= utcDay(14)).length);

        const now = new Date();
        const months = Array.from({length: 12}, (_, index) => {
            const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11 + index, 1));
            const prefix = start.toISOString().slice(0, 7);
            return {start, count: records.filter(row => row.dateAdded?.startsWith(prefix)).length};
        });
        const max = Math.max(1, ...months.map(({count}) => count));
        $('trend').innerHTML = months.map(({start, count}) =>
            `<div class="month" title="${month.format(start)} ${start.getUTCFullYear()} · ${count} additions">
                <strong>${count}</strong><div class="track"><div style="height:${count/max*100}%"></div></div><span>${month.format(start)}</span>
            </div>`).join('');

        const counts = new Map();
        for (const {vendorProject: vendor} of records) if (vendor) counts.set(vendor, (counts.get(vendor) || 0) + 1);
        const leading = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5);
        $('vendors').innerHTML = leading.map(([vendor, count]) =>
            `<div class="vendor"><span>${escape(vendor)}</span><meter value="${count}" max="${leading[0][1]}">${count}</meter><strong>${count}</strong></div>`).join('');
    }

    async function request(path) {
        const response = await fetch(new URL('api/cyberdash/' + path, window.location.href), {cache: 'no-cache', signal: AbortSignal.timeout(25000)});
        if (!response.ok) throw new Error('Data source returned HTTP ' + response.status);
        return response.json();
    }

    async function lookupCve(value) {
        const id = value.trim().toUpperCase();
        const sequence = ++lookupSequence;
        if (!/^CVE-\d{4}-\d{4,19}$/.test(id)) {
            $('lookupResult').textContent = 'Enter a full CVE ID, such as CVE-2021-44228.';
            return;
        }
        $('lookupId').value = id;
        $('lookupResult').textContent = 'Checking NIST NVD and FIRST EPSS…';
        try {
            const result = await request('lookup?' + new URLSearchParams({cve: id}));
            if (sequence !== lookupSequence) return;
            const cvss = result.cvss ? `CVSS ${escape(result.cvss.version)} · ${escape(result.cvss.score)} ${escape(result.cvss.severity || '')}`
                : result.nvd_found ? 'CVSS score unavailable' : result.nvd_available ? 'CVE not listed in NVD' : 'NVD unavailable';
            const epss = result.epss ? `EPSS · ${(Number(result.epss.score) * 100).toFixed(2)}% · ${day(result.epss.date)}`
                : result.epss_available ? 'No EPSS score returned' : 'FIRST EPSS unavailable';
            const kev = records?.some(item => item.cveID === id);
            $('lookupResult').innerHTML = `<div class="scorecard">${link('https://nvd.nist.gov/vuln/detail/' + id, id)}
              <span>${cvss}</span><span>${epss}</span><span>${kev ? 'Listed in CISA KEV' : records ? 'No entry in the loaded KEV catalog' : 'KEV status unavailable'}</span></div>
              <p class="muted">CVSS rates severity${result.cvss?.source ? ' · scorer ' + escape(result.cvss.source) : ''}. FIRST EPSS estimates exploitation probability over 30 days.${result.stale ? ' Showing cached scores.' : ''}</p>`;
        } catch {
            if (sequence === lookupSequence) $('lookupResult').innerHTML =
                `<p>Score lookup is unavailable. ${link('https://nvd.nist.gov/vuln/detail/' + id, 'Open NVD record')}${' · '}${link('https://www.first.org/epss/', 'FIRST EPSS')}</p>`;
        }
    }

    function enabled(source) {
        return filters.selected === null || filters.selected.includes(source.id);
    }

    function drawDirectory() {
        const sources = sourceData?.sources || [];
        const available = sources.filter(source => source.status === 'feed').length;
        $('sourceCounts').textContent = sources.length ? `${available} active feeds · ${sources.length} sources` : '';
        const status = {feed: 'Feed available', stale: 'Cached headlines', unavailable: 'Feed unreachable', link: 'Publisher link', catalog: 'CVE explorer'};
        $('sourceChecklist').innerHTML = sources.map(source => `
            <article><label><input type="checkbox" data-source="${escape(source.id)}" ${enabled(source) ? 'checked' : ''}> <span class="sr-only">Include ${escape(source.name)}</span></label>
              <div>${link(source.url, source.name)}<small>${escape(source.group)} · ${escape(source.coverage)}</small></div>
              <span class="tag">${escape(status[source.status])}</span></article>`).join('');
    }

    function publisherOptions() {
        const visible = (sourceData?.sources || []).filter(source => enabled(source)
            && (!filters.group || source.group === filters.group));
        $('publisher').replaceChildren(new Option('All publishers', ''), ...visible.map(source => new Option(source.name, source.id)));
        $('publisher').value = visible.some(source => source.id === filters.publisher) ? filters.publisher : '';
    }

    function wireItems(matchSource = () => true) {
        return (sourceData?.sources || []).filter(source => enabled(source) && matchSource(source))
            .flatMap(source => source.headlines.map(headline => ({...headline, source})))
            .sort((a, b) => (Date.parse(b.published_at) || 0) - (Date.parse(a.published_at) || 0));
    }

    function drawWire() {
        const source = (sourceData?.sources || []).find(item => item.id === $('publisher').value);
        const terms = filters.headlineQuery.trim().toLowerCase().split(/\s+/);
        const headlines = wireItems(publisher => (!filters.group || publisher.group === filters.group)
            && (!source || publisher.id === source.id)).filter(item => {
            const searchable = [item.title, item.description, item.source.name].join(' ').toLowerCase();
            return terms.every(term => searchable.includes(term));
        });
        const groups = CyberWatch.groupStories(headlines);
        $('headlines').innerHTML = groups.length ? groups.slice(0, headlineLimit).map(({primary: item, articles}) => `
            <article class="wire-row">
                <time class="wire-time" datetime="${escape(item.published_at)}">${item.published_at
                    ? `${stamp(item.published_at, wireClock)}<small>${stamp(item.published_at, wireDay)}</small>` : 'Undated'}</time>
                <span class="wire-source">${escape(item.source.name)}</span>
                <div class="wire-story">${link(item.url, item.title)}
                    <span class="tag ${item.source.group === 'Community' ? 'review' : ''}">${escape(CyberWatch.evidence(item.source))}</span>
                    ${item.source.status === 'stale' ? '<span class="tag">Cached</span>' : ''}
                    ${item.description ? `<p>${escape(item.description)}</p>` : ''}
                    ${articles.length > 1 ? `<details class="story-sources"><summary>${articles.length} linked reports</summary><ul>
                    ${articles.slice(1).map(article => `<li>${link(article.url, article.source.name)} · ${escape(CyberWatch.evidence(article.source))}
                      · ${escape(CyberWatch.coverageNote(item, article))}</li>`).join('')}</ul></details>` : ''}</div>
            </article>`).join('')
            : source ? `<p>No matching headlines. ${link(source.url, 'Open ' + source.name)}</p>`
            : `<p>${!sourceData ? renderState.wire === 'pending' ? 'Checking publishers…' : 'Cyber wire is unavailable.' : 'No headlines match these filters.'}</p>`;
        $('moreHeadlines').hidden = groups.length <= headlineLimit;
    }

    function showTicker() {
        const story = tickerItems[tickerIndex];
        $('tickerStory').innerHTML = story
            ? `<span class="ticker-source">${escape(story.source.name)}</span>${link(story.url, story.title)}`
            : (sourceData ? 'No dated headlines from selected publishers.' : renderState.wire === 'failed' ? 'Cyber wire is unavailable.' : 'Checking publishers…');
        $('tickerNext').hidden = $('tickerToggle').hidden = tickerItems.length < 2;
        $('tickerToggle').textContent = tickerPaused ? 'Resume' : 'Pause';
    }

    function nextTicker() {
        if (tickerItems.length < 2) return;
        tickerIndex = (tickerIndex + 1) % tickerItems.length;
        showTicker();
    }

    function countryMatchers(centers) {
        const names = new Intl.DisplayNames(['en'], {type: 'region', fallback: 'none'});
        const aliases = {
            US: ['United States', 'US', 'U.S.', 'U.S.A.', 'USA'],
            GB: ['United Kingdom', 'U.K.', 'UK', 'Britain', 'British'],
            CN: ['China', 'Chinese'], RU: ['Russia', 'Russian'], IR: ['Iran', 'Iranian'],
            UA: ['Ukraine', 'Ukrainian'], IL: ['Israel', 'Israeli'], KP: ['North Korea', 'North Korean'],
            KR: ['South Korea', 'South Korean'], TW: ['Taiwan', 'Taiwanese'], TR: ['Türkiye', 'Turkey', 'Turkish'],
            CZ: ['Czechia', 'Czech Republic'], AE: ['United Arab Emirates', 'UAE'],
            PS: ['Palestine', 'Palestinian', 'Gaza', 'West Bank'],
        };
        const ambiguous = new Set(['GE', 'JE', 'TD', 'JO', 'VG', 'VI']);
        return Object.keys(centers).filter(code => !ambiguous.has(code)).flatMap(code => {
            const label = names.of(code);
            if (!label) return [];
            const patterns = (aliases[code] || [label]).map(name => new RegExp(
                '(^|[^\\p{L}\\p{N}])' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=$|[^\\p{L}\\p{N}])',
                /^[A-Z.]{2,}$/.test(name) ? 'u' : 'iu',
            ));
            return [{code, label, patterns}];
        });
    }

    function countryCenters() {
        centersRequest ||= fetch('cyberdash-country-centers.json').then(response => {
            if (!response.ok) throw new Error('Country coordinates unavailable');
            return response.json();
        }).catch(error => { centersRequest = undefined; throw error; });
        return centersRequest;
    }

    function drawAreaStories() {
        const match = areaGroups.find(group => group.code === $('areaCountry').value);
        $('areaStories').innerHTML = match ? match.items.slice(0, 6).map(item => `
            <article>${link(item.url, item.title)}<small>${escape(item.source.name)} · ${day(item.published_at)}</small>
            <small>${escape(CyberWatch.labels[item.areaRole])} · ${escape(item.areaExcerpt)}</small></article>`).join('') : '';
    }

    async function drawOverview() {
        const items = wireItems();
        tickerItems = CyberWatch.groupStories(items.filter(item => Date.parse(item.published_at) <= Date.now() + 300_000))
            .slice(0, 10).map(group => group.primary);
        tickerIndex = 0;
        showTicker();
        if (!sourceData) return;
        const generation = ++areaGeneration;
        const cutoff = Date.now() - 7 * 86_400_000;
        const recent = items.filter(item => Date.parse(item.published_at) >= cutoff && Date.parse(item.published_at) <= Date.now() + 300_000);
        try {
            const centers = await countryCenters();
            if (generation !== areaGeneration) return;
            geoMatchers ||= countryMatchers(centers);
            const role = $('areaRole').value;
            areaGroups = geoMatchers.map(country => ({
                ...country,
                items: recent.flatMap(item => {
                    const evidence = CyberWatch.locationEvidence(item, country.patterns);
                    const matched = role || ['impact', 'actor', 'context'].find(value => evidence[value]);
                    return matched && evidence[matched] ? [{...item, areaRole:matched, areaExcerpt:evidence[matched]}] : [];
                }),
            })).filter(country => country.items.length).sort((a, b) => b.items.length - a.items.length || a.label.localeCompare(b.label));
            const previous = $('areaCountry').value;
            $('areaCountry').replaceChildren(...areaGroups.map(group => new Option(`${group.label} · ${group.items.length}`, group.code)));
            if (areaGroups.some(group => group.code === previous)) $('areaCountry').value = previous;
            if (!areaGroups.length) $('areaCountry').add(new Option('No country mentions found', ''));
            $('areaCountry').disabled = !areaGroups.length;
            $('areaStatus').textContent = `${areaGroups.length} countries · last 7 days`;
            drawAreaStories();
            if (!window.L || !areaGroups.length) {
                $('interestMap').hidden = true;
                return;
            }
            $('interestMap').hidden = false;
            if (!areaMap) {
                areaMap = createMap('interestMap');
                areaMarkers = L.layerGroup().addTo(areaMap);
            }
            areaMap.invalidateSize();
            areaMarkers.clearLayers();
            for (const group of areaGroups) {
                const caption = document.createElement('span');
                caption.textContent = `${group.label} · ${group.items.length} mentions`;
                L.circleMarker(centers[group.code], {
                    radius: Math.min(22, 5 + Math.sqrt(group.items.length) * 3), color: '#58e5cf', fillOpacity: .65,
                }).bindTooltip(caption).on('click', () => {
                    $('areaCountry').value = group.code;
                    drawAreaStories();
                }).addTo(areaMarkers);
            }
        } catch {
            if (generation === areaGeneration) $('areaStatus').textContent = 'Location data unavailable';
        }
    }

    function createMap(id) {
        const map = L.map(id, {scrollWheelZoom: false, worldCopyJump: true, zoomSnap: 0.5}).setView([22, 0], 1.5);
        L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
            minZoom: 1, maxZoom: 8,
        }).addTo(map);
        return map;
    }

    async function drawRadar(data) {
        $('radarData').hidden = !data.configured;
        if (!data.configured) {
            $('radarStatus').textContent = 'Provider maps available';
            $('radarNote').textContent = 'Open a live provider map below. The in-page Cloudflare map requires a Radar token on the Intel Terminal server.';
            return;
        }
        const targets = data.targets || [];
        const percent = data.meta?.normalization === 'PERCENTAGE';
        const formatValue = value => Number(value).toLocaleString(undefined, {maximumFractionDigits: 2}) + (percent ? '%' : '');
        $('radarStatus').textContent = data.stale ? 'Cached Radar data' : 'Cloudflare Radar · Last 7 days';
        $('radarNote').textContent = 'Country markers locate Cloudflare’s leading network-layer DDoS destinations. Values reflect its observation window. Updated ' + stamp(data.meta?.lastUpdated, time) + '.';
        $('radarTargets').innerHTML = targets.length ? (percent ? '<h3>Destination share</h3><ol>' : '<h3>Destination ranking</h3><ol>') + targets.map(target => `
            <li><span>${escape(target.targetCountryName || target.targetCountryAlpha2)}</span><strong>${formatValue(target.value)}</strong></li>`).join('') + '</ol>' : '<p>Radar reported no destination data.</p>';
        if (!window.L || !targets.length) {
            $('radarMap').hidden = true;
            return;
        }
        try {
            const centers = await countryCenters();
            $('radarMap').hidden = false;
            if (!map) {
                map = createMap('radarMap');
                mapMarkers = L.layerGroup().addTo(map);
            }
            map.invalidateSize();
            mapMarkers.clearLayers();
            for (const target of targets) {
                const center = centers[target.targetCountryAlpha2];
                const share = Number(target.value);
                if (!center || !Number.isFinite(share) || share < 0) continue;
                const caption = document.createElement('span');
                caption.textContent = (target.targetCountryName || target.targetCountryAlpha2) + ' · ' + formatValue(share);
                L.circleMarker(center, {
                    radius: Math.max(5, Math.min(25, 4 + Math.sqrt(share) * 3)), color: '#50e3cf', fillOpacity: 0.6,
                }).bindTooltip(caption).addTo(mapMarkers);
            }
        } catch {
            $('radarMap').hidden = true;
        }
    }

    async function refresh() {
        if (refreshPending) return;
        refreshPending = true;
        lastRefresh = Date.now();
        $('refresh').disabled = true;
        $('refreshStatus').textContent = 'Checking sources…';
        const results = await Promise.allSettled([
            request('kev').then(data => {
                records = data.records.sort((a, b) => b.dateAdded.localeCompare(a.dateAdded) || b.cveID.localeCompare(a.cveID));
                renderState.kev = 'ok';
                page = Math.min(page, Math.max(0, Math.ceil(filteredRows().length / pageSize) - 1));
                $('kevStatus').textContent = (data.stale ? 'Cached catalog · ' : 'CISA release · ') + day(data.published_at);
                drawCharts();
                drawRows();
            }).catch(() => {
                renderState.kev = 'failed';
                $('kevStatus').textContent = records ? 'Refresh failed · showing prior catalog' : 'CISA feed unavailable';
                drawCharts();
                drawRows();
                throw new Error('KEV');
            }),
            request('wire').then(data => {
                sourceData = data;
                document.querySelectorAll('#sourceOptions button').forEach(button => { button.disabled = false; });
                renderState.wire = 'ok';
                $('wireStatus').textContent = (data.stale ? 'Cached feeds' : 'Feeds checked') + ' · ' + stamp(data.fetched_at, time) + ' · Refreshes every 10 min';
                publisherOptions();
                drawDirectory();
                drawWire();
                drawOverview();
            }).catch(() => {
                renderState.wire = 'failed';
                $('wireStatus').textContent = sourceData ? 'Refresh failed · prior headlines' : 'Wire unavailable';
                drawWire();
                drawOverview();
                throw new Error('wire');
            }),
            request('radar').then(drawRadar).catch(() => {
                $('radarStatus').textContent = 'Radar API unavailable';
                $('radarNote').textContent = 'Use the provider maps for current telemetry.';
                $('radarData').hidden = true;
                throw new Error('radar');
            }),
        ]);
        drawWatch();
        refreshPending = false;
        $('refresh').disabled = false;
        $('refreshStatus').textContent = (results.some(result => result.status === 'rejected') ? 'Some sources unavailable · ' : 'Checked · ')
            + new Date().toLocaleTimeString(undefined, {hour: 'numeric', minute: '2-digit'});
    }

    function setProfile(id) {
        const profile = profiles.find(item => item.id === id);
        filters = {...defaults, ...profile?.filters};
        if (!Array.isArray(filters.selected)) filters.selected = null;
        for (const field of fields) {
            if (field === 'publisher') continue;
            $(field).value = filters[field];
            filters[field] = $(field).value || defaults[field];
        }
        $('presets').replaceChildren(new Option('CYBERDASH', ''), ...profiles.map(item => new Option(item.name, item.id)));
        $('presets').value = profile?.id || '';
        $('removePreset').hidden = !profile;
        page = 0;
        headlineLimit = 18;
        publisherOptions();
        drawRows();
        drawWire();
        drawOverview();
        drawDirectory();
        drawWatch();
    }

    function storeProfiles(next) {
        localStorage.setItem(storageKey, JSON.stringify(next));
        profiles = next;
    }

    $('cveFilters').addEventListener('submit', event => event.preventDefault());
    for (const field of fields) {
        $(field).addEventListener('input', () => {
            filters[field] = $(field).value;
            if (field === 'group') {
                filters.publisher = '';
                publisherOptions();
            }
            page = 0;
            headlineLimit = 18;
            drawRows();
            drawWire();
        });
    }
    $('previous').addEventListener('click', () => { page--; drawRows(); });
    $('next').addEventListener('click', () => { page++; drawRows(); });
    $('moreHeadlines').addEventListener('click', () => { headlineLimit += 18; drawWire(); });
    $('refresh').addEventListener('click', refresh);
    $('areaCountry').addEventListener('change', drawAreaStories);
    $('areaRole').addEventListener('change', drawOverview);
    $('tickerNext').addEventListener('click', nextTicker);
    $('tickerToggle').addEventListener('click', () => {
        tickerPaused = !tickerPaused;
        $('tickerToggle').textContent = tickerPaused ? 'Resume' : 'Pause';
    });
    setInterval(() => {
        if (!tickerPaused && !document.hidden && !$('ticker').matches(':hover, :focus-within')) nextTicker();
    }, 8_000);
    $('lookup').addEventListener('submit', event => {
        event.preventDefault();
        lookupCve($('lookupId').value);
    });
    $('cveRows').addEventListener('click', event => {
        const cve = event.target.closest('[data-cve]')?.dataset.cve;
        if (!cve) return;
        lookupCve(cve);
        $('lookupId').focus();
    });
    function setSources(ids) {
        filters.selected = ids;
        filters.publisher = '';
        headlineLimit = 18;
        publisherOptions();
        drawWire();
        drawOverview();
        drawWatch();
    }
    $('sourceChecklist').addEventListener('change', event => {
        if (!event.target.matches('[data-source]')) return;
        setSources([...$('sourceChecklist').querySelectorAll('input:checked')].map(input => input.dataset.source));
    });
    $('selectAllSources').addEventListener('click', () => { setSources(null); drawDirectory(); });
    $('clearSources').addEventListener('click', () => { setSources([]); drawDirectory(); });
    $('presets').addEventListener('change', () => setProfile($('presets').value));
    $('savePreset').addEventListener('click', () => {
        $('presetName').value = '';
        $('presetError').textContent = '';
        $('presetDialog').showModal();
    });
    $('cancelPreset').addEventListener('click', () => $('presetDialog').close());
    $('presetForm').addEventListener('submit', event => {
        event.preventDefault();
        const name = $('presetName').value.trim();
        if (!name || name.toLowerCase() === 'cyberdash') {
            $('presetError').textContent = 'Use a different name for your preset.';
            return;
        }
        if (profiles.some(item => item.name.toLowerCase() === name.toLowerCase())) {
            $('presetError').textContent = 'A preset already uses that name.';
            return;
        }
        try {
            const id = crypto.randomUUID();
            storeProfiles([...profiles, {id, name, filters: {...filters}}]);
            $('presetDialog').close();
            setProfile(id);
        } catch {
            $('presetError').textContent = 'This browser could not save the preset.';
        }
    });
    $('removePreset').addEventListener('click', () => {
        const id = $('presets').value;
        const profile = profiles.find(item => item.id === id);
        if (!profile || !confirm(`Remove the “${profile.name}” preset?`)) return;
        try {
            storeProfiles(profiles.filter(item => item.id !== id));
            setProfile('');
        } catch {
            $('refreshStatus').textContent = 'This browser could not remove the preset.';
        }
    });

    document.querySelectorAll('[data-command-center]').forEach(anchor => {
        anchor.addEventListener('click', () => {
            try {
                localStorage.setItem('currentPage', 'command-center');
            } catch { /* Navigation still works when browser storage is unavailable. */ }
        });
    });

    const drawWatch = CyberWatch.init({
        getItems: wireItems,
        getKev: () => records || [],
        getToken: () => sourceData?.fetched_at || (records ? 'catalog' : ''),
        request, escape, link, day,
        timestamp: value => stamp(value, time),
    });
    setProfile(new URLSearchParams(location.search).get('preset'));
    document.querySelectorAll('#sourceOptions button').forEach(button => { button.disabled = true; });
    refresh();
    function refreshIfDue() {
        if (!document.hidden && Date.now() - lastRefresh >= refreshInterval) refresh();
    }
    setInterval(refreshIfDue, 10_000);
    document.addEventListener('visibilitychange', refreshIfDue);
})();
