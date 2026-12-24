/* Fitmon single-page UI. Vanilla JS, no build step. Every action is a JSON call to /api/... */
(() => {
'use strict';
const $ = (id) => document.getElementById(id);
const state = {csrf: window.FITMON.csrf, user: window.FITMON.user, settings: null, view: null,
               session: null, charts: {}, map: null, act: {offset: 0, sort: 'start_time', dir: 'desc'},
               exp: {file: null, message: null, page: 1}, poll: null};
// Strength is pink, not purple: purple is the app's theme colour (matches --strength in style.css).
const SPORT_COLORS = {running: '#e4572e', cycling: '#0b6bcb', swimming: '#17a2b8', training: '#d6409f',
                      walking: '#d98e04', hiking: '#6a994e', fitness_equipment: '#d6409f', transition: '#8a93a6'};
const color = (sport, i = 0) => SPORT_COLORS[sport] || ['#8a93a6', '#c05299', '#2a9d8f', '#e9c46a'][i % 4];

// ---------------------------------------------------------------- plumbing
async function api(url, opts = {}) {
    const init = {method: opts.method || 'GET', headers: {}};
    if (init.method !== 'GET') init.headers['X-CSRF-Token'] = state.csrf;
    if (opts.form) init.body = opts.form;
    else if (init.method !== 'GET') { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(opts.json || {}); }
    const resp = await fetch(url, init);
    if (resp.status === 401) { location.href = '/login'; throw new Error('login required'); }
    const body = await resp.json().catch(() => ({}));
    // A tab open across a session change (another sign-in, a server restart, a cookie lost)
    // holds a dead token. Fetch the current one and try once more rather than failing.
    if (resp.status === 403 && body.error === 'csrf_failed' && !opts.csrfRetried) {
        const me = await fetch('/api/auth/me').then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (me && me.csrf) { state.csrf = me.csrf; return api(url, Object.assign({}, opts, {csrfRetried: true})); }
    }
    if (!resp.ok && !opts.quiet) { toast(body.message || body.error || `Request failed (${resp.status})`); }
    body._ok = resp.ok; body._status = resp.status;
    return body;
}
function toast(text) { const t = $('toast'); t.textContent = text; t.classList.add('show'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 4000); }
function esc(v) { return String(v ?? '').replace(/[&<>"']/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c])); }
// Whose data this is, written small in the top-right corner of every chart, so a screenshot of
// any chart still says who it belongs to. The top padding keeps it clear of the legend.
const ownerName = () => (state.user && (state.user.display_name || state.user.username)) || '';
Chart.defaults.layout.padding = {top: 16};
Chart.register({id: 'owner', afterDraw(c) {
    const name = ownerName(); if (!name) return;
    const ctx = c.ctx; ctx.save();
    ctx.font = '11px system-ui, sans-serif'; ctx.textAlign = 'right'; ctx.textBaseline = 'top';
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--muted').trim() || '#6b7385';
    ctx.fillText(name, c.width - 4, 2); ctx.restore();
}});
function chart(id, config) {
    if (state.charts[id]) state.charts[id].destroy();
    const el = $(id); if (!el) return null;
    const activityAt = config.activityAt; delete config.activityAt;
    config.options = Object.assign({responsive: true, maintainAspectRatio: false, animation: false,
        interaction: {mode: 'index', intersect: false}}, config.options || {});
    // Zoom and pan along x, switched on only in full screen: on the page the wheel scrolls the page.
    const full = !!el.closest('.panel.full'), plugins = config.options.plugins = config.options.plugins || {};
    plugins.zoom = {zoom: {wheel: {enabled: full}, pinch: {enabled: full}, mode: 'x'}, pan: {enabled: full, mode: 'x'},
                    limits: {x: {minRange: 2}}};
    if (activityAt) linkActivities(config.options, activityAt);
    state.charts[id] = new Chart(el, config);
    if (activityAt) linkMiddleClick(state.charts[id], activityAt); else el.activityAt = null;
    addFullScreen(el);
    if (!el.dataset.dblReset) { el.dataset.dblReset = '1'; el.addEventListener('dblclick', () => state.charts[id] && state.charts[id].resetZoom()); }
    return state.charts[id];
}
// Every chart's panel gets a full-screen button. In full screen the charts fill the window and
// zoom (wheel, pinch) and pan (drag) along the time axis; a double click resets; Esc closes.
function addFullScreen(el) {
    const panel = el.closest('.panel'); if (!panel || panel.querySelector('.fs-btn')) return;
    const b = document.createElement('button'); b.type = 'button'; b.className = 'fs-btn';
    b.title = 'Full screen (Esc closes). There: scroll to zoom, drag to pan, double-click to reset'; b.textContent = '⛶';
    b.addEventListener('click', (ev) => { ev.stopPropagation(); fullScreen(panel, !panel.classList.contains('full')); });
    (panel.querySelector('h2') || panel).appendChild(b);
}
function fullScreen(panel, on) {
    document.querySelectorAll('.panel.full').forEach((p) => { if (p !== panel) p.classList.remove('full'); });
    panel.classList.toggle('full', on); document.body.classList.toggle('has-full', on);
    Object.values(state.charts).filter((c) => c && c.canvas && panel.contains(c.canvas)).forEach((c) => {
        const z = c.options.plugins.zoom; z.zoom.wheel.enabled = z.zoom.pinch.enabled = z.pan.enabled = on;
        if (!on) c.resetZoom('none');
        c.update('none'); c.resize();
    });
}
// Charts whose points are activities pass `activityAt(datasetIndex, index) -> session id or null`.
// A click opens the activity; Ctrl/Cmd/Shift-click or a middle click opens it in a new tab.
function openActivity(id, e) {
    if (e && (e.ctrlKey || e.metaKey || e.shiftKey || e.button === 1)) window.open(`${location.pathname}#detail/${id}`, '_blank');
    else go('detail', id);
}
const activityIdOf = (els, at) => { for (const el of els) { const id = at(el.datasetIndex, el.index); if (id != null) return id; } return null; };
function linkActivities(options, at) {
    options.onClick = (ev, els) => { const id = activityIdOf(els, at); if (id != null) openActivity(id, ev.native); };
    options.onHover = (ev, els) => { ev.native.target.style.cursor = activityIdOf(els, at) != null ? 'pointer' : ''; };
    const plugins = options.plugins = options.plugins || {}, tooltip = plugins.tooltip = plugins.tooltip || {};
    const callbacks = tooltip.callbacks = tooltip.callbacks || {}, footer = callbacks.footer;
    callbacks.footer = (items) => [].concat(footer ? footer(items) : [],
        activityIdOf(items.map((t) => ({datasetIndex: t.datasetIndex, index: t.dataIndex})), at) != null
            ? ['click to open · Ctrl+click for a new tab'] : []);
}
function linkMiddleClick(c, at) {
    // Chart.js only reports left clicks; a middle click (open in a new tab) is caught here. Charts
    // are rebuilt on the same canvas, so listen once per canvas and ask for whichever chart is
    // on it now - a listener holding the old chart would call into a destroyed one.
    const canvas = c.canvas; canvas.activityAt = at;
    if (canvas.dataset.middleClick) return;
    canvas.dataset.middleClick = '1';
    canvas.addEventListener('mousedown', (e) => { if (e.button === 1 && canvas.activityAt) e.preventDefault(); });   // no auto-scroll
    canvas.addEventListener('auxclick', (e) => {
        const now = Chart.getChart(canvas);
        if (e.button !== 1 || !now || !canvas.activityAt) return;
        const els = now.getElementsAtEventForMode(e, now.options.interaction.mode, {intersect: now.options.interaction.intersect}, true);
        const id = activityIdOf(els, canvas.activityAt); if (id != null) openActivity(id, e);
    });
}
function table(id, columns, rows, onClick) {
    const el = $(id);
    const head = '<thead><tr>' + columns.map((c) => `<th class="${c.num ? 'num ' : ''}${c.sort ? 'sortable' : ''}" data-sort="${c.sort || ''}">${esc(c.label)}</th>`).join('') + '</tr></thead>';
    const body = rows.length ? rows.map((r, i) => `<tr class="${onClick ? 'click' : ''}" data-i="${i}">` +
        columns.map((c) => `<td class="${c.num ? 'num' : ''}">${c.html ? c.html(r) : esc(c.get(r) ?? '')}</td>`).join('') + '</tr>').join('')
        : `<tr><td colspan="${columns.length}" class="muted">Nothing here yet.</td></tr>`;
    el.innerHTML = head + '<tbody>' + body + '</tbody>';
    if (onClick) el.querySelectorAll('tbody tr.click').forEach((tr) => tr.addEventListener('click', (ev) => {
        if (ev.target.closest('button, a, input')) return; onClick(rows[+tr.dataset.i]); }));
    return el;
}

// ---------------------------------------------------------------- formatting
const statute = () => state.settings && state.settings.units === 'statute';
const fmt = {
    dur(s) { if (s == null) return ''; s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
             return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`; },
    dist(m, sport) { if (m == null || !m) return ''; if (sport === 'swimming') return statute() ? `${Math.round(m * 1.09361)} yd` : `${Math.round(m)} m`;
             return statute() ? `${(m / 1609.344).toFixed(2)} mi` : `${(m / 1000).toFixed(2)} km`; },
    speed(ms, sport) { if (!ms) return '';
             if (sport === 'swimming') return `${fmt.dur(100 / ms)} /100m`;
             if (['running', 'walking', 'hiking'].includes(sport)) return `${fmt.dur((statute() ? 1609.344 : 1000) / ms)} /${statute() ? 'mi' : 'km'}`;
             return statute() ? `${(ms * 2.23694).toFixed(1)} mph` : `${(ms * 3.6).toFixed(1)} km/h`; },
    elev(m) { return m == null ? '' : statute() ? `${Math.round(m * 3.28084)} ft` : `${Math.round(m)} m`; },
    weight(kg) { return kg == null ? '' : statute() ? `${(kg * 2.20462).toFixed(1)} lb` : `${kg.toFixed(1)} kg`; },
    num(v, d = 0) { return v == null ? '' : Number(v).toFixed(d); },
    // Stored times are UTC; an activity is shown in the local time it was recorded in.
    when(iso, offsetS) { if (!iso) return ''; const d = new Date(iso);
             if (offsetS != null) { const l = new Date(d.getTime() + offsetS * 1000); return l.toISOString().slice(0, 16).replace('T', ' '); }
             return d.toLocaleString([], {dateStyle: 'medium', timeStyle: 'short'}); },
    day(iso) { return iso ? String(iso).slice(0, 10) : ''; },
    sport(s, sub) { const name = (sub && sub !== 'generic' ? sub : s || '').replace(/_/g, ' '); return name; },
    bytes(n) { return n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} kB`; },
    window(kind, w) { if (kind === 'power') return w < 60 ? `${w} s` : `${w / 60} min`;
             return {400: '400 m', 1000: '1 km', 1609: '1 mile', 5000: '5 km', 10000: '10 km', 21097: 'half marathon', 42195: 'marathon'}[w] || `${w} m`; },
};
// Product names as the FIT profile spells them, made readable. Files indexed before profile 21.218
// (2026-10-17) still hold the number, until they are re-indexed.
const PRODUCT_NAMES = {epix_gen2_pro_42: 'Epix Pro (Gen 2) 42 mm', epix_gen2_pro_47: 'Epix Pro (Gen 2) 47 mm', epix_gen2_pro_51: 'Epix Pro (Gen 2) 51 mm',
    epix_gen2: 'Epix (Gen 2)', hrm_pro_plus: 'HRM-Pro Plus', hrm_pro: 'HRM-Pro', gnss: 'GNSS receiver', swim2: 'Swim 2', connect: 'Garmin Connect'};
function productName(manufacturer, product) {
    const p = product == null ? '' : String(product);
    let name = PRODUCT_NAMES[p];
    if (!name && p && !/^\d+$/.test(p)) {
        name = p.replace(/^fr(\d)/, 'Forerunner $1').replace(/^hrm_/, 'HRM-').replace(/_/g, ' ')
            .replace(/\b([a-z])/g, (m) => m.toUpperCase()).replace(/(\d)(xt|lte)\b/gi, (m, d, x) => d + x.toUpperCase())
            .replace(/\b(Xt|Lte)\b/g, (m) => m.toUpperCase());
    }
    const mfr = manufacturer ? String(manufacturer).replace(/_/g, ' ').replace(/^\w/, (m) => m.toUpperCase()) : '';
    return [mfr, name || p].filter(Boolean).join(' ');
}
const tag = (s, sub) => `<span class="tag ${esc(s)}">${esc(fmt.sport(s, sub))}</span>`;
const tile = (label, value, sub = '', cls = '', help = '') => `<div class="tile"${help ? ` title="${esc(help)}"` : ''}><div class="label">${esc(label)}${help ? ' <span class="muted" style="cursor:help">ⓘ</span>' : ''}</div><div class="value ${cls}">${value || '–'}</div><div class="sub">${sub}</div></div>`;

function decouplingHelp(s) {
    // The textbook reading assumes HR drifts UP at a held pace. The opposite pattern - pace
    // collapsing while HR falls - degrades the same ratio for a different reason, so say which
    // one this activity actually was rather than quoting the threshold at every case.
    const lines = ['Aerobic decoupling: how well output per heartbeat held up.',
        'The activity is split in half; each half gets ' + (s.has_power ? 'power' : 'speed') + ' ÷ heart rate.',
        `Here that ratio ${s.decoupling >= 0 ? 'fell' : 'rose'} by ${Math.abs(s.decoupling).toFixed(1)} % from the first half to the second.`,
        'Under 5 % is the usual mark of an aerobically durable effort (Friel).'];
    if (s.decoupling > 5) lines.push('', 'Above that, something gave way - fuel, heat, or simply going beyond the duration your aerobic base supports.',
        'Which one shows in the shape: heart rate drifting UP at a held pace points to heat and dehydration, while pace collapsing as heart rate FALLS points to running out of fuel, because a depleted muscle cannot demand the output.');
    lines.push('', 'Caveat: a rule of thumb from steady training efforts. A triathlon run leg fades somewhat whatever you do, and any time left recording after you stopped is counted in.');
    return lines.join('\n');
}

// ---------------------------------------------------------------- filters and routing
function range() { const p = new URLSearchParams(); if ($('flt-from').value) p.set('from', $('flt-from').value);
    if ($('flt-to').value) p.set('to', $('flt-to').value); return p; }
function query(extra = {}) { const p = range(); if ($('flt-sport').value) p.set('sport', $('flt-sport').value);
    Object.entries(extra).forEach(([k, v]) => { if (v !== '' && v != null) p.set(k, v); }); return p.toString(); }
// The default window ends at the NEWEST ACTIVITY, not at today: an archive that stops two years
// ago must not open as an empty app. The note says so, and any manual change clears it.
async function initialRange() {
    const days = state.settings.default_range_days || 365;
    const d = await api('/api/dashboard', {quiet: true});
    const last = d.last_activity_at ? new Date(d.last_activity_at) : null;
    if (!last || (Date.now() - last) / 86400000 <= days) { setPreset(days); return; }
    $('flt-from').value = new Date(last.getTime() - days * 86400000).toISOString().slice(0, 10);
    $('flt-to').value = last.toISOString().slice(0, 10);
    state.rangeNote = `showing the ${days} days up to your newest activity (${$('flt-to').value})`;
}
function setPreset(days) { if (days === 'all') { $('flt-from').value = ''; $('flt-to').value = ''; return; }
    const d = new Date(Date.now() - days * 86400000); $('flt-from').value = d.toISOString().slice(0, 10); $('flt-to').value = ''; }
// ◀ ▶ move the range by its own length. An empty "to" means today, and stepping forward
// past today opens the end again. "All time" (no "from") has nowhere to move.
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);
function shiftRange(dir) {
    if (!$('flt-from').value) return;
    const today = Date.parse(isoDay(Date.now())), to = $('flt-to').value ? Date.parse($('flt-to').value) : today;
    const from = Date.parse($('flt-from').value), span = to - from;
    let nt = to + dir * span;
    if (nt >= today) { nt = today; $('flt-to').value = ''; } else $('flt-to').value = isoDay(nt);
    $('flt-from').value = isoDay(nt - span);
    state.rangeNote = ''; showNote(); reload();
}
function rangeButtons() {
    const from = $('flt-from').value, to = $('flt-to').value;
    $('flt-back').disabled = !from; $('flt-fwd').disabled = !from || !to;
    // Echo the preset the dates amount to: "the last N days up to today", or all time.
    const days = !to && from ? Math.round((Date.parse(isoDay(Date.now())) - Date.parse(from)) / 86400000) : null;
    $('flt-presets').querySelectorAll('button').forEach((b) => b.classList.toggle('on',
        b.dataset.days === 'all' ? !from && !to : days === +b.dataset.days));
}

function showNote() { $('flt-note').textContent = [state.rangeNote, state.staleNote].filter(Boolean).join(' · '); rangeButtons(); }
const VIEWS = {dashboard: loadDashboard, activities: () => loadActivities(true), detail: loadDetail, trends: loadTrends,
               body: loadBody, gear: loadGear, explorer: loadExplorer, import: loadImport, settings: loadSettings, admin: loadAdmin,
               about: loadAbout};
// The route library and planner live in routes.js; it borrows these helpers.
const routesUI = window.fitmonRoutes({api, $, esc, fmt, toast, go: (v, a) => go(v, a), state, chart, statute, table});
Object.assign(VIEWS, routesUI.views);
function go(view, arg) { location.hash = arg != null ? `#${view}/${arg}` : `#${view}`; }
function route() {
    const [view, arg] = (location.hash.slice(1) || 'dashboard').split('/');
    const name = VIEWS[view] ? view : 'dashboard';
    state.view = name; state.arg = arg;
    // A chart left in full screen on the page being left (a click on one of its points opens the
    // activity) would stay fixed over everything, hidden, with the page unable to scroll.
    document.querySelectorAll('.panel.full').forEach((p) => fullScreen(p, false));
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
    const tab = name === 'detail' ? 'activities' : routesUI.tabFor[name] || name;
    document.querySelectorAll('#tabs a').forEach((a) => a.classList.toggle('active', a.dataset.view === tab));
    $('filters').style.display = ['dashboard', 'activities', 'trends'].includes(name) ? '' : 'none';
    clearInterval(state.poll); state.poll = null;
    if (name !== 'detail') pbStop();
    try { localStorage.setItem('fitmon.view', name); } catch (e) { /* private mode */ }
    VIEWS[name](arg);
}
const reload = () => VIEWS[state.view](state.arg);

// ---------------------------------------------------------------- about
function loadAbout() {
    // Collapsed by default; whether it was last left open is a per-user setting, so it follows
    // the person to another browser.
    const box = $('about-shot'); box.open = !!(state.settings && state.settings.about_screenshot_open);
    if (!$('about-shots').children.length) api('/api/screenshots', {quiet: true}).then((d) => {
        $('about-shots').innerHTML = (d.screenshots || []).map((x) => `<figure><a href="${esc(x.url)}" target="_blank" rel="noopener" title="Open full size">
            <img src="${esc(x.url)}" alt="${esc(x.caption)}" loading="lazy"></a><figcaption class="muted">${esc(x.caption)}</figcaption></figure>`).join(''); });
    if (!box.dataset.wired) {
        box.dataset.wired = '1';
        box.addEventListener('toggle', () => { if (state.settings) state.settings.about_screenshot_open = box.open;
            api('/api/settings', {method: 'POST', json: {about_screenshot_open: box.open}, quiet: true}); });
    }
}

// ---------------------------------------------------------------- header sync button
// Its own timer, not state.poll: route() clears that on every tab change, and a sync should
// keep being watched while you move around.
async function initHeaderSync() {
    const btn = $('hdr-sync'); if (!btn) return;
    const s = await api('/api/sync/status', {quiet: true});
    if (!s._ok || s.auth !== 'ok') return;          // not connected: the Import tab explains why
    btn.hidden = false;
    const idle = () => { btn.disabled = false; btn.textContent = 'Sync'; };
    const watch = (id) => {
        btn.disabled = true; btn.textContent = 'Syncing…';
        const timer = setInterval(async () => {
            const d = await api(`/api/jobs/${id}`, {quiet: true});
            if (!d._ok) { clearInterval(timer); idle(); return; }
            const j = d.job;
            if (j.status === 'failed') { clearInterval(timer); idle(); toast(`Sync failed: ${j.message || 'see the Import tab'}`); return; }
            if (j.status !== 'done') return;
            clearInterval(timer); idle();
            const r = j.result || {}, n = (r.imported || 0) + (r.replaced || 0);
            if (r.stopped) toast(`Sync stopped early (${r.stopped}); the next one resumes.`);
            else toast(n ? `Sync done: ${n} new activit${n === 1 ? 'y' : 'ies'}.` : 'Sync done: nothing new on Garmin Connect.');
            if (n) { loadSports(); reload(); }
        }, 2000);
    };
    if (s.running) watch(s.running.id);
    btn.addEventListener('click', async () => {
        const d = await api('/api/sync/run', {method: 'POST', json: {health: true, quick: true}, quiet: true});
        if (d._ok || d.error === 'already_running') watch(d.job.id);
        else toast(d.error === 'login_required' ? 'Garmin needs you to sign in again (Import tab).' : `Sync failed to start (${d.error || d._status}).`);
    });
}

// ---------------------------------------------------------------- dashboard
const VOLUME_UNITS = {hours: '', km: 'km', load: '', calories: 'kcal'};
function volumeValue(v, metric) {
    if (metric === 'hours') { const m = Math.round(v * 60); return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')} h`; }
    if (metric === 'km') return statute() ? `${(v / 1.609344).toFixed(1)} mi` : `${v.toFixed(1)} km`;
    return `${Math.round(v)}${VOLUME_UNITS[metric] ? ' ' + VOLUME_UNITS[metric] : ''}`;
}
function volumeChart(id, data, metric) {
    // A gridline every hour, while that stays readable: the tallest stack is at most about a day.
    const tallest = Math.max(0, ...data.buckets.map((_, i) => data.sports.reduce((a, sp) => a + ((data.data[sp][i] || {})[metric] || 0), 0)));
    const hourly = metric === 'hours' && tallest <= 24;
    chart(id, {type: 'bar', data: {labels: data.buckets, datasets: data.sports.map((sp, i) => ({label: fmt.sport(sp), backgroundColor: color(sp, i),
        data: data.data[sp].map((c) => (c ? c[metric] : 0))}))},
        // Weekly buckets are dates and monthly ones yyyy-mm, so both get month marks; yearly ones are plain years.
        options: {scales: {x: String(data.buckets[0] || '').length > 4 ? timeAxis({stacked: true}, {bars: true}) : {stacked: true},
                           y: {stacked: true, title: {display: true, text: metric}, ticks: hourly ? {stepSize: 1} : {}}},
            // The tooltip lists only sports with something that week, and a total. A sport hidden by
            // clicking its legend entry is left out of both (Chart.js skips hidden datasets).
            plugins: {tooltip: {filter: (item) => item.parsed.y > 0,
                callbacks: {label: (item) => `${item.dataset.label}: ${volumeValue(item.parsed.y, metric)}`,
                    footer: (items) => (items.length > 1 ? `Total: ${volumeValue(items.reduce((a, t) => a + t.parsed.y, 0), metric)}` : '')}}}}});
}
async function loadDashboard() {
    const [d, fit, vol] = await Promise.all([api('/api/dashboard'), api('/api/fitness?' + range()),
        api('/api/trends/volume?bucket=week&' + query()), drawCalendar()]);
    $('dash-empty').style.display = d.total_sessions ? 'none' : '';
    const delta = (v) => v == null ? '' : `<span class="${v >= 0 ? 'up' : 'down'}">${v >= 0 ? '+' : ''}${v} in 90 d</span>`;
    const vs = (now, avg, unit) => avg ? `4-wk avg ${avg} ${unit}` : '';
    const form = d.form.tsb;
    const tiles = [
        tile('VO2 max · run', fmt.num(d.vo2max.run?.value, 1), delta(d.vo2max.run?.delta_90d)),
        tile('VO2 max · bike', fmt.num(d.vo2max.bike?.value, 1), delta(d.vo2max.bike?.delta_90d)),
        tile('Fitness (CTL)', fmt.num(d.form.ctl, 0), `fatigue ${fmt.num(d.form.atl, 0)}`),
        tile('Form (TSB)', fmt.num(form, 0), form == null ? '' : form < -30 ? 'very fatigued' : form < -10 ? 'building' : form < 5 ? 'neutral' : form < 25 ? 'fresh' : 'detraining',
             form < -30 ? 'down' : form > 5 && form < 25 ? 'up' : ''),
        tile('This week', `${d.this_week.hours} h`, vs(d.this_week.hours, d.avg_4_weeks.hours, 'h')),
        tile('Distance', fmt.dist(d.this_week.km * 1000), vs(1, fmt.num(d.avg_4_weeks.km, 0), statute() ? 'km eq.' : 'km')),
        tile('Load', fmt.num(d.this_week.load, 0), vs(1, fmt.num(d.avg_4_weeks.load, 0), '')),
        tile('FTP', d.body.ftp ? `${d.body.ftp} W` : '', d.body.ftp && d.body.weight_kg ? `${(d.body.ftp / d.body.weight_kg).toFixed(2)} W/kg` : ''),
        tile('Resting HR', d.health?.resting_hr || d.body.resting_hr || '', 'bpm'),
        tile('Weight', fmt.weight(d.body.weight_kg)),
    ];
    if (d.health) tiles.push(tile('HRV', fmt.num(d.health.hrv_avg, 0), 'ms last night'), tile('Sleep score', d.health.sleep_score || ''),
                             tile('Readiness', d.health.readiness || '', d.health.day));
    $('dash-tiles').innerHTML = tiles.join('');
    const stale = d.last_activity_at && (Date.now() - new Date(d.last_activity_at)) / 86400000;
    state.staleNote = stale > 30 ? `newest activity is ${Math.round(stale)} days old - sync Garmin or upload under Import` : '';
    showNote();

    // ONE axis: daily load, its 28-day average, CTL, ATL and TSB are all load per day. With the
    // bars on a second axis, lines of nearly the same number were drawn at different heights,
    // and the bars' scale did not match the lines.
    // The axis top is sized to ordinary days: one race (a 70.3 at load 374, against a usual
    // 30-100) stretched it to 400 and squashed every other bar. Taller days are cut at the top;
    // the tooltip still gives their real value.
    const dayLoads = fit.load.filter((v) => v > 0).sort((a, b) => a - b);
    const p95 = dayLoads[Math.floor(dayLoads.length * 0.95)] || 0, tallest = dayLoads[dayLoads.length - 1] || 0;
    const lineTop = Math.max(0, ...fit.ctl, ...fit.atl, ...fit.load_28d);
    const loadMax = tallest > p95 * 1.6 ? Math.ceil(Math.max(p95 * 1.4, lineTop * 1.1) / 50) * 50 : undefined;
    chart('dash-fitness-chart', {data: {labels: fit.days, datasets: [
        {type: 'bar', label: 'daily load', data: fit.load, backgroundColor: 'rgba(138,147,166,.35)', order: 2},
        // The bars smoothed: plain average of the last 28 days (between ATL, 7 d, and CTL, 42 d, both weighted).
        {type: 'line', label: 'load, 28-day average', data: fit.load_28d, borderColor: '#6b6f7d', borderWidth: 2, pointRadius: 0},
        {type: 'line', label: 'fitness (CTL)', data: fit.ctl, borderColor: '#0b6bcb', pointRadius: 0, borderWidth: 2},
        {type: 'line', label: 'fatigue (ATL)', data: fit.atl, borderColor: '#e4572e', pointRadius: 0, borderWidth: 1.5},
        {type: 'line', label: 'form (TSB)', data: fit.tsb, borderColor: '#1a8a4a', pointRadius: 0, borderWidth: 1.5, fill: {target: 'origin', above: 'rgba(26,138,74,.10)', below: 'rgba(192,57,43,.10)'}}]},
        options: {scales: {x: timeAxis(), y: {max: loadMax,
            title: {display: true, text: 'load per day' + (loadMax ? ` (days over ${loadMax} cut off)` : '')}}}}});
    state.dashVolume = vol; volumeChart('dash-volume-chart', vol, $('dash-volume-metric').value);
    const recent = await api('/api/activities?limit=8');
    table('dash-recent', [{label: 'When', get: (r) => fmt.when(r.start_time, r.utc_offset_s)}, {label: 'Sport', html: (r) => tag(r.sport, r.sub_sport)},
        {label: 'Dist', num: 1, get: (r) => fmt.dist(r.distance_m, r.sport)}, {label: 'Time', num: 1, get: (r) => fmt.dur(r.timer_s)},
        {label: 'Load', num: 1, get: (r) => fmt.num(r.load)}], recent.activities, (r) => go('detail', r.id));
}
// The training-days calendar shows one calendar year; its arrows step through the years.
async function drawCalendar(step = 0) {
    const now = new Date().getFullYear();
    state.calYear = Math.min(now, (state.calYear || now) + step);
    const year = state.calYear, cal = await api(`/api/trends/calendar?year=${year}`);
    const byDay = Object.fromEntries(cal.days.map((c) => [c.day, c]));
    const first = new Date(Date.UTC(year, 0, 1)); let cells = '';
    // Shaded by load (it used to be hours, so a short hard day came out paler than a long easy one),
    // relative to the year's 95th percentile so one huge day does not wash out the rest.
    const loads = cal.days.map((c) => c.load || 0).sort((x, y) => x - y), top = loads[Math.floor(loads.length * 0.95)] || 1;
    const pad = (first.getUTCDay() + 6) % 7; for (let i = 0; i < pad; i++) cells += '<i style="visibility:hidden"></i>';
    for (let t = first; t.getUTCFullYear() === year; t = new Date(t.getTime() + 86400000)) {
        const key = t.toISOString().slice(0, 10), c = byDay[key];
        const a = c ? 0.2 + 0.8 * Math.min(1, (c.load || 0) / top) : 0;
        cells += `<i title="${key}${c ? ` · ${c.hours} h · load ${c.load}` : ''}" style="${c ? `background:color-mix(in srgb, var(--accent) ${Math.round(a * 100)}%, transparent)` : ''}"></i>`;
    }
    $('dash-calendar').innerHTML = cells; $('dash-cal-year').textContent = `${year} · ${cal.days.length} days`;
    $('dash-cal-next').disabled = year >= now;
    return cal;
}

// ---------------------------------------------------------------- activities
const ACT_COLS = [
    {label: 'When', sort: 'start_time', get: (r) => fmt.when(r.start_time, r.utc_offset_s)},
    {label: 'Sport', sort: 'sport', html: (r) => tag(r.sport, r.sub_sport) + (r.legs > 1 ? ` <span class="muted">leg ${r.idx + 1}/${r.legs}</span>` : '') + (r.parse_status !== 'ok' ? ` <span class="tag ${esc(r.parse_status)}">${esc(r.parse_status)}</span>` : '') + (r.excluded ? ' <span class="tag" title="Not counted in any analysis">not training</span>' : '')},
    {label: 'Name', get: (r) => r.name || ''},
    {label: 'Distance', sort: 'distance_m', num: 1, get: (r) => fmt.dist(r.distance_m, r.sport)},
    {label: 'Time', sort: 'timer_s', num: 1, get: (r) => fmt.dur(r.timer_s)},
    {label: 'Pace / speed', sort: 'avg_speed', num: 1, get: (r) => fmt.speed(r.avg_speed, r.sport)},
    // Separate columns, not "avg / max" in one: each is independently sortable and filterable.
    {label: 'Avg HR', sort: 'avg_hr', num: 1, get: (r) => r.avg_hr},
    {label: 'Max HR', sort: 'max_hr', num: 1, get: (r) => r.max_hr},
    {label: 'Power', sort: 'avg_power', num: 1, get: (r) => fmt.num(r.avg_power)},
    {label: 'NP', num: 1, get: (r) => fmt.num(r.norm_power)}, {label: 'Climb', sort: 'ascent_m', num: 1, get: (r) => fmt.elev(r.ascent_m)},
    {label: 'TE', sort: 'te_aerobic', num: 1, get: (r) => r.te_aerobic != null ? `${fmt.num(r.te_aerobic, 1)} / ${fmt.num(r.te_anaerobic, 1)}` : ''},
    {label: 'VO2', sort: 'vo2max', num: 1, html: (r) => r.vo2max == null ? ''
        : r.vo2max_carried ? `<span class="muted" title="Carried over from an earlier activity, not measured here">${fmt.num(r.vo2max, 1)}</span>`
        : fmt.num(r.vo2max, 1)},
    {label: 'Load', sort: 'load', num: 1, html: (r) => r.load != null ? `${fmt.num(r.load)} <span class="muted"${r.load_model === 'est' ? ' title="No heart rate recorded: estimated"' : ''}>${r.load_model === 'tss' ? 'W' : r.load_model === 'est' ? '≈' : '♥'}</span>` : ''},
];
// Range filters offered above the activities table. `to`/`from` convert between the unit a
// person types and the metres/seconds/m-per-s the API stores.
const ACT_FILTERS = [
    {key: 'distance_m', label: 'Distance', unit: () => statute() ? 'mi' : 'km',
     to: (v) => v * (statute() ? 1609.344 : 1000), from: (v) => v / (statute() ? 1609.344 : 1000)},
    {key: 'timer_s', label: 'Time', unit: () => 'min', to: (v) => v * 60, from: (v) => v / 60},
    {key: 'avg_hr', label: 'Avg HR', unit: () => 'bpm'},
    {key: 'max_hr', label: 'Max HR', unit: () => 'bpm'},
    {key: 'avg_power', label: 'Power', unit: () => 'W'},
    {key: 'ascent_m', label: 'Climb', unit: () => statute() ? 'ft' : 'm',
     to: (v) => statute() ? v / 3.28084 : v, from: (v) => statute() ? v * 3.28084 : v},
    {key: 'load', label: 'Load', unit: () => ''},
    {key: 'vo2max', label: 'VO2 max', unit: () => ''},
    {key: 'te_aerobic', label: 'Training effect', unit: () => ''},
];

function actFilterParams() {
    const out = {};
    ACT_FILTERS.forEach((f) => ['min', 'max'].forEach((side) => {
        const el = $(`act-f-${side}-${f.key}`);
        if (el && el.value !== '') {
            const v = Number(el.value);
            if (!isNaN(v)) out[`${side}_${f.key}`] = f.to ? f.to(v) : v;
        }
    }));
    return out;
}

function activeFilterCount() { return Object.keys(actFilterParams()).length; }

function drawActFilters() {
    const box = $('act-filters');
    if (box.dataset.built) return;
    box.dataset.built = '1';
    box.innerHTML = ACT_FILTERS.map((f) => `<span class="fgroup">${esc(f.label)}
        <input id="act-f-min-${f.key}" type="number" step="any" placeholder="min" title="minimum ${esc(f.label)}">
        <input id="act-f-max-${f.key}" type="number" step="any" placeholder="max" title="maximum ${esc(f.label)}">
        <span class="muted">${esc(f.unit())}</span></span>`).join('')
        + '<button id="act-f-clear">Clear filters</button>';
    let timer;
    box.querySelectorAll('input').forEach((el) => el.addEventListener('input', () => {
        clearTimeout(timer); timer = setTimeout(() => loadActivities(true), 350);
    }));
    $('act-f-clear').addEventListener('click', () => {
        box.querySelectorAll('input').forEach((el) => { el.value = ''; });
        loadActivities(true);
    });
}


async function loadActivities(reset) {
    if (reset) { state.act.offset = 0; state.act.rows = []; }
    drawActFilters();
    const q = query({q: $('act-search').value, sort: state.act.sort, dir: state.act.dir, offset: state.act.offset, limit: 100,
                     hide_transitions: $('act-transitions').checked ? '0' : '1',
                     show_excluded: $('act-excluded').checked ? '1' : '0', ...actFilterParams()});
    const data = await api('/api/activities?' + q);
    state.act.rows = state.act.rows.concat(data.activities);
    const nf = activeFilterCount();
    // Say what the date range hides: "66 of 66" alone reads as if it were everything.
    const out = data.outside_range || {}, hidden = [out.before ? `${out.before} older` : '', out.after ? `${out.after} newer` : ''].filter(Boolean);
    $('act-count').innerHTML = esc(`${state.act.rows.length} of ${data.total}` + (nf ? ` · ${nf} filter${nf > 1 ? 's' : ''} active` : ''))
        + (hidden.length ? ` · ${hidden.join(' and ')} outside the date range <a id="act-widen">show all dates</a>` : '');
    if ($('act-widen')) $('act-widen').addEventListener('click', () => { setPreset('all'); state.rangeNote = ''; showNote(); loadActivities(true); });
    state.act.filtered = !data.total && (nf || $('flt-from').value || $('flt-to').value || $('flt-sport').value || $('act-search').value);
    $('act-more').style.display = state.act.rows.length < data.total ? '' : 'none';
    $('act-export').href = '/api/export/activities.csv?' + query(actFilterParams());
    const el = table('act-table', ACT_COLS, state.act.rows, (r) => go('detail', r.id));
    if (state.act.filtered) { el.querySelector('tbody td').innerHTML = 'No activities match the current filters. <a id="act-show-all">Clear them all</a>';
        $('act-show-all').addEventListener('click', () => { setPreset('all'); $('flt-sport').value = ''; $('act-search').value = '';
            $('act-filters').querySelectorAll('input').forEach((el) => { el.value = ''; });
            state.rangeNote = ''; showNote(); loadActivities(true); }); }
    el.querySelectorAll('th.sortable').forEach((th) => th.addEventListener('click', () => {
        const s = th.dataset.sort; state.act.dir = state.act.sort === s && state.act.dir === 'desc' ? 'asc' : 'desc'; state.act.sort = s; loadActivities(true); }));
}

// ---------------------------------------------------------------- activity detail
// Heart-rate zone colours as Garmin uses them (grey, blue, green, orange, red); index 0 is
// below zone 1. Shared by the zone-coloured HR chart and the time-in-zone bars.
const HR_ZONE_COLORS = ['#c9ced6', '#9aa3ad', '#3b97f3', '#58b947', '#f5a623', '#e5413a'];
const hrZoneOf = (bpm, bounds) => { let z = 0; bounds.forEach((lo, i) => { if (bpm >= lo) z = i + 1; }); return z; };
// Activity graphs share one time axis, so their plot areas must start at the same x: legends go
// above the plot, and every y axis is the same width. Otherwise the playback cursor sits at a
// different x on each graph for the same moment.
const SERIES_Y = {afterFit: (sc) => { sc.width = 52; }};
const SERIES_LEGEND = {display: true, position: 'top', align: 'start', labels: {boxWidth: 8, boxHeight: 8}};
const SERIES = [['hr', 'Heart rate (bpm)', '#c0392b'], ['speed', 'Speed', '#0b6bcb'], ['power', 'Power (W)', '#7d4cdb'],
                ['cad', 'Cadence', '#d98e04'], ['alt', 'Altitude', '#6a994e'], ['temp', 'Temperature (°C)', '#17a2b8']];
const DYNAMICS = {running: [['vo', 'Vertical oscillation (mm)'], ['vr', 'Vertical ratio (%)'], ['gct', 'Ground contact (ms)'], ['gct_bal', 'GCT balance (% left)'], ['step_len', 'Step length (mm)']],
                  cycling: [['lrb', 'Left share of power (%)'], ['l_te', 'Torque effectiveness L (%)'], ['r_te', 'Torque effectiveness R (%)'], ['l_ps', 'Pedal smoothness L (%)'], ['r_ps', 'Pedal smoothness R (%)']]};
async function loadDetail(id) {
    const d = await api(`/api/sessions/${id}`); if (!d._ok) { go('activities'); return; }
    const s = d.session; state.session = d; state.track = null; applyPanelLayout();
    $('det-title').innerHTML = `${tag(s.sport, s.sub_sport)} ${esc(s.name || '')}`;
    $('det-when').textContent = `${fmt.when(s.start_time, d.file.utc_offset_s)} · ${productName(d.file.manufacturer, d.file.product)} · ${d.file.name || ''}`;
    $('det-legs').innerHTML = d.siblings.length > 1 ? d.siblings.map((x) => `<a data-leg="${x.id}" style="${x.id === s.id ? 'font-weight:700' : ''}">${esc(fmt.sport(x.sport, x.sub_sport))} ${fmt.dur(x.timer_s)}</a>`).join(' · ') : '';
    $('det-legs').querySelectorAll('a').forEach((a) => a.addEventListener('click', () => go('detail', a.dataset.leg)));
    $('det-banner').innerHTML = (d.file.parse_status !== 'ok' ? `<div class="banner">This file could only be read partly: <code>${esc(d.file.parse_error)}</code>. Totals and samples up to that point are shown.</div>` : '')
        + (s.excluded ? '<div class="banner">Marked <b>not training</b>: kept here in full, but left out of load, volume, trends and records.</div>' : '')
        + (d.weight_fix ? `<div class="banner">The watch had a body weight of <b>${fmt.weight(d.weight_fix.watch_kg)}</b>, not yours
            (it came from a shared scale), so ${[d.weight_fix.power_scaled ? 'power' : '', d.weight_fix.calories_scaled ? 'calories' : ''].filter(Boolean).join(' and ')}
            ${d.weight_fix.power_scaled && d.weight_fix.calories_scaled ? 'are' : 'is'} rescaled to <b>${fmt.weight(d.weight_fix.used_kg)}</b> (${esc(d.weight_fix.weight_from || '')}), ×${fmt.num(d.weight_fix.factor, 2)}.
            The watch's own figures: ${[d.weight_fix.power_scaled && d.weight_fix.watch_avg_power != null ? `${fmt.num(d.weight_fix.watch_avg_power)} W` : '', d.weight_fix.calories_scaled && d.weight_fix.watch_calories != null ? `${d.weight_fix.watch_calories} kcal` : ''].filter(Boolean).join(', ')}.</div>` : '')
        + (d.sport_override ? `<div class="banner">Recorded as <b>${esc(fmt.sport(d.sport_override.recorded_sport, d.sport_override.recorded_sub_sport))}</b>, changed to <b>${esc(fmt.sport(s.sport, s.sub_sport))}</b>. <button id="det-sport-undo">Restore</button></div>` : '');
    if ($('det-sport-undo')) $('det-sport-undo').addEventListener('click', () => changeSport(null));
    routesUI.activityRoutes(s.id);
    $('det-sport').value = '';
    $('det-exclude').textContent = s.excluded ? 'Count as training' : 'Not training';
    $('det-tiles').innerHTML = [
        tile('Distance', fmt.dist(s.distance_m, s.sport)), tile('Time', fmt.dur(s.timer_s), s.elapsed_s ? `elapsed ${fmt.dur(s.elapsed_s)}` : ''),
        tile('Pace / speed', fmt.speed(s.avg_speed, s.sport), s.max_speed ? `max ${fmt.speed(s.max_speed, s.sport)}` : ''),
        s.load_model === 'est' ? tile('Heart rate', '–', 'not recorded', 'muted') : tile('Heart rate', s.avg_hr, s.max_hr ? `max ${s.max_hr}` : ''),
        s.has_power ? tile('Power', `${fmt.num(s.avg_power)} W`, `NP ${fmt.num(s.norm_power)} · max ${fmt.num(s.max_power)}`) : '',
        s.tss != null ? tile('TSS / IF', fmt.num(s.tss), `IF ${fmt.num(s.intensity_factor, 2)}`) : '',
        s.load_model === 'est'
            ? tile('Load', '≈ ' + fmt.num(s.load), 'estimated: no heart rate', '',
                'No heart rate was recorded (a chest strap that did not hand over its data, or a sensor that dropped out). '
                + 'The load is your usual load per hour in this kind of session, from your nearest sessions with heart rate, '
                + 'times the duration of this one, adjusted for its pace.')
            : tile('Load', fmt.num(s.load), s.load_model === 'tss' ? 'from power' : s.load_model ? 'from heart rate' : ''),
        tile('Training effect', s.te_aerobic != null ? fmt.num(s.te_aerobic, 1) : '', s.te_anaerobic != null ? `anaerobic ${fmt.num(s.te_anaerobic, 1)}` : ''),
        s.vo2max ? tile('VO2 max', fmt.num(s.vo2max, 1),
            s.vo2max_carried ? 'carried over, not measured here' : 'recalculated on this activity',
            s.vo2max_carried ? 'muted' : '',
            s.vo2max_carried
                ? 'The watch wrote its stored estimate into this file without recalculating. '
                  + (s.sport === 'cycling' ? 'Cycling VO2 max needs a power meter, and this ride recorded no power.'
                     : ['running', 'cycling'].includes(s.sport) ? 'The value is unchanged from your previous activity in this sport.'
                     : 'Garmin only estimates VO2 max for running and cycling; other sports inherit the last value.')
                : 'The watch computed this value from this activity.') : '', s.ascent_m ? tile('Climb', fmt.elev(s.ascent_m), `down ${fmt.elev(s.descent_m)}`) : '',
        tile('Cadence', fmt.num(s.avg_cadence), s.max_cadence ? `max ${fmt.num(s.max_cadence)}` : ''), tile('Calories', s.calories),
        // A large NEGATIVE value is not durability: it means the second half was faster per
        // heartbeat, i.e. a negative split or a warm-up followed by the real effort.
        s.decoupling != null ? tile('Decoupling', `${fmt.num(s.decoupling, 1)} %`,
            s.decoupling < -5 ? `${s.has_power ? 'power' : 'speed'} per heartbeat rose - negative split or a slow start`
                : s.decoupling <= 5 ? 'held up · under 5 % is durable'
                : `${s.has_power ? 'power' : 'speed'} per heartbeat fell in the second half`,
            s.decoupling > 5 ? 'down' : s.decoupling >= -5 ? 'up' : '', decouplingHelp(s)) : '',
        s.avg_temp != null ? tile('Temperature', `${fmt.num(s.avg_temp)} °C`) : '',
    ].join('');

    const zoneNames = {hr: 'Heart rate', power: 'Power'};
    $('det-zones').innerHTML = ['hr', 'power'].map((kind) => { const z = d.zones.filter((x) => x.kind === kind); if (!z.length) return '';
        const total = z.reduce((a, x) => a + x.seconds, 0);
        return `<div class="muted" style="margin:6px 0 2px">${zoneNames[kind]}</div><div class="bars">` + z.map((x) => `<span>Z${x.zone}</span><span><span class="bar" style="display:block;width:${(x.seconds / total * 100).toFixed(1)}%;background:${kind === 'hr' ? (HR_ZONE_COLORS[x.zone] || HR_ZONE_COLORS[5]) : '#7d4cdb'}"></span></span><span class="num">${fmt.dur(x.seconds)}</span>`).join('') + '</div>';
    }).join('') || '<span class="muted">No zone data (no max HR / FTP known for this date).</span>';
    $('det-best').innerHTML = d.best_efforts.length ? '<div class="row">' + d.best_efforts.map((b) => `<span class="tile" style="padding:6px 10px"><span class="label">${fmt.window(b.kind, b.window)}</span><br><b>${b.kind === 'power' ? fmt.num(b.value) + ' W' : fmt.dur(b.value)}</b></span>`).join('') + '</div>' : '<span class="muted">None for this activity.</span>';

    const lapCols = [{label: '#', get: (l) => l.idx + 1}, {label: 'Time', num: 1, get: (l) => fmt.dur(l.timer_s)}, {label: 'Dist', num: 1, get: (l) => fmt.dist(l.distance_m, s.sport)},
        {label: 'Pace / speed', num: 1, get: (l) => fmt.speed(l.avg_speed, s.sport)}, {label: 'HR', num: 1, get: (l) => l.avg_hr}, {label: 'Max HR', num: 1, get: (l) => l.max_hr},
        {label: 'Power', num: 1, get: (l) => fmt.num(l.avg_power)}, {label: 'NP', num: 1, get: (l) => fmt.num(l.norm_power)}, {label: 'Cad', num: 1, get: (l) => fmt.num(l.avg_cadence)},
        {label: 'Climb', num: 1, get: (l) => fmt.elev(l.ascent_m)}, {label: 'Type', get: (l) => [l.intensity, l.swim_stroke, l.trigger].filter(Boolean).join(' · ')}];
    table('det-laps', lapCols, d.laps);
    const devs = describeDevices(d.devices.filter((x) => x.product || x.device_type || x.serial));
    table('det-devices', [{label: 'Device', get: (x) => productName(x.manufacturer, x.product)},
        {label: 'Part of', get: (x) => x._package}, {label: 'What it is', get: (x) => x._what}, {label: 'What it is for (best guess)', get: (x) => x._for},
        {label: 'Serial', get: (x) => x.serial}, {label: 'Firmware', get: (x) => x.sw_version}, {label: 'Battery', html: (x) => x.battery_status ? `<span class="tag ${['low', 'critical'].includes(x.battery_status) ? 'bad' : 'good'}">${esc(x.battery_status)}</span> ${x.battery_voltage ? fmt.num(x.battery_voltage, 2) + ' V' : ''}` : ''}],
        devs);
    $('det-download').href = `/api/files/${d.file.id}/download`;
    drawTrim(d);

    const dyn = DYNAMICS[s.sport] || [];
    const fields = SERIES.map((x) => x[0]).concat(dyn.map((x) => x[0]), ['dist']);
    const rec = await api(`/api/sessions/${id}/records?downsample=1200&fields=${fields.join(',')}`);
    state.records = rec.series; drawSeries(); drawSportPanel(d, rec.series, dyn); pbReset();
    drawMap(id, s.has_gps);
}
function drawSeries() {
    const r = state.records, s = state.session.session, byDist = $('det-xaxis').value === 'dist' && r.dist.some((v) => v != null);
    const x = byDist ? r.dist.map((v) => v == null ? null : +(v / (statute() ? 1609.344 : 1000)).toFixed(2)) : r.t.map((t) => fmt.dur(t));
    const wrap = $('det-series'); wrap.innerHTML = '';
    Object.keys(state.charts).filter((k) => k.startsWith('det-series-')).forEach((k) => { state.charts[k].destroy(); delete state.charts[k]; });
    SERIES.forEach(([key, label, col]) => {
        let data = r[key]; if (!data || !data.some((v) => v != null)) return;
        if (key === 'speed') { data = data.map((v) => v ? (statute() ? v * 2.23694 : v * 3.6) : null); label = statute() ? 'Speed (mph)' : 'Speed (km/h)'; }
        if (key === 'alt' && statute()) { data = data.map((v) => v == null ? null : v * 3.28084); label = 'Altitude (ft)'; } else if (key === 'alt') label = 'Altitude (m)';
        if (key === 'cad') label = ['running', 'walking', 'hiking'].includes(s.sport) ? 'Cadence (steps/min)' : 'Cadence (rpm)';
        const id = `det-series-${key}`; wrap.insertAdjacentHTML('beforeend', `<div class="chart short"><canvas id="${id}"></canvas></div>`);
        const hrz = key === 'hr' && state.session.hr_zones;
        if (hrz) {
            // Garmin's watch view: every sample is a column from the bottom up to its value, in
            // its zone's colour. A filled line, coloured per segment by the zone at its end,
            // draws exactly that and stays fast across thousands of samples.
            const b = hrz.bounds_bpm, zc = (v) => HR_ZONE_COLORS[hrZoneOf(v, b)];
            chart(id, {type: 'line', data: {labels: x, datasets: [{label, data, pointRadius: 0, borderWidth: 1, spanGaps: true, fill: 'start',
                borderColor: HR_ZONE_COLORS[3], backgroundColor: HR_ZONE_COLORS[3],
                segment: {borderColor: (c) => zc(c.p1.parsed.y), backgroundColor: (c) => zc(c.p1.parsed.y)}}]},
                // No colour box in the legend: one swatch would claim a single colour for the line.
                options: {plugins: {legend: {...SERIES_LEGEND, labels: {boxWidth: 0, boxHeight: 0}},
                    tooltip: {callbacks: {label: (c) => `${c.parsed.y} bpm · zone ${hrZoneOf(c.parsed.y, b)}`}}},
                    scales: {x: {ticks: {maxTicksLimit: 10}},
                             y: {...SERIES_Y, suggestedMin: Math.max(0, b[0] - 10)}}}});
            return;
        }
        chart(id, {type: 'line', data: {labels: x, datasets: [{label, data, borderColor: col, backgroundColor: col + '22', fill: key === 'alt', pointRadius: 0, borderWidth: 1.3, spanGaps: true}]},
            options: {plugins: {legend: SERIES_LEGEND}, scales: {x: {ticks: {maxTicksLimit: 10}}, y: SERIES_Y}}});
    });
    if (!wrap.children.length) wrap.innerHTML = '<span class="muted">This activity has no sample data.</span>';
    pbHookCharts();
}
function drawSportPanel(d, r, dyn) {
    const s = d.session, panel = $('det-sport-panel'), body = $('det-sport-body'); let html = '';
    if (d.lengths.length) {
        const active = d.lengths.filter((l) => l.length_type === 'active'), strokes = {};
        active.forEach((l) => { strokes[l.stroke || 'unknown'] = (strokes[l.stroke || 'unknown'] || 0) + 1; });
        html += `<h2>Swim lengths <small>${active.length} lengths · pool ${fmt.num(s.pool_length_m)} m · avg SWOLF ${fmt.num(s.avg_swolf, 1)} · ${Object.entries(strokes).map(([k, v]) => `${k} ${v}`).join(', ')}</small></h2><div class="chart short"><canvas id="det-swim-chart"></canvas></div>`;
    }
    if (d.sets.length) html += '<h2>Strength sets</h2><table id="det-sets"></table>';
    const have = dyn.filter(([k]) => r[k] && r[k].some((v) => v != null));
    if (have.length) html += `<h2>${s.sport === 'running' ? 'Running dynamics' : 'Pedalling'}</h2><div class="tiles">` + have.map(([k, label]) => { const v = r[k].filter((x) => x != null); return tile(label, fmt.num(v.reduce((a, b) => a + b, 0) / v.length, 1)); }).join('') + '</div><div id="det-dyn"></div>';
    panel.style.display = html ? '' : 'none'; body.innerHTML = html;
    if (d.lengths.length) { const act = d.lengths.filter((l) => l.length_type === 'active');
        chart('det-swim-chart', {data: {labels: act.map((l, i) => i + 1), datasets: [{type: 'bar', label: 'seconds', data: act.map((l) => l.timer_s), backgroundColor: '#17a2b8aa'},
            {type: 'line', label: 'SWOLF', data: act.map((l) => l.swolf), borderColor: '#e4572e', pointRadius: 0, yAxisID: 'y1'}, {type: 'line', label: 'strokes', data: act.map((l) => l.strokes), borderColor: '#7d4cdb', pointRadius: 0, yAxisID: 'y1'}]},
            options: {scales: {y1: {position: 'right', grid: {drawOnChartArea: false}}}}}); }
    if (d.sets.length) { const active = d.sets.filter((x) => x.set_type === 'active');
        table('det-sets', [{label: '#', get: (x) => active.indexOf(x) + 1}, {label: 'Exercise', get: (x) => fmt.sport(x.category)}, {label: 'Reps', num: 1, get: (x) => x.reps}, {label: 'Weight', num: 1, get: (x) => x.weight_kg ? fmt.weight(x.weight_kg) : 'body'},
            {label: 'Volume', num: 1, get: (x) => x.reps && x.weight_kg ? fmt.num(x.reps * x.weight_kg) : ''}, {label: 'Time', num: 1, get: (x) => fmt.dur(x.duration_s)}], active); }
    have.forEach(([k, label]) => { const id = `det-series-dyn-${k}`; $('det-dyn').insertAdjacentHTML('beforeend', `<div class="chart short"><canvas id="${id}"></canvas></div>`);
        chart(id, {type: 'line', data: {labels: r.t.map((t) => fmt.dur(t)), datasets: [{label, data: r[k], borderColor: '#2a9d8f', pointRadius: 0, borderWidth: 1.2, spanGaps: true}]}, options: {plugins: {legend: SERIES_LEGEND}, scales: {x: {ticks: {maxTicksLimit: 10}}, y: SERIES_Y}}}); });
    pbHookCharts();
}
async function drawTrim(d) {
    const panel = $('det-trim-panel'), body = $('det-trim-body'), s = d.session;
    const info = await api(`/api/sessions/${s.id}/trim/suggest`, {quiet: true});
    state.trim = info;
    const sug = info.suggestion;
    // Only speak up when there is something to say: a live trim, or a credible suggestion.
    if (!sug && info.current == null && !s.trimmed_s) { panel.style.display = 'none'; return; }
    panel.style.display = '';
    let html = '';
    if (info.current != null) {
        html += `<div class="banner good">Trimmed to <b>${fmt.dur(info.current)}</b> — figures above are computed to there.
            The file itself is untouched. <button id="trim-undo">Undo trim</button></div>`;
    } else if (sug) {
        html += `<div class="banner">The watch looks like it kept recording after you finished:
            ${esc(sug.reason)}.<br>Suggested end: <b>${fmt.dur(sug.end_t)}</b> of ${fmt.dur(info.last_t)},
            dropping the last ${fmt.dur(sug.dropped_s)}.
            <button class="primary" id="trim-accept">Trim to ${fmt.dur(sug.end_t)}</button></div>`;
    }
    html += `<div class="row"><label>End the activity at <input id="trim-manual" type="text" size="8"
        value="${fmt.dur(info.current ?? sug?.end_t ?? info.last_t)}" placeholder="h:mm:ss"></label>
        <button id="trim-set">Apply</button>
        <span class="muted">Nothing is deleted — this only changes what the figures are computed over.</span></div>`;
    body.innerHTML = html;

    const apply = async (end_t) => {
        const r = await api(`/api/sessions/${s.id}/trim`, {method: 'POST', json: {end_t}});
        if (r._ok) { toast(end_t == null ? 'Trim removed.' : 'Trimmed.'); openDetail(r.session_id || s.id); }
    };
    if ($('trim-accept')) $('trim-accept').addEventListener('click', () => apply(sug.end_t));
    if ($('trim-undo')) $('trim-undo').addEventListener('click', () => apply(null));
    $('trim-set').addEventListener('click', () => {
        const parts = $('trim-manual').value.split(':').map(Number);
        if (parts.some(isNaN)) { toast('Use h:mm:ss or mm:ss.'); return; }
        apply(parts.reduce((acc, p) => acc * 60 + p, 0));
    });
}

async function drawMap(id, hasGps) {
    $('det-map-panel').style.display = hasGps ? '' : 'none'; if (!hasGps) return;
    const track = await api(`/api/sessions/${id}/track`); state.track = track;
    // OpenStreetMap's own tiles. Their usage policy requires a site to identify itself with a
    // Referer, and blocks requests without one ("Access blocked" tiles). This page sends
    // Referrer-Policy: same-origin, which strips it - that, not OSM, broke the map before. The
    // tile images alone send the origin (no path). Light use by a few people is within the policy.
    // CARTO's basemaps, used meanwhile, began requiring an API key in October 2026.
    if (!state.map) {
        state.map = L.map('map');
        L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
            maxZoom: 19, referrerPolicy: 'strict-origin-when-cross-origin',
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        }).addTo(state.map);
    }
    paintTrack();
}
function paintTrack() {
    const track = state.track; if (!track || !state.map) return;
    if (state.trackLayer) state.trackLayer.remove();
    const sel = $('det-map-color'), hrz = state.session && state.session.hr_zones;
    // Zone colouring needs the person's zones; without them the option is off and falls back to relative.
    sel.querySelector('option[value="hrzone"]').disabled = !hrz;
    const zoned = sel.value === 'hrzone' && hrz, by = sel.value === 'hrzone' ? 'hr' : sel.value;
    const pts = track.geometry.coordinates.map(([lon, lat]) => [lat, lon]), vals = by && track.properties[by];
    const group = L.featureGroup();
    if (zoned && vals && vals.some((v) => v != null)) {
        // The same colours as the zone-coloured HR chart; runs of one zone are drawn as one line.
        const zc = (v) => HR_ZONE_COLORS[v == null ? 0 : hrZoneOf(v, hrz.bounds_bpm)];
        // Segment i (point i-1 to i) takes the zone of point i, as in the relative colouring.
        let start = 0;
        for (let i = 2; i <= pts.length; i++) {
            if (i < pts.length && zc(vals[i]) === zc(vals[start + 1])) continue;
            L.polyline(pts.slice(start, i), {color: zc(vals[start + 1]), weight: 4}).addTo(group); start = i - 1;
        } }
    else if (vals && vals.some((v) => v != null)) { const clean = vals.filter((v) => v != null).sort((a, b) => a - b), lo = clean[Math.floor(clean.length * .05)], hi = clean[Math.floor(clean.length * .95)] || lo + 1;
        for (let i = 1; i < pts.length; i++) { const f = Math.max(0, Math.min(1, ((vals[i] ?? lo) - lo) / (hi - lo || 1))); L.polyline([pts[i - 1], pts[i]], {color: `hsl(${(1 - f) * 220}, 85%, 45%)`, weight: 4}).addTo(group); } }
    else L.polyline(pts, {color: '#0b6bcb', weight: 4}).addTo(group);
    L.polyline(pts, {weight: 18, opacity: 0}).addTo(group);          // click target, not drawn
    group.on('click', (e) => { let best = 0, bd = Infinity;
        pts.forEach(([la, lo], k) => { const dd = (la - e.latlng.lat) ** 2 + (lo - e.latlng.lng) ** 2; if (dd < bd) { bd = dd; best = k; } });
        pbSet(track.properties.t[best]); });
    state.trackLayer = group.addTo(state.map); setTimeout(() => { state.map.invalidateSize(); if (pts.length) state.map.fitBounds(group.getBounds(), {padding: [16, 16]}); pbRender(); }, 50);
}

// ---------------------------------------------------------------- activity panels
// Movable, collapsible panels. Order and collapsed state are a per-user setting (server-side),
// so the layout follows the person to another device. Panels missing from a saved order -
// a new one added later - keep their default place.
const DEFAULT_PANEL_ORDER = ['map', 'zones', 'series', 'sport', 'laps', 'devices', 'trim'];
function applyPanelLayout() {
    const box = $('det-panels'), lay = (state.settings && state.settings.detail_layout) || {};
    const order = (lay.order || []).filter((k, i, a) => DEFAULT_PANEL_ORDER.includes(k) && a.indexOf(k) === i);
    DEFAULT_PANEL_ORDER.forEach((k, i) => { if (!order.includes(k)) order.splice(Math.min(i, order.length), 0, k); });
    order.forEach((k) => { const p = box.querySelector(`.dpanel[data-panel="${k}"]`); if (p) box.appendChild(p); });
    box.querySelectorAll('.dpanel').forEach((p) => p.classList.toggle('collapsed', (lay.collapsed || []).includes(p.dataset.panel)));
}
function savePanelLayout() {
    const box = $('det-panels');
    const layout = {order: [...box.querySelectorAll('.dpanel')].map((p) => p.dataset.panel),
                    collapsed: [...box.querySelectorAll('.dpanel.collapsed')].map((p) => p.dataset.panel)};
    if (state.settings) state.settings.detail_layout = layout;
    api('/api/settings', {method: 'POST', json: {detail_layout: layout}, quiet: true});
}
function panelShown(p) {
    // A chart or map laid out while hidden has no size; give them one now.
    if (p.dataset.panel === 'map' && state.map) setTimeout(() => state.map.invalidateSize(), 30);
    Object.values(state.charts).forEach((c) => { if (c && c.canvas && p.contains(c.canvas)) c.resize(); });
    setTimeout(pbRender, 40);
}
function setCollapsed(p, collapsed) { p.classList.toggle('collapsed', collapsed); if (!collapsed) panelShown(p); savePanelLayout(); }
function startPanelDrag(e, panel) {
    // Pointer events rather than HTML drag-and-drop, which does nothing on touch screens.
    e.preventDefault();
    const box = $('det-panels'), grip = e.currentTarget; let target = null, after = false;
    grip.setPointerCapture(e.pointerId);
    panel.classList.add('dragging'); document.body.classList.add('dragging-panel');
    const clear = () => box.querySelectorAll('.drop-before, .drop-after').forEach((x) => x.classList.remove('drop-before', 'drop-after'));
    const move = (ev) => {
        if (ev.clientY < 70) window.scrollBy(0, -14); else if (ev.clientY > innerHeight - 50) window.scrollBy(0, 14);
        const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.dpanel');
        clear(); target = null;
        if (!over || over === panel || !box.contains(over)) return;
        const r = over.getBoundingClientRect(); after = ev.clientY > r.top + r.height / 2;
        over.classList.add(after ? 'drop-after' : 'drop-before'); target = over;
    };
    const up = () => {
        grip.removeEventListener('pointermove', move); grip.removeEventListener('pointerup', up); grip.removeEventListener('pointercancel', up);
        clear(); panel.classList.remove('dragging'); document.body.classList.remove('dragging-panel');
        if (target) { target.insertAdjacentElement(after ? 'afterend' : 'beforebegin', panel); panelShown(panel); savePanelLayout(); }
    };
    grip.addEventListener('pointermove', move); grip.addEventListener('pointerup', up); grip.addEventListener('pointercancel', up);
}
function initPanels() {
    $('det-panels').querySelectorAll('.dpanel').forEach((p) => {
        const toggle = () => setCollapsed(p, !p.classList.contains('collapsed'));
        p.querySelector('.dtoggle').addEventListener('click', toggle);
        p.querySelector('.dtitle').addEventListener('click', toggle);
        p.querySelector('.dgrip').addEventListener('pointerdown', (e) => startPanelDrag(e, p));
    });
}

// ---------------------------------------------------------------- devices used
// A FIT file lists one device_info entry per sensor stream, not per gadget: the watch once for
// itself and once for each built-in sensor, a chest strap once for each thing it sends. These
// tables name the numbered types the bundled FIT profile predates, and group the rows into the
// physical device each belongs to. Types are numbers in a different list per connection.
const LOCAL_SENSOR = {0: ['GPS receiver', 'position, speed and distance outdoors'], 1: ['GLONASS receiver', 'satellite positioning'],
    2: ['GPS + GLONASS receiver', 'satellite positioning'], 3: ['accelerometer', 'steps and cadence; pace and distance indoors; swim strokes and turns'],
    4: ['barometer', 'altitude and climb'], 5: ['temperature sensor', 'wrist temperature'], 10: ['optical heart-rate sensor', 'heart rate at the wrist'],
    12: ['sensor hub', 'the chip that runs the built-in sensors']};
['gps', 'glonass', 'gps_glonass', 'accelerometer', 'barometer', 'temperature', 'whr', 'sensor_hub'].forEach((name, i) => {
    LOCAL_SENSOR[name] = LOCAL_SENSOR[[0, 1, 2, 3, 4, 5, 10, 12][i]]; });
const ANT_SENSOR = {heart_rate: ['heart rate', 'heart rate'], stride_speed_distance: ['speed and distance', 'pace, distance and cadence (foot pod, or a strap that counts steps)'],
    // Not in Garmin's public FIT profile (checked against 21.218): a Garmin-private type. An HRM-Pro sends
    // it alongside heart rate and speed, and running dynamics are what it adds, hence the guess.
    30: ['type 30 (Garmin-private)', 'probably running dynamics: ground contact time and balance, vertical oscillation, stride length'],
    bike_power: ['power', 'power, often cadence and left/right balance'], bike_speed_cadence: ['speed and cadence', 'wheel speed and pedalling cadence'],
    bike_speed: ['speed', 'wheel speed'], bike_cadence: ['cadence', 'pedalling cadence'], fitness_equipment: ['fitness equipment (FE-C)', 'indoor trainer or gym machine: power, speed, resistance'],
    env_sensor: ['environment sensor', 'air temperature (e.g. Tempe)'], environment_sensor_legacy: ['environment sensor', 'air temperature (e.g. Tempe)'],
    bike_radar: ['radar', 'traffic approaching from behind'], bike_light_main: ['bike light', 'lights'], bike_light_shared: ['bike light', 'lights'],
    muscle_oxygen: ['muscle oxygen', 'muscle oxygen saturation'], control: ['remote', 'remote control'], control_hub: ['remote', 'remote control'],
    multi_sport_speed_distance: ['speed and distance', 'speed and distance'], weight_scale: ['scale', 'weight']};
const BLE_SENSOR = {0: ['GPS', 'position from a connected device'], 1: ['heart rate', 'heart rate'], 2: ['power', 'power, often cadence'],
    3: ['speed and cadence', 'wheel speed and pedalling cadence'], 4: ['speed', 'wheel speed'], 5: ['cadence', 'pedalling cadence'],
    6: ['foot pod', 'pace, distance and cadence'], 7: ['indoor trainer', 'power, speed, resistance']};
['connected_gps', 'heart_rate', 'bike_power', 'bike_speed_cadence', 'bike_speed', 'bike_cadence', 'footpod', 'bike_trainer'].forEach((name, i) => {
    BLE_SENSOR[name] = BLE_SENSOR[i]; });
function describeDevices(rows) {
    const creator = rows.find((x) => x.device_index === 'creator');
    const watchSerial = creator && creator.serial, watchName = creator ? `watch (${productName(creator.manufacturer, creator.product)})` : 'watch';
    const kind = (x) => {
        if (x.device_index === 'creator') return ['the watch itself', 'records the activity'];
        const t = x.device_type, table = x.source_type === 'local' ? LOCAL_SENSOR : x.source_type === 'bluetooth_low_energy' ? BLE_SENSOR : ANT_SENSOR;
        if (table[t]) return table[t];
        return [t == null || t === '' ? 'unknown' : `type ${t} (not in fitmon's FIT profile)`, x.source_type === 'local' ? 'a built-in sensor' : ''];
    };
    // The sensors a gadget reports, by serial, decide what to call it: a heart-rate sender that
    // also sends running dynamics is a chest strap (an HRM-Pro), not a wrist sensor.
    const bySerial = {};
    rows.forEach((x) => { if (x.serial && x.serial !== watchSerial && x.source_type !== 'local') (bySerial[x.serial] = bySerial[x.serial] || []).push(kind(x)[0]); });
    const gadget = (names) => (names.includes('heart rate') ? (names.length > 1 ? 'chest strap' : 'heart-rate monitor')
        : names.includes('power') ? 'power meter' : names.includes('fitness equipment (FE-C)') || names.includes('indoor trainer') ? 'indoor trainer'
        : names.includes('speed and cadence') || names.includes('speed') || names.includes('cadence') ? 'bike sensor'
        : names.includes('speed and distance') || names.includes('foot pod') ? 'foot pod' : names.includes('radar') ? 'radar' : 'sensor');
    return rows.map((x) => {
        const [what, purpose] = kind(x);
        const builtIn = x.device_index === 'creator' || x.source_type === 'local' || (watchSerial && x.serial === watchSerial);
        const product = productName(x.manufacturer, x.product);
        const pkg = builtIn ? watchName : x.serial ? `${gadget(bySerial[x.serial] || [])}${product ? ` (${product})` : ''} · …${String(x.serial).slice(-4)}`
            : product || 'unknown';
        return {...x, _package: pkg, _what: what, _for: purpose};
    }).sort((a, b) => (a._package === watchName ? 0 : 1) - (b._package === watchName ? 0 : 1) || a._package.localeCompare(b._package));
}

// A re-index recreates session rows, so the activity usually comes back under a new id. Only
// reload in place when it did not: reloading the old id as well would 404 and bounce to the list.
function openDetail(id) { if (String(id) === String(state.arg)) reload(); else go('detail', id); }
async function changeSport(sport, sub_sport) {
    const s = state.session.session;
    const r = await api(`/api/sessions/${s.id}/sport`, {method: 'POST', json: {sport, sub_sport}});
    if (r._ok) { toast(sport ? `Now ${fmt.sport(r.sport, r.sub_sport)}.` : 'Sport restored.'); openDetail(r.session_id || s.id); loadSports(); }
}

// ---------------------------------------------------------------- activity playback
// One clock - activity time, the records' t in seconds - drives the map marker, a cursor on
// every graph and the readout in the bar. Clicking a graph or the route moves the clock there.
const pb = {t: 0, t0: 0, t1: 0, playing: false, raf: null, last: 0, marker: null};
function nearestIdx(arr, t) {
    let lo = 0, hi = arr.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < t) lo = mid + 1; else hi = mid; }
    return lo > 0 && Math.abs(arr[lo - 1] - t) <= Math.abs(arr[lo] - t) ? lo - 1 : lo;
}
const pbVal = (v) => (Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10);
function pbReset() {
    pbStop();
    const t = state.records && state.records.t, has = !!(t && t.length > 1);
    $('pb-bar').hidden = !has;
    if (pb.marker) { pb.marker.remove(); pb.marker = null; }
    if (!has) return;
    pb.t0 = t[0]; pb.t1 = t[t.length - 1]; pb.t = pb.t0;
    const sc = $('pb-scrub'); sc.min = pb.t0; sc.max = pb.t1; sc.value = pb.t0;
    $('pb-speed').value = String((state.settings && state.settings.playback_speed) || 60);
    if (!$('pb-speed').value) $('pb-speed').value = '60';
    pbRender();
}
function pbSet(t) { if ($('pb-bar').hidden) return; pb.t = Math.max(pb.t0, Math.min(pb.t1, t)); pbRender(); }
function pbCursor(c, i) {
    const wrap = c.canvas.parentNode, a = c.chartArea; let el = wrap.querySelector('.pb-cursor');
    if (!a || !wrap.offsetParent) return;                       // collapsed or not laid out yet
    if (!el) { el = document.createElement('div'); el.className = 'pb-cursor'; el.innerHTML = '<span></span>'; wrap.appendChild(el); }
    const x = c.scales.x.getPixelForValue(i), v = c.data.datasets[0].data[i];
    el.style.left = `${x}px`; el.style.top = `${a.top}px`; el.style.height = `${a.bottom - a.top}px`;
    el.classList.toggle('flip', x > a.right - 80);
    el.firstChild.textContent = v == null ? '–' : pbVal(v);
}
function pbRender() {
    const r = state.records; if (!r || !r.t || $('pb-bar').hidden || !state.session) return;
    const i = nearestIdx(r.t, pb.t), s = state.session.session, at = (k) => (r[k] ? r[k][i] : null);
    $('pb-scrub').value = pb.t;
    $('pb-time').textContent = `${fmt.dur(pb.t - pb.t0)} / ${fmt.dur(pb.t1 - pb.t0)}`;
    $('pb-read').textContent = [at('hr') != null ? `${Math.round(at('hr'))} bpm` : '', at('speed') ? fmt.speed(at('speed'), s.sport) : '',
        at('power') != null ? `${Math.round(at('power'))} W` : '', at('dist') != null ? fmt.dist(at('dist'), s.sport) : '',
        at('alt') != null ? fmt.elev(at('alt')) : ''].filter(Boolean).join(' · ');
    Object.entries(state.charts).forEach(([id, c]) => { if (c && id.startsWith('det-series-')) pbCursor(c, i); });
    const tr = state.track;
    // Not before the map has a view: Leaflet cannot place a layer on a map with no centre yet.
    if (tr && state.map && state.map._loaded && tr.properties.t.length) {
        const [lon, lat] = tr.geometry.coordinates[nearestIdx(tr.properties.t, pb.t)];
        if (!pb.marker) pb.marker = L.circleMarker([lat, lon], {radius: 7, color: '#fff', weight: 2, fillColor: '#1d2330', fillOpacity: 1, interactive: false}).addTo(state.map);
        else pb.marker.setLatLng([lat, lon]);
        if (pb.playing && !state.map.getBounds().pad(-0.15).contains([lat, lon])) state.map.panTo([lat, lon], {animate: false});
    }
}
function pbHookCharts() {
    // Click a graph to put the clock there. Category axes: the pixel maps to a sample index.
    Object.entries(state.charts).forEach(([id, c]) => {
        if (!c || !id.startsWith('det-series-') || c.canvas.dataset.pb) return;
        c.canvas.dataset.pb = '1'; c.canvas.style.cursor = 'crosshair';
        c.canvas.addEventListener('click', (e) => { const r = state.records, i = c.scales.x.getValueForPixel(e.offsetX);
            if (r && i != null) pbSet(r.t[Math.max(0, Math.min(r.t.length - 1, Math.round(i)))]); });
    });
    pbRender();
}
function pbTick(now) {
    if (!pb.playing) return;
    pb.t += (now - pb.last) / 1000 * Number($('pb-speed').value); pb.last = now;
    if (pb.t >= pb.t1) { pb.t = pb.t1; pbRender(); pbStop(); return; }
    pbRender(); pb.raf = requestAnimationFrame(pbTick);
}
function pbPlay() { if (pb.t >= pb.t1) pb.t = pb.t0; pb.playing = true; $('pb-play').textContent = '⏸'; pb.last = performance.now(); pb.raf = requestAnimationFrame(pbTick); }
function pbStop() { pb.playing = false; if (pb.raf) cancelAnimationFrame(pb.raf); pb.raf = null; if ($('pb-play')) $('pb-play').textContent = '▶'; }
function initPlayback() {
    // The bar sticks just under the site header, whatever height that wraps to.
    const hdr = document.querySelector('header.top'), fit = () => document.documentElement.style.setProperty('--hdr-h', `${hdr.offsetHeight}px`);
    fit(); window.addEventListener('resize', () => { fit(); setTimeout(pbRender, 60); });
    $('pb-play').addEventListener('click', () => (pb.playing ? pbStop() : pbPlay()));
    $('pb-scrub').addEventListener('input', (e) => pbSet(Number(e.target.value)));
    $('pb-speed').addEventListener('change', (e) => { const v = Number(e.target.value); if (state.settings) state.settings.playback_speed = v;
        api('/api/settings', {method: 'POST', json: {playback_speed: v}, quiet: true}); });
    document.addEventListener('keydown', (e) => {
        if (state.view !== 'detail' || $('pb-bar').hidden || e.target.closest('input, select, textarea, button')) return;
        if (e.key === ' ') { e.preventDefault(); if (pb.playing) pbStop(); else pbPlay(); }
        else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); pbSet(pb.t + (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 60 : 10)); }
    });
}

