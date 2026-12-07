'use strict';
(() => {
    const byId = id => document.getElementById(id);
    const terms = ['keywords', 'exclusions', 'vendors', 'products', 'cves', 'asns', 'regions'];
    const state = { token: '', dashboards: [], sources: [], widgets: {}, data: null, editable: false, map: null,
        interval: null, request: 0, alerts: new Map(), selected: 'overview' };
    const active = () => state.dashboards.find(item => item.id === state.selected);
    const configForm = byId('configuration');
    const message = text => { byId('status').textContent = text || ''; };

    function element(tag, value, className) {
        const node = document.createElement(tag);
        if (value != null) node.textContent = value;
        if (className) node.className = className;
        return node;
    }

    function link(title, url) {
        const node = element('a', title);
        try {
            const parsed = new URL(url);
            if (['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password) {
                node.href = parsed.href;
                node.target = '_blank';
                node.rel = 'noopener noreferrer';
            }
        } catch { /* Non-link text remains visible. */ }
        return node;
    }

    function button(text, label, action) {
        const node = element('button', text);
        node.type = 'button';
        node.setAttribute('aria-label', label);
        node.title = label;
        node.addEventListener('click', () => safe(action));
        return node;
    }

    async function api(path, method = 'GET', body) {
        const response = await fetch(new URL('api/fusion/v1/' + path, location.href), {
            method, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(20000),
            headers: {
                ...(state.token ? {Authorization: 'Bearer ' + state.token} : {}),
                ...(path === 'session' ? {'X-Fusion-Session': '1'} : {}),
                ...(body ? {'Content-Type': 'application/json'} : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
        });
        if (!response.ok) {
            const payload = await response.json().catch(() => ({}));
            const detail = Array.isArray(payload.detail) ? payload.detail.map(item => item.msg).join(' · ') : payload.detail;
            throw Object.assign(Error(detail || 'Request failed (' + response.status + ')'), {status: response.status});
        }
        if (response.status === 204) return null;
        const type = response.headers.get('content-type') || '';
        if (type.startsWith('application/json')) return response.json();
        if (type.startsWith('application/pdf')) return response.blob();
        throw Error('Fusion API unavailable at this address');
    }

    async function safe(work, target = message) {
        try { await work(); } catch (error) { target(error.message); }
    }

    function query() {
        return new URLSearchParams({dashboard: state.selected, window: byId('window').value});
    }

    function date(value) {
        return value ? new Date(value).toLocaleString() : 'Unknown';
    }

    function reportRow(report) {
        const row = element('article', null, 'fusion-row');
        row.append(link(report.title, report.url),
            element('small', [report.publisher, report.status, report.confidence + ' confidence', report.severity + ' severity'].join(' · '), 'fusion-meta'),
            element('small', 'Published ' + date(report.published_at) + ' · collected ' + date(report.collected_at), 'fusion-meta'));
        if (report.description) row.append(element('p', report.description));
        if (report.action) row.append(element('p', report.action));
        if (report.reprints?.length) {
            const details = element('details');
            details.append(element('summary', report.reprints.length + ' duplicate links'));
            for (const duplicate of report.reprints) {
                const item = element('div');
                item.append(link(duplicate.publisher, duplicate.url));
                details.append(item);
            }
            row.append(details);
        }
        return row;
    }

    function empty(parent, text) {
        parent.append(element('p', text, 'fusion-meta'));
    }

    function renderList(parent, reports, noItems) {
        if (!reports.length) empty(parent, noItems);
        for (const report of reports) parent.append(reportRow(report));
    }

    async function showHistory(item) {
        byId('incident-title').textContent = item.id + ' incident history';
        const body = byId('incident-body');
        body.replaceChildren(element('p', 'Loading history…'));
        byId('incident').showModal();
        await safe(async () => {
            body.replaceChildren();
            async function load(before) {
                const params = new URLSearchParams({limit: '25'});
                if (before) params.set('before', before);
                const result = await api('incidents/' + encodeURIComponent(item.id) + '?' + params);
                for (const entry of result.history) {
                    body.append(element('small', entry.kind + ' · ' + date(entry.recorded), 'fusion-meta'),
                        reportRow(entry.data));
                }
                if (!result.history.length) empty(body, 'No incident history recorded.');
                if (result.next_before) {
                    const more = button('Load earlier evidence', 'Load earlier evidence', async () => {
                        await load(result.next_before);
                        more.remove();
                    });
                    body.append(more);
                }
            }
            await load();
        }, text => body.replaceChildren(element('p', text)));
    }

    function vulnerabilityTable(parent, rows) {
        if (!rows.length) return empty(parent, 'No matching vulnerabilities in this window.');
        const table = element('table', null, 'fusion-table');
        const header = table.createTHead().insertRow();
        for (const text of ['CVE', 'Assessment', 'Confidence']) header.append(element('th', text));
        const body = table.createTBody();
        for (const item of rows) {
            const row = body.insertRow();
            row.insertCell().append(button(item.id, 'History for ' + item.id, () => showHistory(item)));
            row.insertCell().textContent = item.statuses.join(' · ');
            row.insertCell().textContent = item.confidence;
        }
        parent.append(table);
    }

    async function renderMap(parent, regions) {
        if (!Object.keys(regions).length) return empty(parent, 'No country mentions in the selected window.');
        const display = new Intl.DisplayNames(['en'], {type: 'region'});
        const description = Object.entries(regions).map(([code, count]) => display.of(code) + ' ' + count).join(' · ');
        const target = element('div', null, 'fusion-map');
        parent.append(element('p', description, 'fusion-meta'), target);
        if (!window.L) {
            target.remove();
            return;
        }
        try {
            const centersResponse = await fetch('cyberdash-country-centers.json');
            if (!centersResponse.ok) throw Error();
            const centers = await centersResponse.json();
            if (!target.isConnected) return;
            const map = window.L.map(target, {scrollWheelZoom: false}).setView([20, 0], 2);
            state.map = map;
            window.L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
                maxZoom: 8, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
            }).addTo(map);
            for (const [code, count] of Object.entries(regions)) {
                if (!centers[code]) continue;
                window.L.circleMarker(centers[code], {color: '#58e5cf', radius: Math.min(18, 5 + Math.sqrt(count))})
                    .bindTooltip(display.of(code) + ' · ' + count + ' mentions').addTo(map);
            }
        } catch { target.remove(); }
    }

    const renders = {
        ticker(parent, data) {
            if (!data.items.length) return empty(parent, 'No recent reports match this dashboard.');
            let index = 0;
            const row = element('div');
            const advance = button('Next headline', 'Next headline', () => {
                index = (index + 1) % data.items.length;
                row.replaceChildren(reportRow(data.items[index]));
            });
            row.append(reportRow(data.items[index]));
            parent.append(row, advance);
            const details = element('details');
            details.append(element('summary', 'Browse recent headlines'));
            details.open = true;
            renderList(details, data.items.slice(1), 'No additional reports.');
            parent.append(details);
        },
        alerts(parent, data) {
            if (!data.emergencies.length) return empty(parent, 'No qualifying emergency evidence in this window. Check source health for collection gaps.');
            for (const row of data.emergencies) {
                parent.append(element('p', row.reason, 'fusion-urgent'), reportRow(row.reports[0]),
                    button(row.id + ' history', 'History for ' + row.id, () => showHistory(row)));
            }
        },
        delta(parent, data) {
            parent.append(element('strong', data.unique_reports + ' unique reports · ' + data.updates + ' updates'),
                element('p', data.unverified + ' unverified leads', 'fusion-meta'),
                element('p', (data.window === 'recent' ? 'Collected ' : 'Changes from ') + date(data.since) + ' to ' + date(data.through), 'fusion-meta'));
            if (!data.first_collection) empty(parent, 'Collection has yet to record reports.');
            else if (data.first_collection > data.since) empty(parent, 'Partial window. Collection history starts ' + date(data.first_collection) + '.');
        },
        vulnerabilities(parent, data) { vulnerabilityTable(parent, data.incidents); },
        advisories(parent, data) {
            renderList(parent, data.items.filter(item => ['Advisories', 'Government'].includes(item.group)),
                'No matching advisories in this window.');
        },
        trends(parent, data) {
            const entries = Object.entries(data.trend);
            if (!entries.length) return empty(parent, 'No observations in this window.');
            const max = Math.max(...entries.map(([, count]) => count));
            for (const [day, count] of entries) {
                const row = element('div', null, 'fusion-chart');
                const meter = element('meter');
                meter.max = max;
                meter.value = count;
                meter.setAttribute('aria-label', count + ' reports collected on ' + day + ' UTC');
                row.append(element('span', day), meter, element('strong', count));
                parent.append(row);
            }
        },
        map(parent, data) { void renderMap(parent, data.regions); },
        iocs(parent, data) {
            renderList(parent, data.items.filter(row => row.iocs.length)
                .map(row => ({...row, description: row.iocs.join(' · ')})), 'No explicitly labeled SHA-256 indicators collected in this window.');
        },
        health(parent) {
            const config = active();
            const customUrls = new Set(config.custom_feeds.map(feed => feed.url));
            const sources = state.sources.filter(source => source.group === 'Custom' ? config.id === 'overview' || customUrls.has(source.url)
                : !config.sources.length || config.sources.includes(source.id));
            for (const source of sources) {
                const row = element('div', null, 'fusion-row');
                row.append(link(source.name, source.url), element('small', source.status + ' · last success ' + date(source.last_success)
                    + (source.error ? ' · ' + source.error : ''), 'fusion-meta'));
                parent.append(row);
            }
        },
    };

    function withoutId(value) {
        const {id, preset, ...config} = value;
        return structuredClone(config);
    }

    async function update(config) {
        const item = await api('dashboards/' + state.selected, 'PUT', config);
        state.dashboards[state.dashboards.findIndex(candidate => candidate.id === item.id)] = item;
        controls();
        draw();
    }

    async function manipulate(index, change) {
        const configuration = withoutId(active());
        change(configuration.widgets, index);
        await update(configuration);
    }

    function draw() {
        if (state.map) state.map.remove();
        state.map = null;
        byId('widgets').replaceChildren();
        if (!active() || !state.data) return;
        active().widgets.forEach((widget, index) => {
            const article = element('section', null, 'fusion-widget');
            article.style.setProperty('--widget-width', widget.width);
            article.style.setProperty('--widget-height', widget.height + 'px');
            const header = element('header');
            header.append(element('h2', state.widgets[widget.kind]));
            if (state.editable && !active().preset) {
                const tools = element('div', null, 'widget-tools');
                tools.append(
                    button('↑', 'Move ' + state.widgets[widget.kind] + ' earlier', () => index > 0 && manipulate(index, items => {
                        items.splice(index - 1, 0, items.splice(index, 1)[0]);
                    })),
                    button('↓', 'Move ' + state.widgets[widget.kind] + ' later', () => index + 1 < active().widgets.length && manipulate(index, items => {
                        items.splice(index + 1, 0, items.splice(index, 1)[0]);
                    })),
                    button('↔', 'Cycle widget width', () => manipulate(index, items => { items[index].width = 1 + widget.width % 3; })),
                    button('↕', 'Cycle widget height', () => manipulate(index, items => { items[index].height = widget.height >= 600 ? 250 : widget.height + 75; })),
                );
                header.draggable = true;
                header.addEventListener('dragstart', event => event.dataTransfer.setData('application/x-fusion-widget', String(index)));
                article.addEventListener('dragover', event => {
                    if (event.dataTransfer.types.includes('application/x-fusion-widget')) event.preventDefault();
                });
                article.addEventListener('drop', event => {
                    event.preventDefault();
                    const value = event.dataTransfer.getData('application/x-fusion-widget');
                    const from = Number(value);
                    if (value && Number.isInteger(from) && from >= 0 && from < active().widgets.length && from !== index) {
                        void safe(() => manipulate(from, items => { items.splice(index, 0, items.splice(from, 1)[0]); }));
                    }
                });
                header.append(tools);
            }
            const body = element('div', null, 'fusion-body');
            article.append(header, body);
            byId('widgets').append(article);
            renders[widget.kind](body, state.data);
        });
    }

    function controls() {
        const selector = byId('dashboard');
        selector.replaceChildren(...state.dashboards.map(item => new Option(item.name, item.id)));
        selector.value = state.selected;
        for (const id of ['create', 'duplicate']) byId(id).disabled = !state.editable;
        const custom = state.dashboards.filter(item => !item.preset);
        const index = custom.findIndex(item => item.id === state.selected);
        for (const id of ['edit', 'rename', 'remove', 'earlier', 'later']) {
            byId(id).disabled = !state.editable || index < 0 ||
                (id === 'earlier' && index === 0) || (id === 'later' && index === custom.length - 1);
        }
        clearInterval(state.interval);
        if (active()) state.interval = setInterval(() => void safe(refresh), active().refresh_minutes * 60000);
    }

    async function refresh() {
        const request = ++state.request;
        const [data, health] = await Promise.all([api('intelligence?' + query()), api('source-health')]);
        if (request !== state.request) return;
        state.data = data;
        state.sources = health.sources;
        const notice = byId('notification');
        const mode = active().notifications;
        const events = mode === 'emergency' ? data.emergencies : mode === 'delta' ? data.items : [];
        const keys = new Set(events.map(event => event.id + '|' + (event.updated_at || event.collected_at)));
        const prior = state.alerts.get(state.selected);
        const count = prior ? [...keys].filter(key => !prior.has(key)).length : 0;
        state.alerts.set(state.selected, keys);
        notice.hidden = count === 0;
        notice.textContent = count ? count + (mode === 'emergency' ? ' new or updated emergency alerts' : ' new or updated reports') : '';
        message('Checked ' + date(data.through));
        draw();
    }

    let editing;
    function builder(config, id = null) {
        editing = id;
        byId('form-error').textContent = '';
        const fields = configForm.elements;
        for (const field of ['name', 'refresh_minutes', 'severity', 'notifications']) fields[field].value = config[field];
        for (const field of terms) fields[field].value = config[field].join(', ');
        fields.sources.replaceChildren(...state.sources.filter(source => source.group !== 'Custom').map(source =>
            new Option(source.name + ' · ' + source.status, source.id, false, config.sources.includes(source.id))));
        fields.custom_feeds.value = config.custom_feeds.map(feed => feed.name + ' | ' + feed.url).join('\n');
        const choices = byId('widget-choices');
        choices.querySelectorAll('label').forEach(label => label.remove());
        for (const [kind, label] of Object.entries(state.widgets)) {
            const wrapper = element('label', label);
            const input = element('input');
            input.type = 'checkbox';
            input.value = kind;
            input.name = 'widgets';
            input.checked = config.widgets.some(widget => widget.kind === kind);
            wrapper.prepend(input);
            choices.append(wrapper);
        }
        configForm.onsubmit = event => {
            event.preventDefault();
            void safe(async () => {
                const data = new FormData(configForm);
                const enabledWidgets = data.getAll('widgets');
                const draft = {
                    name: data.get('name'), refresh_minutes: Number(data.get('refresh_minutes')),
                    severity: data.get('severity'), notifications: data.get('notifications'),
                    sources: data.getAll('sources'), custom_feeds: data.get('custom_feeds').split('\n').filter(line => line.trim()).map(line => {
                        const [name, url, ...extra] = line.split('|');
                        if (!name.trim() || !url?.trim() || extra.length) throw Error('Enter each feed as name | HTTPS URL.');
                        return {name: name.trim(), url: url.trim()};
                    }),
                    widgets: [
                        ...config.widgets.filter(widget => enabledWidgets.includes(widget.kind)),
                        ...enabledWidgets.filter(kind => !config.widgets.some(widget => widget.kind === kind))
                            .map(kind => ({kind, width: 1, height: 300})),
                    ],
                };
                for (const field of terms) draft[field] = data.get(field).split(',').map(item => item.trim()).filter(Boolean);
                const item = editing ? await api('dashboards/' + editing, 'PUT', draft) : await api('dashboards', 'POST', draft);
                if (editing) state.dashboards[state.dashboards.findIndex(dashboard => dashboard.id === editing)] = item;
                else state.dashboards.push(item);
                byId('builder').close();
                state.selected = item.id;
                controls();
                await refresh();
            }, text => { byId('form-error').textContent = text; });
        };
        byId('builder').showModal();
    }

    async function reorder(delta) {
        const custom = state.dashboards.filter(item => !item.preset);
        const index = custom.findIndex(item => item.id === state.selected);
        if (index < 0 || index + delta < 0 || index + delta >= custom.length) return;
        custom.splice(index + delta, 0, custom.splice(index, 1)[0]);
        await api('dashboards/order', 'PUT', {ids: custom.map(item => item.id)});
        state.dashboards = [...state.dashboards.filter(item => item.preset), ...custom];
        controls();
    }

    async function openDashboard(result) {
        state.dashboards = result.dashboards;
        state.widgets = result.widgets;
        state.editable = result.can_edit;
        byId('unlock').hidden = true;
        byId('workspace').hidden = false;
        controls();
        await refresh();
    }

    byId('unlock').addEventListener('submit', event => {
        event.preventDefault();
        const remember = event.currentTarget.elements.remember.checked;
        const field = event.currentTarget.elements.token;
        state.token = field.value.trim();
        field.value = '';
        void safe(async () => {
            const result = await api('dashboards');
            if (remember) {
                await api('session', 'POST');
                state.token = '';
            }
            await openDashboard(result);
        });
    });
    byId('lock').onclick = () => void safe(async () => {
        if (location.pathname.startsWith('/intel3000/')) await api('session', 'DELETE');
        location.reload();
    });
    if (location.pathname.startsWith('/intel3000/')) {
        void safe(async () => {
            try {
                const result = await api('dashboards');
                if (!state.token) await openDashboard(result);
            } catch (error) {
                if (error.status !== 401) throw error;
            }
        });
    }
    byId('dashboard').onchange = event => {
        state.selected = event.target.value;
        state.data = null;
        draw();
        controls();
        void safe(refresh);
    };
    byId('window').onchange = () => void safe(refresh);
    byId('refresh').onclick = () => void safe(refresh);
    byId('pdf').onclick = () => void safe(async () => {
        const blob = await api('report.pdf?' + query());
        const url = URL.createObjectURL(blob);
        const download = element('a');
        download.href = url;
        download.download = 'intel-fusion.pdf';
        download.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    byId('create').onclick = () => builder({...withoutId(state.dashboards[0]), name: 'New dashboard'});
    byId('edit').onclick = () => builder(withoutId(active()), state.selected);
    byId('duplicate').onclick = () => builder({...withoutId(active()), name: (active().name + ' copy').slice(0, 90)});
    byId('rename').onclick = () => void safe(async () => {
        const name = window.prompt('Dashboard name', active().name)?.trim();
        if (name) await update({...withoutId(active()), name});
    });
    byId('earlier').onclick = () => void safe(() => reorder(-1));
    byId('later').onclick = () => void safe(() => reorder(1));
    byId('cancel').onclick = () => byId('builder').close();
    byId('remove').onclick = () => void safe(async () => {
        if (!window.confirm('Delete ' + active().name + '?')) return;
        await api('dashboards/' + state.selected, 'DELETE');
        state.dashboards = state.dashboards.filter(item => item.id !== state.selected);
        state.selected = 'overview';
        controls();
        await refresh();
    });
})();
