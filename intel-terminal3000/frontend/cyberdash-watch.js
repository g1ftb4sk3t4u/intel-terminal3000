/* Publisher evidence, story grouping and the browser-local ISP watchlist. */
const CyberWatch = (() => {
    const vendors = [
        ['Cisco', /\b(?:cisco|ios[ -]xe|ios[ -]xr|nx[ -]os|firepower)\b/i, 'https://sec.cloudapps.cisco.com/security/center/publicationListing.x', 'ciscopsirt'],
        ['Juniper', /\b(?:juniper|junos|mist ai)\b/i, 'https://supportportal.juniper.net/s/knowledge', 'juniperpsirt'],
        ['MikroTik', /\b(?:mikro[ -]?tik|routeros|routerboard|winbox)\b/i, 'https://mikrotik.com/supportsec', 'mikrotikpsirt'],
        ['Nokia', /\b(?:nokia|sros|sr os|sr linux|7750 sr|7250 ixr|7210 sas|altiplano)\b/i, 'https://www.nokia.com/we-are-nokia/security/product-security-advisory/', 'nokiapsirt'],
    ];
    const storage = 'intel3000.cyberdash.isp.';
    const operational = /\b(?:outage|degrad(?:ation|ed)|route leak|route hijack|routing incident|packet loss|service disruption|unreachable|withdrawals?|bgp leak|bgp hijack)\b/i;
    const vendorIds = new Set(vendors.map(vendor => vendor[3]));
    const labels = {impact: 'Reported impact', actor: 'Reported actor location', context: 'Background mention'};
    const stopWords = new Set(['the','from','with','have','after','that','this','through','about','into','using','against','their','been','security','vulnerability','attack','news','cyber']);
    const text = item => [item.title, item.description].filter(Boolean).join(' ');
    const formatIds = value => [...new Set(String(value ?? '').toUpperCase().match(/\bCVE-\d{4}-\d{4,19}\b/g) || [])];
    const newest = item => Math.max(Date.parse(item.published_at) || 0, Date.parse(item.updated_at) || 0);
    const normal = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const words = value => new Set(normal(value.replace(/\bCVE-\d{4}-\d+\b/ig, '')).split(' ').filter(word => word.length >= 4 && !stopWords.has(word)));

    function articleKey(value) {
        try {
            const url = new URL(value);
            for (const name of [...url.searchParams.keys()]) {
                if (/^(utm_|fbclid$|gclid$|mc_(?:cid|eid)$)/i.test(name)) url.searchParams.delete(name);
            }
            url.hash = '';
            url.searchParams.sort();
            return url.href;
        } catch { return String(value); }
    }

    function groupStories(items) {
        const groups = [];
        const signatures = new WeakMap();
        function signature(item) {
            if (!signatures.has(item)) signatures.set(item, {
                title: normal(item.title), terms: words(item.title), ids: formatIds(item.title), url: articleKey(item.url),
            });
            return signatures.get(item);
        }
        for (const item of items) {
            const candidate = signature(item);
            const group = groups.find(({primary}) => {
                const lead = signature(primary);
                if (lead.url === candidate.url) return true;
                if (Math.abs(newest(primary) - newest(item)) > 7 * 86_400_000) return false;
                if (lead.title === candidate.title && lead.title.split(' ').length >= 5) return true;
                if (lead.ids.length !== 1 || candidate.ids.length !== 1 || lead.ids[0] !== candidate.ids[0]) return false;
                const shared = [...lead.terms].filter(term => candidate.terms.has(term)).length;
                return shared >= 4 && shared / Math.max(lead.terms.size, candidate.terms.size) >= .65;
            });
            if (!group) groups.push({primary: item, articles: [item]});
            else if (!group.articles.some(existing => articleKey(existing.url) === candidate.url && existing.source.id === item.source.id)) {
                group.articles.push(item);
            }
        }
        return groups;
    }

    function evidence(source) {
        if (vendorIds.has(source.id)) return 'Vendor advisory';
        if (source.id === 'kev') return 'CISA KEV';
        if (source.group === 'Community') return 'Unverified community lead';
        if (source.group === 'Advisories') return 'Advisory or disclosure';
        if (source.group === 'Threat labs') return 'Threat research';
        return 'Publisher report';
    }

    function coverageNote(lead, item) {
        if (articleKey(lead.url) === articleKey(item.url)) return 'Same article link';
        if (normal(lead.title) === normal(item.title)) return 'Matching headline · possible syndication';
        return 'Related coverage';
    }

    function locationEvidence(item, patterns) {
        const roles = {};
        const sentences = [item.title, item.description].filter(Boolean).join('! ').split(/(?<=[!?])\s+|(?<=\.)\s+(?=[A-Z][a-z])/);
        for (const sentence of sentences) {
            for (const pattern of patterns) {
                const match = sentence.match(pattern);
                if (!match) continue;
                const before = sentence.slice(0, match.index).slice(-85);
                const after = sentence.slice(match.index + match[0].length, match.index + match[0].length + 90);
                const actor = /(?:hackers?|attackers?|threat (?:actors?|groups?)|operators?)\s+(?:based in|from|linked to)\s*$/i.test(before)
                    || /^(?:[-\s]+)(?:linked|based|backed|sponsored)\s+(?:hackers?|attackers?|threat (?:actors?|groups?)|operators?)\b/i.test(after)
                    || /^\s+(?:hackers?|threat actors?)\b/i.test(after);
                const impact = /(?:target(?:ed|ing|s)?|impact(?:ed|ing|s)?|affect(?:ed|ing|s)?|disrupt(?:ed|ing|s)?)\s+(?:(?:systems|networks|organizations|customers|users|services|agencies|companies)\s+in\s*)?$/i.test(before)
                    || /(?:outage|disruption|attack)\s+(?:in|across|against)\s*$/i.test(before)
                    || /^(?:['’]s)?\s+(?:networks?|systems?|customers?|organizations?|agencies|services)\s+(?:(?:were|was|are|have been)\s+)?(?:targeted|impacted|affected|disrupted)\b/i.test(after);
                if (actor) roles.actor ||= sentence.trim();
                if (impact) roles.impact ||= sentence.trim();
                if (!actor && !impact) roles.context ||= sentence.trim();
            }
        }
        return roles;
    }

    function read(key, fallback) {
        try { return JSON.parse(localStorage.getItem(storage + key)) ?? fallback; }
        catch { return fallback; }
    }

    function write(key, value) {
        try { localStorage.setItem(storage + key, JSON.stringify(value)); return true; }
        catch { return false; }
    }

    function matchingVendors(item, chosen) {
        return vendors.filter(([name, pattern, , id]) => chosen.includes(name)
            && (pattern.test(text(item)) || item.source?.id === id)).map(([name]) => name);
    }

    function statusSignal(value) {
        const signals = [
            [/\b(?:service (?:has been )?restored|outage (?:is )?resolved|incident (?:is )?resolved|service (?:is )?back online)\b/i, 'Service restored'],
            [/\b(?:service degradation|partially restored|intermittent disruption)\b/i, 'Degraded service'],
            [/\b(?:ongoing outage|currently down|ongoing disruption|service is unavailable)\b/i, 'Ongoing disruption'],
            [/\b(?:investigating (?:an? |the )?(?:outage|incident|disruption))\b/i, 'Investigation reported'],
        ];
        return signals.find(([pattern]) => pattern.test(value))?.[1] || '';
    }

    function versionSignal(value) {
        // Only treat explicit release language as version information.
        return [...new Set((value.match(/\b(?:affected versions?|versions? affected|fixed in|prior to|before version|through version|up to and including)\s*[: ]*[^.!?\n]*(?:\.(?=\d)\d+[^.!?\n]*)*/ig) || [])
            .map(part => normal(part)).filter(part => /\d/.test(part)))].sort().join(' | ').slice(0, 600);
    }

    function watchEntries(items, kevRecords, chosen, terms) {
        const productMatches = value => terms.some(term => normal(value).includes(normal(term)) && normal(term));
        const kev = new Map(kevRecords.map(row => [row.cveID, row]));
        const editorial = items.flatMap(item => {
            const selected = matchingVendors(item, chosen);
            const value = text(item);
            const route = operational.test(value);
            if (!route && !selected.length && !productMatches(value)) return [];
            const ids = formatIds(value);
            const known = ids.map(id => kev.get(id)).filter(Boolean);
            return [{...item, vendors: selected, ids, known, type: route ? 'Network operations' : evidence(item.source), status: route ? statusSignal(value) : ''}];
        });
        const catalog = kevRecords.filter(row => Date.parse(row.dateAdded) >= Date.now() - 90 * 86_400_000).flatMap(row => {
            const item = {
                title: [row.vendorProject, row.product, row.vulnerabilityName].filter(Boolean).join(' · '),
                description: row.requiredAction, published_at: row.dateAdded,
                url: 'https://nvd.nist.gov/vuln/detail/' + row.cveID,
                source: {id:'kev', name:'CISA KEV'},
            };
            const selected = matchingVendors(item, chosen);
            return selected.length || productMatches(text(item))
                ? [{...item, vendors: selected, ids:[row.cveID], known:[row], type:'CISA KEV'}] : [];
        });
        const current = new Set(editorial.flatMap(item => item.ids));
        return [...editorial, ...catalog.filter(item => !current.has(item.ids[0]))]
            .sort((a, b) => newest(b) - newest(a));
    }

    function init({getItems, getKev, getToken, request, escape, link, day, timestamp}) {
        const $ = id => document.getElementById(id);
        const chosenValue = read('vendors', vendors.map(([name]) => name));
        let chosen = Array.isArray(chosenValue) ? chosenValue : vendors.map(([name]) => name);
        let terms = String(read('terms', '')).slice(0,200);
        let baseline = read('reviewed', null);
        let current;
        let limit = 10;
        let items = [];
        let changes = [];
        let reviewedError = false;
        let tracked = read('tracked', []);
        tracked = Array.isArray(tracked) ? tracked.filter(id => /^CVE-\d{4}-\d{4,19}$/.test(id)).slice(0, 6) : [];
        let checkedAt = '';
        const detailCache = new Map();

        $('watchVendors').innerHTML = vendors.map(([name]) => `<label><input type="checkbox" value="${name}" ${chosen.includes(name) ? 'checked' : ''}> ${name}</label>`).join('');
        $('watchVendorLinks').innerHTML = vendors.map(([name, , url]) => link(url, name + ' advisories')).join('');
        $('watchTerms').value = terms;

        function snapshot(watch, wire) {
            const entries = new Map();
            const groups = groupStories([...watch, ...wire].sort((a, b) => newest(b) - newest(a)));
            const original = new Map(watch.map(item => [item.source.id + '|' + articleKey(item.url), item]));
            for (const group of groups.slice(0, 450)) {
                for (const article of group.articles) {
                    const key = article.source.id + '|' + articleKey(article.url);
                    const item = original.get(key) || article;
                    const value = text(item);
                    const recorded = { title:item.title, url:item.url, version:versionSignal(value),
                        status: item.status || statusSignal(value), updated: item.updated_at || '', known: Boolean(item.known?.length),
                        description: item.source.id === 'kev' ? (item.description || '').slice(0, 350) : '' };
                    entries.set(key, recorded);
                }
            }
            for (const id of tracked) {
                const advisory = detailCache.get(id)?.advisory;
                if (!advisory?.affected?.length) continue;
                entries.set('versions|' + id, {
                    title:id + ' published affected versions', url:advisory.url,
                    version:advisory.affected.map(item => item.product + ' · ' + item.range).sort().join(' | '),
                    status:'', updated:advisory.updated_at || '', known:false, description:'',
                });
            }
            return Object.fromEntries(entries);
        }

        function drawChanges() {
            $('markReviewed').disabled = !Object.keys(current || {}).length;
            const old = baseline?.entries;
            changes = [];
            const comparisonStart = Date.parse(baseline?.at);
            const sourceItems = new Map([...getItems(), ...items].map(item => [item.source.id + '|' + articleKey(item.url), item]));
            if (old && current) {
                changes = Object.entries(current).flatMap(([key, item]) => {
                    const previous = old[key];
                    const sourceItem = sourceItems.get(key);
                    let type;
                    if (!previous && newest(sourceItem || {}) > comparisonStart) type = 'New story or advisory';
                    else if (previous && item.status && item.status !== previous.status) type = item.status;
                    else if (previous && item.version && item.version !== previous.version) type = 'Version details changed';
                    else if (previous && item.known && !previous.known) type = 'Added to CISA KEV';
                    else if (previous && ((item.updated && item.updated !== previous.updated) || item.description !== previous.description)) type = 'Publisher update';
                    return type ? [{...item, type, source:sourceItem?.source.name || ''}] : [];
                });
            }
            $('handoffStatus').textContent = reviewedError ? 'This browser could not save your review.'
                : baseline?.at ? `${changes.length} updates since ${timestamp(baseline.at)}`
                : 'Mark the current feed reviewed to compare against it next time.';
            $('handoffItems').innerHTML = changes.slice(0, 12).map(item => `<article><span class="tag">${escape(item.type)}</span>
                ${link(item.url, item.title)}${item.source ? ` <small>${escape(item.source)}</small>` : ''}</article>`).join('');
        }

        function detailsHtml(result) {
            const advisory = result.advisory;
            if (!advisory) return '<p>Version details are unavailable from the published CVE record. Open the advisory to verify applicability.</p>';
            return `<p>Published by ${escape(advisory.authority || 'CVE Program')}${advisory.updated_at ? ' · updated ' + day(advisory.updated_at) : ''}</p>
                ${advisory.affected?.length ? '<ul>' + advisory.affected.map(item => `<li><strong>${escape(item.product)}</strong> · ${escape(item.range)}</li>`).join('') + '</ul>' : '<p>The CVE record does not list affected version ranges.</p>'}
                ${advisory.actions?.map(action => `<p>${escape(action)}</p>`).join('') || ''}
                ${advisory.url ? link(advisory.url, 'Published advisory') : ''}`;
        }

        function render() {
            const wire = getItems();
            items = watchEntries(wire, getKev(), chosen, terms.split(',').map(part => part.trim()).filter(Boolean));
            $('watchCount').textContent = wire.length || items.length ? `${items.length} matching items` : '';
            const rows = groupStories(items).slice(0, limit);
            $('watchItems').innerHTML = rows.length ? rows.map(({primary:item, articles}) => {
                const known = [...new Map(articles.flatMap(story => story.known).map(row => [row.cveID, row])).values()];
                const ids = [...new Set(articles.flatMap(story => story.ids))].slice(0, 5);
                return `<article class="watch-item">
                    <div class="watch-meta"><span class="tag">${escape(item.type)}</span><span>${escape(item.source.name)} · ${day(item.published_at)}</span>
                    ${item.vendors.length ? `<span>${escape(item.vendors.join(', '))}</span>` : ''}
                    ${known.length ? '<span class="tag hot">Confirmed exploitation · CISA KEV</span>' : ''}
                    ${item.status ? `<span class="tag">${escape(item.status)}</span>` : ''}</div>
                    ${link(item.url, item.title)}
                    ${item.description ? `<p>${escape(item.description)}</p>` : ''}
                    ${known.filter(row => row.requiredAction !== item.description).map(row => `<p><strong>CISA action · ${escape(row.cveID)}</strong> ${escape(row.requiredAction)}</p>`).join('')}
                    ${ids.map(id => `<details class="watch-details" data-versions="${escape(id)}"><summary>${escape(id)} · Versions and remediation</summary>
                    <div>${detailCache.has(id) ? detailsHtml(detailCache.get(id)) : ''}</div></details>`).join('')}
                </article>`;
            }).join('') : '<p>No matching items in the loaded feeds.</p>';
            $('watchMore').hidden = rows.length < limit || rows.reduce((sum, group) => sum + group.articles.length, 0) >= items.length;
            const token = getToken();
            if (token) current = snapshot(items, wire);
            drawChanges();
            if (token && token !== checkedAt) {
                checkedAt = token;
                Promise.all(tracked.map(async id => {
                    try {
                        const result = await request('lookup?' + new URLSearchParams({cve:id}));
                        if (checkedAt === token && result.advisory?.affected?.length) detailCache.set(id, result);
                    } catch { /* Retain the last published record when a lookup fails. */ }
                })).then(() => {
                    if (checkedAt !== token) return;
                    current = snapshot(items, getItems());
                    drawChanges();
                    document.querySelectorAll('[data-versions]').forEach(details => {
                        const result = detailCache.get(details.dataset.versions);
                        if (result && !details.dataset.loading) details.querySelector('div').innerHTML = detailsHtml(result);
                    });
                });
            }
        }

        $('watchVendors').addEventListener('change', () => {
            chosen = [...$('watchVendors').querySelectorAll('input:checked')].map(input => input.value);
            write('vendors', chosen);
            limit = 10;
            render();
        });
        $('watchTerms').addEventListener('input', event => {
            terms = event.target.value;
            write('terms', terms);
            limit = 10;
            render();
        });
        $('watchMore').addEventListener('click', () => { limit += 10; render(); });
        $('markReviewed').addEventListener('click', () => {
            const next = {at:new Date().toISOString(), entries:current};
            reviewedError = !write('reviewed', next);
            if (!reviewedError) baseline = next;
            drawChanges();
        });
        $('watchItems').addEventListener('toggle', async event => {
            const details = event.target;
            const id = details.dataset?.versions;
            if (!id || !details.open || details.dataset.loading === 'yes') return;
            const body = details.querySelector('div');
            if (detailCache.has(id)) return;
            details.dataset.loading = 'yes';
            body.textContent = 'Checking the published CVE record…';
            try {
                const result = await request('lookup?' + new URLSearchParams({cve:id}));
                detailCache.set(id, result);
                if (result.advisory?.affected?.length) {
                    tracked = [id, ...tracked.filter(value => value !== id)].slice(0, 6);
                    write('tracked', tracked);
                    current = snapshot(items, getItems());
                    drawChanges();
                }
                body.innerHTML = detailsHtml(result);
            } catch {
                body.textContent = 'Version lookup unavailable. Reopen to retry.';
            } finally {
                delete details.dataset.loading;
            }
        }, true);
        return render;
    }

    return {groupStories, evidence, coverageNote, locationEvidence, labels, init};
})();