// ---------------------------------------------------------------- trends
const scatterLine = (label, pts, col, extra = {}) => Object.assign({label, data: pts, borderColor: col, backgroundColor: col, pointRadius: 3, showLine: true, borderWidth: 1.3, tension: .2}, extra);
// Date axes: the labels are ISO days, one per point. Instead of letting Chart.js label whichever
// days it skips to (the 13th, the 17th...), mark where each month starts - a short month name
// and a gridline - with the year on January and on the first mark. Long spans thin out to
// quarters, then years. The tooltip still shows the exact day.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Marks are worked out for the visible stretch (lo..hi), so a zoomed chart gets finer ones.
const monthMarkCache = new WeakMap();
function monthMarks(labels, lo = 0, hi = labels.length - 1) {
    const cache = monthMarkCache.get(labels) || new Map(), key = `${lo}:${hi}`;
    monthMarkCache.set(labels, cache);
    if (cache.has(key)) return cache.get(key);
    const starts = []; let prev = null;
    labels.slice(lo, hi + 1).forEach((l, k) => { const m = String(l).slice(0, 7); if (/^\d{4}-\d{2}$/.test(m) && m !== prev) { starts.push([lo + k, m]); prev = m; } });
    // The first point is rarely the 1st of its month; marking it would put "Oct" on 10 October.
    if (starts.length > 1 && starts[0][0] === lo && String(labels[lo]).slice(8, 10) > '07') starts.shift();
    let marks = null;
    if (starts.length >= 2) {
        const step = starts.length <= 15 ? 1 : starts.length <= 40 ? 3 : 12;
        marks = new Map();
        for (const [i, m] of starts) {
            const year = m.slice(0, 4), mon = +m.slice(5, 7);
            if ((mon - 1) % step) continue;
            marks.set(i, step === 12 ? year : (mon === 1 || !marks.size) ? [MONTHS[mon - 1], year] : MONTHS[mon - 1]);
        }
    }
    cache.set(key, marks);
    return marks;
}
// A tick whose label callback returns null is dropped along with its gridline, so every tick
// left standing is a month start: its gridline marks the boundary, drawn stronger than the
// horizontal grid, and the name sits just right of it, inside the month it names.
// `bars`: for bar charts the line goes between bars (before the month's first bar) and the
// name is centred under that bar - otherwise a monthly chart gets a line through every bar.
// An offset gridline sits halfway between its tick and the previous tick LEFT STANDING, so
// with only Januaries left it landed in July and the last half year read as the next year.
// Bar charts therefore keep every tick, with an empty label and an invisible line between marks.
const GRID_COLOR = 'rgba(110,117,133,.55)';
function visibleMarks(scale) {
    const labels = scale.chart.data.labels, lo = Math.max(0, Math.round(scale.min ?? 0));
    const hi = Math.min(labels.length - 1, Math.round(scale.max ?? labels.length - 1));
    return {labels, lo, hi, marks: monthMarks(labels, lo, hi)};
}
const timeAxis = (extra = {}, {bars = false} = {}) => Object.assign({type: 'category',
    // `value` is the label's index in the data; `index` only counts the ticks shown, which is not
    // the same once the chart is zoomed.
    ticks: {autoSkip: false, maxRotation: 0, align: bars ? 'center' : 'start', padding: 4, callback(value) {
        const {labels, lo, hi, marks} = visibleMarks(this), none = bars ? '' : null;
        if (marks) return marks.get(value) ?? none;
        // Under two months in view: plain days, thinned to about eight.
        const every = Math.max(1, Math.ceil((hi - lo + 1) / 8));
        return value % every ? none : String(labels[value]).slice(5, 10);
    }},
    grid: {color: bars ? (ctx) => { const tick = ctx.tick, {marks} = visibleMarks(ctx.scale);
        return tick && (marks ? marks.has(tick.value) : tick.label) ? GRID_COLOR : 'transparent'; } : GRID_COLOR,
           lineWidth: 1, tickLength: 8, offset: bars}}, extra);
