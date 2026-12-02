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

    function drawWire() {
        const all = sourceData?.sources || [];
        const source = all.find(item => item.id === $('publisher').value);
        const terms = filters.headlineQuery.trim().toLowerCase().split(/\s+/);
        const seen = new Set();
        const headlines = all.filter(item => enabled(item) && (!filters.group || item.group === filters.group) && (!source || item.id === source.id))
            .flatMap(item => item.headlines.map(headline => ({...headline, source: item})))
            .filter(item => terms.every(term => item.title.toLowerCase().includes(term)))
            .sort((a, b) => (Date.parse(b.published_at) || 0) - (Date.parse(a.published_at) || 0))
            .filter(item => {
                if (seen.has(item.url)) return false;
                seen.add(item.url);
                return true;
            });
        $('headlines').innerHTML = headlines.length ? headlines.slice(0, headlineLimit).map(item => `
            <article><div class="headline-meta"><span>${escape(item.source.name)} · ${day(item.published_at)}</span>
            ${item.source.group === 'Community' ? '<span class="tag review">Unverified lead</span>' : ''}
            ${item.source.status === 'stale' ? '<span class="tag">Cached</span>' : ''}</div>
            <strong>${link(item.url, item.title)}</strong></article>`).join('')
            : source ? `<p>No matching headlines. ${link(source.url, 'Open ' + source.name)}</p>`
            : `<p>${!sourceData ? renderState.wire === 'pending' ? 'Checking publishers…' : 'Cyber wire is unavailable.' : 'No headlines match these filters.'}</p>`;
        $('moreHeadlines').hidden = headlines.length <= headlineLimit;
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
            const response = await fetch('cyberdash-country-centers.json');
            if (!response.ok) throw new Error('Country coordinates unavailable');
            const centers = await response.json();
            $('radarMap').hidden = false;
            if (!map) {
                map = L.map('radarMap', {scrollWheelZoom: false, worldCopyJump: true, zoomSnap: 0.5}).setView([22, 0], 1.5);
                L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_nolabels/{z}/{x}/{y}{r}.png', {
                    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> © <a href="https://carto.com/attributions">CARTO</a>',
                    minZoom: 1, maxZoom: 8,
                }).addTo(map);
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
                $('wireStatus').textContent = 'Feed check · ' + stamp(data.fetched_at, time);
                publisherOptions();
                drawDirectory();
                drawWire();
            }).catch(() => {
                renderState.wire = 'failed';
                $('wireStatus').textContent = sourceData ? 'Refresh failed · prior headlines' : 'Wire unavailable';
                drawWire();
                throw new Error('wire');
            }),
            request('radar').then(drawRadar).catch(() => {
                $('radarStatus').textContent = 'Radar API unavailable';
                $('radarNote').textContent = 'Use the provider maps for current telemetry.';
                $('radarData').hidden = true;
                throw new Error('radar');
            }),
        ]);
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
        drawDirectory();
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

    setProfile(new URLSearchParams(location.search).get('preset'));
    document.querySelectorAll('#sourceOptions button').forEach(button => { button.disabled = true; });
    refresh();
    setInterval(() => {
        if (document.visibilityState === 'visible') refresh();
    }, 10 * 60 * 1000);
})();