async function loadTrends() {
    const q = query(), rq = range().toString(), sportOnly = $('flt-sport').value ? `sport=${$('flt-sport').value}&` : '';
    const [vo2, vol, pc, best, te, swim, strength, body] = await Promise.all([api('/api/trends/vo2max?' + q), api(`/api/trends/volume?bucket=${$('tr-volume-bucket').value}&` + q),
        api('/api/trends/power-curve?' + sportOnly + rq), api('/api/trends/best-efforts?' + rq), api('/api/trends/training-effect?' + q), api('/api/trends/swim?' + rq), api('/api/trends/strength?' + rq), api('/api/body')]);
    const sports = [...new Set(vo2.points.map((p) => p.sport))], days = [...new Set(vo2.points.map((p) => fmt.day(p.at)))].sort();
    const vo2Days = [...new Set(days.concat((vo2.garmin || []).map((g) => g.day)))].sort();
    const vo2Sets = sports.map((sp, i) => scatterLine(fmt.sport(sp) + ' (watch)', vo2Days.map((d) => {
        const p = vo2.points.filter((x) => x.sport === sp && fmt.day(x.at) === d).pop(); return p ? p.vo2max : null; }), color(sp, i), {spanGaps: true}));
    // Garmin's own smoothed figure, dashed, for comparison with the per-activity readings.
    [['run', 'running'], ['bike', 'cycling']].forEach(([key, sp]) => {
        const pts = (vo2.garmin || []).filter((g) => g[key] != null);
        if (pts.length) vo2Sets.push(scatterLine(`${fmt.sport(sp)} (Garmin)`, vo2Days.map((d) => {
            const p = pts.filter((g) => g.day === d).pop(); return p ? p[key] : null; }),
            color(sp), {spanGaps: true, borderDash: [4, 3], pointRadius: 0}));
    });
    const vo2Ids = sports.map((sp) => vo2Days.map((d) => { const p = vo2.points.filter((x) => x.sport === sp && fmt.day(x.at) === d).pop(); return p ? p.id : null; }));
    chart('tr-vo2-chart', {type: 'line', data: {labels: vo2Days, datasets: vo2Sets}, options: {scales: {x: timeAxis()}},
        activityAt: (ds, i) => (vo2Ids[ds] ? vo2Ids[ds][i] : null)});
    state.trVolume = vol; volumeChart('tr-volume-chart', vol, $('tr-volume-metric').value);
    const windows = pc.all_time.map((p) => p.window);
    chart('tr-power-chart', {type: 'line', data: {labels: windows.map((w) => fmt.window('power', w)), datasets: [scatterLine('all time', pc.all_time.map((p) => p.value), '#7d4cdb'),
        scatterLine('selected range', windows.map((w) => (pc.range.find((p) => p.window === w) || {}).value ?? null), '#e4572e', {borderDash: [4, 3]})]}, options: {scales: {y: {title: {display: true, text: 'W'}}}},
        activityAt: (ds, i) => (ds === 0 ? pc.all_time[i].session_id : ds === 1 ? (pc.range.find((p) => p.window === windows[i]) || {}).session_id ?? null : null)});
    table('tr-best-table', [{label: 'Distance', get: (b) => fmt.window('pace', b.window)}, {label: 'Best ever', num: 1, get: (b) => fmt.dur(b.value)}, {label: 'Pace', num: 1, get: (b) => fmt.speed(b.window / b.value, 'running')}, {label: 'On', get: (b) => fmt.day(b.at)},
        {label: 'In range', num: 1, get: (b) => { const r = best.range.find((x) => x.window === b.window); return r ? fmt.dur(r.value) : ''; }}], best.all_time, (b) => go('detail', b.session_id));
    const prSel = $('tr-pr-kind'); if (!prSel.options.length) prSel.innerHTML = [['power', 1200], ['power', 300], ['power', 60], ['pace', 5000], ['pace', 10000], ['pace', 1000]].map(([k, w]) => `<option value="${k}:${w}">${k === 'power' ? 'power ' : 'run '}${fmt.window(k, w)}</option>`).join('');
    loadRecordProgression(); loadEfficiency(); loadEconomy(); loadCost();
    const teSports = [...new Set(te.points.map((p) => p.sport))], teBy = teSports.map((sp) => te.points.filter((p) => p.sport === sp));
    chart('tr-te-chart', {type: 'scatter', data: {datasets: teSports.map((sp, i) => ({label: fmt.sport(sp), backgroundColor: color(sp, i), data: teBy[i].map((p) => ({x: p.aerobic, y: p.anaerobic || 0}))}))},
        options: {interaction: {mode: 'nearest'}, scales: {x: {min: 0, max: 5, title: {display: true, text: 'aerobic'}}, y: {min: 0, max: 5, title: {display: true, text: 'anaerobic'}}}},
        activityAt: (ds, i) => (teBy[ds] && teBy[ds][i] ? teBy[ds][i].id : null)});
    chart('tr-swim-chart', {type: 'line', data: {labels: swim.points.map((p) => fmt.day(p.at)), datasets: [scatterLine('s / 100 m', swim.points.map((p) => p.pace_100m_s), '#17a2b8'), scatterLine('SWOLF', swim.points.map((p) => p.swolf), '#e4572e', {yAxisID: 'y1', spanGaps: true})]},
        options: {scales: {x: timeAxis(), y: {reverse: true, title: {display: true, text: 'faster ↑'}}, y1: {position: 'right', grid: {drawOnChartArea: false}}}},
        activityAt: (ds, i) => swim.points[i].id});
    const sdays = [...new Set(Object.values(strength.categories).flat().map((x) => x.day))].sort();
    chart('tr-strength-chart', {type: 'bar', data: {labels: sdays, datasets: Object.entries(strength.categories).map(([cat, rows], i) => ({label: fmt.sport(cat), backgroundColor: `hsl(${i * 47 % 360}, 60%, 50%)`, data: sdays.map((d) => (rows.find((r) => r.day === d) || {}).volume_kg || 0)}))},
        options: {scales: {x: timeAxis({stacked: true}, {bars: true}), y: {stacked: true}}}});
    const daily = body.series.daily; $('tr-recovery-panel').style.display = daily.length ? '' : 'none';
    if (daily.length) { const fit = await api('/api/fitness?' + rq), load = Object.fromEntries(fit.days.map((d, i) => [d, fit.atl[i]])), rows = daily.filter((h) => (!$('flt-from').value || h.day >= $('flt-from').value));
        chart('tr-recovery-chart', {data: {labels: rows.map((h) => h.day), datasets: [{type: 'line', label: 'fatigue (ATL)', data: rows.map((h) => load[h.day] ?? null), borderColor: '#e4572e', pointRadius: 0, yAxisID: 'y1', spanGaps: true},
            {type: 'line', label: 'HRV (ms)', data: rows.map((h) => h.hrv_avg), borderColor: '#1a8a4a', pointRadius: 0, spanGaps: true}, {type: 'line', label: 'resting HR', data: rows.map((h) => h.resting_hr), borderColor: '#c0392b', pointRadius: 0, spanGaps: true},
            {type: 'bar', label: 'sleep score', data: rows.map((h) => h.sleep_score), backgroundColor: 'rgba(11,107,203,.18)'}]}, options: {scales: {x: timeAxis(), y1: {position: 'right', grid: {drawOnChartArea: false}}}}}); }
}
async function loadRecordProgression() { const [kind, w] = $('tr-pr-kind').value.split(':'); const d = await api(`/api/trends/records?kind=${kind}&window=${w}` + (kind === 'pace' ? '&sport=running' : '&sport=cycling'));
    chart('tr-pr-chart', {type: 'line', data: {labels: d.progression.map((p) => fmt.day(p.at)), datasets: [{label: kind === 'power' ? 'W' : 'seconds', data: d.progression.map((p) => p.value), stepped: true, borderColor: '#d98e04', pointRadius: 4}]}, options: {scales: {y: {reverse: kind === 'pace'}}, plugins: {legend: {display: false}}},
        activityAt: (ds, i) => d.progression[i].session_id}); }
async function loadEfficiency() { const d = await api(`/api/trends/efficiency?sport=${$('tr-eff-sport').value}&` + range());
    chart('tr-eff-chart', {type: 'line', data: {labels: d.points.map((p) => fmt.day(p.at)), datasets: [scatterLine('efficiency', d.points.map((p) => p.efficiency), '#0b6bcb'), scatterLine('decoupling %', d.points.map((p) => p.decoupling), '#e4572e', {yAxisID: 'y1', showLine: false})]},
        options: {scales: {x: timeAxis(), y1: {position: 'right', grid: {drawOnChartArea: false}}}}, activityAt: (ds, i) => d.points[i].id}); }
async function loadCost() {
    const sport = $('tr-cost-sport').value, run = sport === 'running', noun = run ? 'run' : 'ride';
    const d = await api(`/api/trends/cost?sport=${sport}&` + range()), pts = d.points, r = d.reference;
    $('tr-cost-ref').textContent = r.ftp && r.max_hr
        ? `Scored against today's ${run ? 'running-power ' : ''}FTP ${r.ftp} W and threshold heart rate ${r.threshold_hr} bpm (max ${r.max_hr}, resting ${r.resting_hr}).`
        : `Needs an FTP from a ${noun} file${run ? '' : ' or Settings'} and a max heart rate (watch profile or Settings).`;
    chart('tr-cost-chart', {type: 'line', data: {labels: pts.map((p) => fmt.day(p.at)), datasets: [
        scatterLine(`steady ${noun} (%)`, pts.map((p) => (p.steady ? p.ratio : null)), '#0b6bcb', {showLine: false}),
        scatterLine(`other ${noun}`, pts.map((p) => (p.steady ? null : p.ratio)), '#8a93a6', {showLine: false, backgroundColor: 'transparent'}),
        scatterLine(`median of ${d.rolling_days} days`, pts.map((p) => p.rolling ?? null), '#08457e', {pointRadius: 0, borderWidth: 2.2, spanGaps: true})]},
        options: {scales: {x: timeAxis(), y: {title: {display: true, text: '% of expected'}}},
            plugins: {tooltip: {callbacks: {footer: (items) => { const p = pts[items[0].dataIndex];
                return [`${p.name ? p.name + ' · ' : ''}${p.minutes} min · NP ${p.np} W · ${p.avg_hr} bpm`,
                    `load ${fmt.num(p.measured)} measured / ${fmt.num(p.expected)} expected${p.why ? ' · not steady: ' + p.why : ''}`]; }}}}},
        activityAt: (ds, i) => pts[i].id});
}
async function loadEconomy() {
    const d = await api('/api/trends/economy?' + range()), pts = d.points, ft = statute();
    const per = (v) => (v == null ? null : ft ? +(v * 3.28084).toFixed(2) : v), unit = ft ? 'ft/beat' : 'm/beat';
    const pace = (p) => (ft ? `${fmt.dur(p.pace_s_per_km * 1.609344)}/mi` : `${fmt.dur(p.pace_s_per_km)}/km`);
    chart('tr-econ-chart', {type: 'line', data: {labels: pts.map((p) => fmt.day(p.at)), datasets: [
        scatterLine(`outdoor run (${unit})`, pts.map((p) => (p.treadmill ? null : per(p.m_per_beat))), '#0b6bcb', {showLine: false}),
        scatterLine('treadmill', pts.map((p) => (p.treadmill ? per(p.m_per_beat) : null)), '#8a93a6', {showLine: false, backgroundColor: 'transparent'}),
        scatterLine(`average of last ${d.rolling_runs}`, pts.map((p) => per(p.rolling)), '#08457e', {pointRadius: 0, borderWidth: 2.2, spanGaps: true}),
        scatterLine('watch VO2 max', pts.map((p) => p.vo2max), '#e4572e', {yAxisID: 'y1', showLine: false, pointStyle: 'rectRot'})]},
        options: {scales: {x: timeAxis(), y: {title: {display: true, text: unit}}, y1: {position: 'right', grid: {drawOnChartArea: false}, title: {display: true, text: 'VO2 max'}}},
            plugins: {tooltip: {callbacks: {footer: (items) => { const p = pts[items[0].dataIndex]; return `${pace(p)} · ${p.avg_hr} bpm · ${p.minutes} min${p.treadmill ? ' · treadmill' : ''}`; }}}}},
        activityAt: (ds, i) => pts[i].id});
}

// ---------------------------------------------------------------- body, gear
async function loadBody() {
    const b = await api('/api/body'), s = b.series, l = b.latest, daily = s.daily;
    const over = state.settings.zones, maxHr = over.max_hr || l.max_hr, ftp = over.ftp || l.ftp;
    $('body-tiles').innerHTML = [tile('Weight', fmt.weight(l.weight_kg)), tile('Resting HR', l.resting_hr, 'bpm'), tile('Max HR', maxHr, over.max_hr ? 'your override' : 'from watch'), tile('Threshold HR', over.threshold_hr || l.threshold_hr),
        tile('FTP', ftp ? `${ftp} W` : '', over.ftp ? 'your override' : 'from watch'), tile('W/kg', ftp && l.weight_kg ? (ftp / l.weight_kg).toFixed(2) : '')].join('');
    const line = (id, sets) => { const days = [...new Set(sets.flatMap((x) => x.pts.map((p) => fmt.day(p.at || p.day))))].sort();
        chart(id, {type: 'line', data: {labels: days, datasets: sets.map((x) => Object.assign({label: x.label, borderColor: x.col, backgroundColor: x.col, pointRadius: 2, stepped: x.stepped, spanGaps: true, borderWidth: 1.4,
            data: days.map((d) => { const p = x.pts.filter((q) => fmt.day(q.at || q.day) === d).pop(); return p ? p.value : null; })}, x.extra || {}))}, options: {scales: {x: timeAxis(), y1: {display: sets.some((x) => x.extra), position: 'right', grid: {drawOnChartArea: false}}}}}); };
    const dailyPts = (k) => daily.filter((h) => h[k] != null).map((h) => ({day: h.day, value: h[k]}));
    const w = (pts) => pts.map((p) => ({...p, value: statute() ? +(p.value * 2.20462).toFixed(1) : p.value}));
    line('body-weight-chart', [{label: 'from activities', pts: w(s.weight_kg), col: '#0b6bcb', stepped: true}, {label: 'weigh-ins', pts: w(dailyPts('weight_kg')), col: '#2a9d8f'}]);
    line('body-rhr-chart', [{label: 'watch profile', pts: s.resting_hr, col: '#c0392b', stepped: true}, {label: 'daily', pts: dailyPts('resting_hr'), col: '#e9967a'}]);
    line('body-ftp-chart', [{label: 'FTP (W)', pts: s.ftp, col: '#7d4cdb', stepped: true}, {label: 'W/kg', pts: s.w_per_kg, col: '#d98e04', stepped: true, extra: {yAxisID: 'y1'}}]);
    line('body-hr-chart', [{label: 'max HR', pts: s.max_hr, col: '#c0392b', stepped: true}, {label: 'threshold HR', pts: s.threshold_hr, col: '#d98e04', stepped: true}]);
    const hrB = [.5, .6, .7, .8, .9, 1.0], pB = [0, .55, .75, .9, 1.05, 1.2, 1.5];
    table('body-hr-zones', [{label: 'HR zone', get: (z) => `Z${z.n}`}, {label: 'bpm', get: (z) => z.r}], maxHr ? hrB.slice(0, 5).map((lo, i) => ({n: i + 1, r: `${Math.round(lo * maxHr)} – ${Math.round(hrB[i + 1] * maxHr)}`})) : []);
    table('body-power-zones', [{label: 'Power zone', get: (z) => `Z${z.n}`}, {label: 'W', get: (z) => z.r}], ftp ? pB.map((lo, i) => ({n: i + 1, r: i < 6 ? `${Math.round(lo * ftp)} – ${Math.round(pB[i + 1] * ftp)}` : `> ${Math.round(lo * ftp)}`})) : []);
}
async function loadGear() { const g = await api('/api/gear');
    table('gear-table', [{label: 'Device', html: (d) => `<b>${esc(productName(d.manufacturer, d.product) || d.device_type || 'unknown')}</b>${d.is_watch ? ' <span class="tag">recorder</span>' : ''}`}, {label: 'Type', get: (d) => fmt.sport(d.device_type)}, {label: 'Serial', get: (d) => d.serial},
        {label: 'Activities', num: 1, get: (d) => d.activities}, {label: 'First seen', get: (d) => fmt.day(d.first_seen)}, {label: 'Last seen', get: (d) => fmt.day(d.last_seen)},
        {label: 'Firmware', get: (d) => d.firmware.map((f) => f.version).slice(-3).join(' → ')}, {label: 'Battery', html: (d) => d.battery_now ? `<span class="tag ${['low', 'critical'].includes(d.battery_now.status) ? 'bad' : 'good'}">${esc(d.battery_now.status || 'ok')}</span> ${d.battery_now.voltage ? fmt.num(d.battery_now.voltage, 2) + ' V' : ''}` : ''},
        {label: 'Hours used', num: 1, get: (d) => d.operating_time_s ? Math.round(d.operating_time_s / 3600) : ''}], g.devices); }

// ---------------------------------------------------------------- explorer
async function loadExplorer(fileId) {
    const list = await api('/api/explorer/files?q=' + encodeURIComponent($('exp-file-search').value));
    $('exp-file').innerHTML = list.files.map((f) => `<option value="${f.id}">${esc(fmt.day(f.start_time))} ${esc(f.sports.join('+'))} · ${esc(f.name)}</option>`).join('');
    const pick = fileId || state.exp.file || (list.files[0] && list.files[0].id); if (pick) { $('exp-file').value = pick; openExplorerFile(+pick); }
}
async function openExplorerFile(id) {
    state.exp.file = id; state.exp.message = null; $('exp-crc-result').textContent = '';
    const d = await api(`/api/explorer/${id}/messages`); if (!d._ok) return;
    $('exp-header').innerHTML = `${esc(productName(d.file.manufacturer, d.file.product))} · serial ${esc(d.file.serial_number || '–')}<br>FIT protocol ${esc(d.header.protocol_version)}, profile ${esc(d.header.profile_version)} · ${fmt.bytes(d.header.file_size)}` + (d.file.parse_status !== 'ok' ? `<br><span class="tag ${esc(d.file.parse_status)}">${esc(d.file.parse_status)}</span> ${esc(d.file.parse_error)}` : '');
    table('exp-messages', [{label: 'Message', html: (m) => `<span class="${m.unknown ? 'unknown' : ''}">${esc(m.name)}</span>`}, {label: 'Rows', num: 1, get: (m) => m.count}], d.messages, (m) => { state.exp.message = m.name; state.exp.page = 1; loadExplorerRows(); });
    $('exp-rows').innerHTML = ''; $('exp-title').textContent = 'Pick a message type'; $('exp-count').textContent = ''; $('exp-chart-wrap').style.display = 'none';
}
async function loadExplorerRows() {
    const e = state.exp; if (!e.message) return;
    const units = $('exp-standard').checked ? '&units=standard' : '';
    const d = await api(`/api/explorer/${e.file}/messages/${e.message}?page=${e.page}&per_page=100${units}`); if (!d._ok) return;
    $('exp-title').textContent = d.message; $('exp-count').textContent = `${d.total} rows · ${d.fields.length} fields`;
    $('exp-error').innerHTML = d.error ? `<div class="banner">${esc(d.error)}</div>` : '';
    const hide = $('exp-hide-unknown').checked, raw = $('exp-raw').checked;
    const cols = d.fields.map((f, i) => ({f, i})).filter((c) => !(hide && c.f.unknown));
    table('exp-rows', cols.map((c) => ({label: c.f.name + (c.f.units ? ` (${c.f.units})` : '') + (c.f.developer ? ' ◆dev' : '') + (c.f.def_num != null ? ` #${c.f.def_num}` : ''),
        html: (row) => { const v = row.v[c.i], r = row.r[c.i]; const show = (x) => x == null ? '' : typeof x === 'object' ? JSON.stringify(x) : x;
            return `<span class="${c.f.unknown ? 'unknown' : ''}">${esc(show(v))}</span>` + (raw && JSON.stringify(r) !== JSON.stringify(v) ? ` <span class="muted">[${esc(show(r))}]</span>` : ''); }})),
        d.rows.map((v, i) => ({v, r: d.raw[i]})));
    $('exp-page').textContent = `page ${d.page} of ${Math.max(1, Math.ceil(d.total / d.per_page))}`;
    $('exp-prev').disabled = d.page <= 1; $('exp-next').disabled = d.page * d.per_page >= d.total;
    $('exp-chart-field').innerHTML = '<option value="">Chart a field…</option>' + d.fields.filter((f) => f.numeric).map((f) => `<option>${esc(f.name)}</option>`).join('');
    $('exp-json').href = `/api/explorer/${e.file}/dump/${e.message}.json${units.replace('&', '?')}`; $('exp-csv').href = `/api/explorer/${e.file}/dump/${e.message}.csv${units.replace('&', '?')}`;
}
async function chartExplorerField() { const field = $('exp-chart-field').value; $('exp-chart-wrap').style.display = field ? '' : 'none'; if (!field) return;
    const d = await api(`/api/explorer/${state.exp.file}/series?message=${state.exp.message}&field=${field}`);
    chart('exp-chart', {type: 'line', data: {labels: d.index, datasets: [{label: `${d.field}${d.units ? ` (${d.units})` : ''}`, data: d.values, borderColor: '#0b6bcb', pointRadius: 0, borderWidth: 1.2, spanGaps: true}]}, options: {scales: {x: {ticks: {maxTicksLimit: 10}}}}}); }

// ---------------------------------------------------------------- import + garmin sync
function renderJob(job) { if (!job) return ''; const pct = job.total ? Math.round(job.progress / job.total * 100) : 0, c = job.result && job.result.counts;
    return `<div><b>${esc(job.kind)}</b> <span class="tag ${job.status === 'failed' ? 'bad' : job.status === 'done' ? 'good' : 'warn'}">${esc(job.status)}</span> ${job.total ? `${job.progress}/${job.total}` : ''} <span class="muted">${esc(job.message || '')}</span>` +
        (['queued', 'running'].includes(job.status) ? `<progress max="100" value="${pct}"></progress>` : '') + (c ? `<div>${Object.entries(c).map(([k, v]) => `${esc(k)}: <b>${v}</b>`).join(' · ')}</div>` : '') +
        (job.result && job.result.problems ? job.result.problems.slice(0, 8).map((p) => `<div class="muted">${esc(p.status)} · ${esc(p.name)} · ${esc(p.reason || '')}</div>`).join('') : '') + '</div>'; }
function watchJob(id) { clearInterval(state.poll); const tick = async () => { const d = await api(`/api/jobs/${id}`, {quiet: true}); if (!d._ok) { clearInterval(state.poll); return; }
        $('imp-job').innerHTML = renderJob(d.job); if (['done', 'failed'].includes(d.job.status)) { clearInterval(state.poll); state.poll = null; loadImport(true); loadSports(); } };
    tick(); state.poll = setInterval(tick, 1200); }
async function upload(files) { const form = new FormData(); [...files].forEach((f) => form.append('files', f));
    $('imp-job').innerHTML = `Uploading ${files.length} file(s)…`; const d = await api('/api/import/upload', {method: 'POST', form}); if (d._ok) watchJob(d.job.id); else $('imp-job').innerHTML = ''; }
async function loadImport(keepJob) {
    const [probs, jobs, sync] = await Promise.all([api('/api/import/problems'), api('/api/jobs'), api('/api/sync/status')]);
    table('imp-problems', [{label: 'File', get: (f) => f.name}, {label: 'Activity', get: (f) => fmt.day(f.start_time)}, {label: 'Status', html: (f) => `<span class="tag ${esc(f.status)}">${esc(f.status)}</span>`}, {label: 'Why', get: (f) => f.error},
        {label: '', html: (f) => `<button data-x="${f.id}">Explore</button>`}], probs.files);
    $('imp-problems').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => go('explorer', b.dataset.x)));
    table('imp-jobs', [{label: '#', get: (j) => j.id}, {label: 'Kind', get: (j) => j.kind}, {label: 'Status', html: (j) => `<span class="tag ${j.status === 'failed' ? 'bad' : j.status === 'done' ? 'good' : 'warn'}">${esc(j.status)}</span>`},
        {label: 'Progress', get: (j) => j.total ? `${j.progress}/${j.total}` : ''}, {label: 'Result', get: (j) => j.result ? JSON.stringify(j.result.counts || j.result).slice(0, 120) : j.message}, {label: 'When', get: (j) => fmt.when(j.created_at)}], jobs.jobs);
    const active = jobs.jobs.find((j) => ['queued', 'running'].includes(j.status)); if (active && !state.poll && !keepJob) watchJob(active.id);
    renderSync(sync);
}
function renderSync(s) {
    const c = s.counts, counts = Object.keys(c).length ? Object.entries(c).map(([k, v]) => `${esc(k)}: <b>${v}</b>`).join(' · ') : 'nothing listed yet';
    let html = '';
    if (s.auth === 'ok') html += `<div class="banner good">Connected. Last sync ${s.last_sync_at ? fmt.when(s.last_sync_at) : 'never'} · back-fill ${s.backfill_done ? 'complete' : 'in progress'}${s.health_synced_to ? ` · health to ${s.health_synced_to}` : ''}</div>
        <div class="row"><button class="primary" id="sync-run">Sync now</button><button id="sync-full">Full re-list</button><button id="sync-disconnect" class="danger">Disconnect</button></div>`;
    else { html += s.auth === 'login_required' ? `<div class="banner bad">Garmin needs you to sign in again${s.last_error ? `: <code>${esc(s.last_error)}</code>` : '.'}</div>` : '<div class="banner">Not connected. You can always just upload files or a Garmin export zip instead.</div>';
        if (s.web_connect.allowed) html += `<p class="muted">Connecting means this server keeps an (encrypted) token with full access to your Garmin account until you disconnect. Your password is used once and never stored.</p>
            <label class="field"><span>Garmin email</span><input id="sync-email" autocomplete="off"></label><label class="field"><span>Garmin password</span><input id="sync-password" type="password" autocomplete="off"></label>
            <div id="sync-mfa-wrap" style="display:none"><label class="field"><span>Code from Garmin (MFA)</span><input id="sync-mfa" inputmode="numeric"></label></div><button class="primary" id="sync-connect">Connect Garmin</button>`;
        else html += `<p class="muted">${s.web_connect.reason === 'https_required' ? 'Connecting from the browser is only offered over HTTPS - use the Tailscale address.' : 'Connecting from the browser is switched off for your account - ask the admin to enable it.'}${state.user.role === 'admin' ? ` On the server: <code>${esc(s.cli_hint)}</code>` : ''}</p>`; }
    html += `<p>Activities known from Garmin: ${counts}</p>` + (s.running ? renderJob(s.running) : s.last_job ? renderJob(s.last_job) : '') + '<div id="sync-failed"></div>';
    $('sync-panel').innerHTML = html;
    const on = (id, fn) => { if ($(id)) $(id).addEventListener('click', fn); };
    const run = async (full) => { const d = await api('/api/sync/run', {method: 'POST', json: {full, health: true}}); if (d._ok) watchJob(d.job.id); };
    on('sync-run', () => run(false)); on('sync-full', () => run(true));
    on('sync-disconnect', async () => { if (confirm('Remove the stored Garmin tokens?')) { await api('/api/sync/disconnect', {method: 'POST'}); loadImport(); } });
    on('sync-connect', async () => { const mfa = $('sync-mfa-wrap').style.display !== 'none';
        const d = mfa ? await api('/api/sync/login/mfa', {method: 'POST', json: {code: $('sync-mfa').value}}) : await api('/api/sync/login', {method: 'POST', json: {email: $('sync-email').value, password: $('sync-password').value}});
        $('sync-password').value = ''; if (d.status === 'needs_mfa') { $('sync-mfa-wrap').style.display = ''; toast('Garmin sent you a code.'); } else if (d.status === 'ok') { toast('Garmin connected.'); loadImport(); } });
    if (s.running && !state.poll) watchJob(s.running.id);
    if (c.failed) api('/api/sync/activities?status=failed').then((d) => { $('sync-failed').innerHTML = '<table id="sync-failed-table"></table>';
        table('sync-failed-table', [{label: 'Failed activity', get: (a) => `${fmt.day(a.start_time)} ${a.name || a.activity_id}`}, {label: 'Why', get: (a) => a.error}, {label: '', html: (a) => `<button data-a="${esc(a.activity_id)}">Retry</button>`}], d.activities);
        $('sync-failed').querySelectorAll('button').forEach((b) => b.addEventListener('click', async () => { await api(`/api/sync/activities/${b.dataset.a}/retry`, {method: 'POST'}); loadImport(); })); });
}

// ---------------------------------------------------------------- settings, admin
async function loadSettings() {
    const s = state.settings = await api('/api/settings');
    $('set-name').value = state.user.display_name || state.user.username;
    $('set-units').value = s.units; $('set-week').value = s.week_start; $('set-range').value = s.default_range_days; $('set-load').value = s.load_model;
    $('set-maxhr').value = s.zones.max_hr || ''; $('set-lthr').value = s.zones.threshold_hr || ''; $('set-rhr').value = s.zones.resting_hr || ''; $('set-ftp').value = s.zones.ftp || ''; $('set-wmin').value = s.weight_min_kg || '';
    const d = await api('/api/auth/devices');
    table('set-devices', [{label: 'Browser', get: (t) => (t.device_name || '').slice(0, 60)}, {label: 'Signed in', get: (t) => fmt.when(t.created_at)}, {label: 'Last used', get: (t) => fmt.when(t.last_used_at)}, {label: 'Expires', get: (t) => fmt.day(t.expires_at)},
        {label: '', html: (t) => t.current ? '<span class="tag good">this one</span>' : `<button data-t="${t.id}">Sign out</button>`}], d.devices);
    $('set-devices').querySelectorAll('button').forEach((b) => b.addEventListener('click', async () => { await api(`/api/auth/devices/${b.dataset.t}/revoke`, {method: 'POST'}); loadSettings(); }));
    const {tokens} = await api('/api/auth/api-tokens');
    $('set-tokens-box').style.display = tokens.length ? '' : 'none';
    table('set-tokens', [{label: 'Program', get: (t) => t.name}, {label: 'May read', get: (t) => ({'cycle-routes': 'cycling routes'}[t.scope] || t.scope)}, {label: 'Created', get: (t) => fmt.when(t.created_at)}, {label: 'Last used', get: (t) => t.last_used_at ? fmt.when(t.last_used_at) : 'never'},
        {label: '', html: (t) => `<button data-t="${t.id}">Revoke</button>`}], tokens);
    $('set-tokens').querySelectorAll('button').forEach((b) => b.addEventListener('click', async () => { await api(`/api/auth/api-tokens/${b.dataset.t}/revoke`, {method: 'POST'}); loadSettings(); }));
}
async function loadAdmin() {
    if (!$('view-admin')) return; const [st, users, inv, gs] = await Promise.all([api('/api/admin/status'), api('/api/admin/users'), api('/api/admin/invites'), api('/api/admin/settings')]);
    $('adm-tiles').innerHTML = [tile('Users', st.users), tile('Files', st.files), tile('Sessions', st.sessions), tile('Jobs', `${st.jobs_running} running`, `${st.jobs_queued} queued`), tile('Database', fmt.bytes(st.db_bytes)), tile('Disk free', fmt.bytes(st.disk_free_bytes), `of ${fmt.bytes(st.disk_total_bytes)}`)].join('');
    const post = (u, json) => api(`/api/admin/users/${u.id}`, {method: 'POST', json}).then(loadAdmin);
    table('adm-users', [{label: 'User', html: (u) => `<b>${esc(u.username)}</b> <span class="muted">${esc(u.display_name || '')}</span>`}, {label: 'Role', get: (u) => u.role}, {label: 'Files', num: 1, get: (u) => u.files}, {label: 'Size', num: 1, get: (u) => fmt.bytes(u.bytes)},
        {label: 'Last login', get: (u) => fmt.when(u.last_login_at)}, {label: '', html: (u) => `<button data-u="${u.id}" data-a="active">${u.is_active ? 'Disable' : 'Enable'}</button> <button data-u="${u.id}" data-a="role">${u.role === 'admin' ? 'Make user' : 'Make admin'}</button> <button data-u="${u.id}" data-a="garmin">Garmin web connect: ${u.garmin_web_connect ? 'on' : 'off'}</button>`}], users.users);
    $('adm-users').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => { const u = users.users.find((x) => x.id === +b.dataset.u);
        post(u, b.dataset.a === 'active' ? {is_active: !u.is_active} : b.dataset.a === 'role' ? {role: u.role === 'admin' ? 'user' : 'admin'} : {garmin_web_connect: !u.garmin_web_connect}); }));
    table('adm-invites', [{label: 'For', get: (i) => i.note}, {label: 'State', html: (i) => `<span class="tag ${i.state === 'open' ? 'good' : ''}">${esc(i.state)}</span>`}, {label: 'Expires', get: (i) => fmt.day(i.expires_at)},
        {label: '', html: (i) => i.state === 'open' ? `<button data-i="${i.id}">Revoke</button>` : ''}], inv.invites);
    $('adm-invites').querySelectorAll('button').forEach((b) => b.addEventListener('click', async () => { await api(`/api/admin/invites/${b.dataset.i}/revoke`, {method: 'POST'}); loadAdmin(); }));
    $('adm-base-url').value = gs.public_base_url; $('adm-quota-mb').value = gs.user_quota_mb; $('adm-budget').value = gs.garmin_daily_request_budget; loadEvents();
}
async function loadEvents() { const d = await api('/api/admin/events?prefix=' + encodeURIComponent($('adm-event-prefix').value));
    table('adm-events', [{label: 'Time', get: (e) => fmt.when(e.timestamp)}, {label: 'Event', get: (e) => e.event}, {label: 'Message', get: (e) => e.message}, {label: 'User', get: (e) => e.user_id ?? e.username ?? ''}, {label: 'From', get: (e) => e.tailscale_user || e.ip || ''}], d.events.slice().reverse()); }

async function loadSports() { const d = await api('/api/sports'), cur = $('flt-sport').value;
    $('flt-sport').innerHTML = '<option value="">All sports</option>' + d.sports.map((s) => `<option value="${esc(s.sport)}">${esc(fmt.sport(s.sport))} (${s.count})</option>`).join(''); $('flt-sport').value = cur; }

// ---------------------------------------------------------------- wiring
function wire() {
    initPanels(); initPlayback();
    document.querySelectorAll('#tabs a').forEach((a) => a.addEventListener('click', () => go(a.dataset.view)));
    document.body.addEventListener('click', (ev) => { const a = ev.target.closest('[data-goto]'); if (a) go(a.dataset.goto); });
    ['flt-from', 'flt-to', 'flt-sport'].forEach((id) => $(id).addEventListener('change', () => { if (id !== 'flt-sport') state.rangeNote = ''; showNote(); reload(); }));
    $('flt-back').addEventListener('click', () => shiftRange(-1)); $('flt-fwd').addEventListener('click', () => shiftRange(1));
    $('dash-cal-prev').addEventListener('click', () => drawCalendar(-1)); $('dash-cal-next').addEventListener('click', () => drawCalendar(1));
    document.addEventListener('keydown', (ev) => { const p = document.querySelector('.panel.full'); if (ev.key === 'Escape' && p) fullScreen(p, false); });
    $('flt-presets').addEventListener('click', (ev) => { const b = ev.target.closest('button'); if (!b) return;
        setPreset(b.dataset.days === 'all' ? 'all' : +b.dataset.days); state.rangeNote = ''; showNote(); reload(); });
    $('logout').addEventListener('click', async () => { await api('/api/auth/logout', {method: 'POST'}); location.href = '/login'; });
    $('dash-volume-metric').addEventListener('change', (ev) => volumeChart('dash-volume-chart', state.dashVolume, ev.target.value));
    let t; $('act-search').addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => loadActivities(true), 250); });
    $('act-transitions').addEventListener('change', () => loadActivities(true));
    $('act-excluded').addEventListener('change', () => loadActivities(true)); $('act-more').addEventListener('click', () => { state.act.offset = state.act.rows.length; loadActivities(false); });
    $('det-xaxis').addEventListener('change', drawSeries); $('det-map-color').addEventListener('change', paintTrack);
    $('det-trim').addEventListener('click', () => { const p = $('det-trim-panel');
        p.style.display = ''; if (p.classList.contains('collapsed')) setCollapsed(p, false);
        if (!$('det-trim-body').innerHTML) drawTrim(state.session); p.scrollIntoView({behavior: 'smooth'}); });
    $('det-sport').addEventListener('change', (e) => { const v = e.target.value; if (!v) return;
        const [sport, sub_sport] = v.split('/'), label = e.target.selectedOptions[0].textContent;
        if (confirm(`Change this activity to ${label}? Records, load and trends are recomputed; Restore undoes it.`)) changeSport(sport, sub_sport);
        else e.target.value = ''; });
    $('pb-end').addEventListener('click', async () => {
        const s = state.session.session, at = Math.round(pb.t);
        if (!confirm(`End this activity at ${fmt.dur(pb.t - pb.t0)}? Everything after it is left out of the figures. Nothing is deleted; undo it under Recording length.`)) return;
        pbStop();
        const r = await api(`/api/sessions/${s.id}/trim`, {method: 'POST', json: {end_t: at}});
        if (r._ok) { toast(`Ended at ${fmt.dur(pb.t - pb.t0)}.`); openDetail(r.session_id || s.id); }
    });
    $('det-exclude').addEventListener('click', async () => {
        const s = state.session.session;
        const r = await api(`/api/sessions/${s.id}/exclude`, {method: 'POST', json: {excluded: !s.excluded}});
        if (r._ok) { toast(r.excluded ? 'Left out of analyses.' : 'Counted as training again.'); reload(); }
    });
    $('det-explore').addEventListener('click', () => go('explorer', state.session.file.id));
    $('det-rename').addEventListener('click', async () => { const name = prompt('Activity name', state.session.session.name || ''); if (name != null) { await api(`/api/sessions/${state.session.session.id}/name`, {method: 'POST', json: {name}}); reload(); } });
    $('det-reparse').addEventListener('click', async () => { const d = await api(`/api/files/${state.session.file.id}/reparse`, {method: 'POST'}); toast(`Re-parsed: ${d.parse_status}`); go('activities'); });
    $('det-delete').addEventListener('click', async () => { if (confirm('Delete this file and everything derived from it?')) { await api(`/api/files/${state.session.file.id}/delete`, {method: 'POST'}); go('activities'); } });
    ['tr-volume-bucket'].forEach((id) => $(id).addEventListener('change', loadTrends)); $('tr-volume-metric').addEventListener('change', (ev) => volumeChart('tr-volume-chart', state.trVolume, ev.target.value));
    $('tr-pr-kind').addEventListener('change', loadRecordProgression); $('tr-eff-sport').addEventListener('change', loadEfficiency);
    $('tr-cost-sport').addEventListener('change', loadCost);
    $('exp-file').addEventListener('change', (ev) => openExplorerFile(+ev.target.value)); let t2; $('exp-file-search').addEventListener('input', () => { clearTimeout(t2); t2 = setTimeout(() => loadExplorer(), 250); });
    ['exp-standard', 'exp-raw', 'exp-hide-unknown'].forEach((id) => $(id).addEventListener('change', loadExplorerRows));
    $('exp-prev').addEventListener('click', () => { state.exp.page--; loadExplorerRows(); }); $('exp-next').addEventListener('click', () => { state.exp.page++; loadExplorerRows(); });
    $('exp-chart-field').addEventListener('change', chartExplorerField);
    $('exp-crc').addEventListener('click', async () => { $('exp-crc-result').textContent = 'checking…'; const d = await api(`/api/explorer/${state.exp.file}/messages?crc=1`);
        $('exp-crc-result').innerHTML = d.crc.crc_ok ? '<span class="tag good">CRC ok</span>' : `<span class="tag bad">CRC ${d.crc.crc_ok === false ? 'mismatch' : 'unreadable'}</span> <span class="muted">${esc(d.crc.detail || '')}</span>`; });
    $('exp-search').addEventListener('click', async () => { const d = await api('/api/explorer/search?message=' + encodeURIComponent($('exp-search-name').value.trim())); if (!d._ok) return;
        $('exp-search-result').innerHTML = d.files.length ? d.files.map((f) => `<div><a data-f="${f.id}">${esc(fmt.day(f.start_time))} ${esc(f.name)}</a> <span class="muted">${f.count} rows</span></div>`).join('') : '<span class="muted">In none of your files.</span>';
        $('exp-search-result').querySelectorAll('a').forEach((a) => a.addEventListener('click', () => { $('exp-file').value = a.dataset.f; openExplorerFile(+a.dataset.f); })); });
    const drop = $('imp-drop'); $('imp-browse').addEventListener('click', () => $('imp-files').click()); $('imp-files').addEventListener('change', (ev) => { if (ev.target.files.length) upload(ev.target.files); ev.target.value = ''; });
    ['dragenter', 'dragover'].forEach((e) => drop.addEventListener(e, (ev) => { ev.preventDefault(); drop.classList.add('over'); })); ['dragleave', 'drop'].forEach((e) => drop.addEventListener(e, (ev) => { ev.preventDefault(); drop.classList.remove('over'); }));
    drop.addEventListener('drop', (ev) => { if (ev.dataTransfer.files.length) upload(ev.dataTransfer.files); });
    if ($('imp-scan')) $('imp-scan').addEventListener('click', async () => { const d = await api('/api/import/scan', {method: 'POST', json: {directory: $('imp-scan-dir').value}}); if (d._ok) watchJob(d.job.id); });
    $('imp-reindex').addEventListener('click', async () => { const d = await api('/api/import/reindex', {method: 'POST', json: {force: true}}); if (d._ok) watchJob(d.job.id); });
    const n = (id) => $(id).value === '' ? null : +$(id).value;
    $('set-save').addEventListener('click', async () => { const d = await api('/api/settings', {method: 'POST', json: {units: $('set-units').value, week_start: $('set-week').value, default_range_days: n('set-range') || 365, load_model: $('set-load').value, weight_min_kg: n('set-wmin'),
        zones: {max_hr: n('set-maxhr'), threshold_hr: n('set-lthr'), resting_hr: n('set-rhr'), ftp: n('set-ftp')}}}); if (d._ok) { state.settings = d; toast('Saved. Re-index under Import to apply new zones to past activities.'); } });
    $('set-name-save').addEventListener('click', async () => {
        const d = await api('/api/account/profile', {method: 'POST', json: {display_name: $('set-name').value}});
        if (!d._ok) return;
        state.user = d.user; $('who-name').textContent = d.user.display_name; $('set-name').value = d.user.display_name;
        Object.values(state.charts).forEach((c) => c && c.draw());     // the corner name too
        toast('Name saved.'); });
    $('set-pw-save').addEventListener('click', async () => { const d = await api('/api/auth/password', {method: 'POST', json: {old_password: $('set-pw-old').value, new_password: $('set-pw-new').value}});
        if (d._ok) { state.csrf = d.csrf; $('set-pw-old').value = $('set-pw-new').value = ''; toast('Password changed.'); loadSettings(); } });
    $('set-logout-all').addEventListener('click', async () => { await api('/api/auth/logout-all', {method: 'POST'}); location.href = '/login'; });
    $('set-delete').addEventListener('click', async () => { if (!confirm('This permanently deletes your account, every file and all derived data. Continue?')) return;
        const d = await api('/api/account/delete', {method: 'POST', json: {password: $('set-del-pw').value}}); if (d._ok) location.href = '/login'; });
    if ($('adm-invite')) { $('adm-invite').addEventListener('click', async () => { const d = await api('/api/admin/invites', {method: 'POST', json: {note: $('adm-invite-note').value}});
            if (d._ok) { $('adm-invite-url').innerHTML = `<div class="banner good">Send this link (shown once, valid 7 days):<br><code>${esc(d.url)}</code></div>`; loadAdmin(); } });
        $('adm-save').addEventListener('click', async () => { const d = await api('/api/admin/settings', {method: 'POST', json: {public_base_url: $('adm-base-url').value.trim(), user_quota_mb: +$('adm-quota-mb').value, garmin_daily_request_budget: +$('adm-budget').value}}); if (d._ok) toast('Saved.'); });
        $('adm-event-prefix').addEventListener('change', loadEvents); }
    window.addEventListener('hashchange', route);
}

(async function start() {
    state.settings = await api('/api/settings');
    await initialRange();
    wire(); await loadSports();
    if (!location.hash) { let last = null; try { last = localStorage.getItem('fitmon.view'); } catch (e) { /* ignore */ } if (last && last !== 'detail' && VIEWS[last]) location.hash = '#' + last; }
    route();
    initHeaderSync();
})();
})();
