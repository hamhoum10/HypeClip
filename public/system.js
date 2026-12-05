// The System tab: what the PC is doing, refreshed every few seconds while open.
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const EVERY_MS = 3000;
const KEEP = 60; // points in each little chart (3 minutes)
const hist = { cpu: [], ram: [], gpu: [], gpuTemp: [] };
let timer = null, on = false, busy = false, sortBy = localStorage.sysSort || 'cpu', last = null;

const gb = (b) => (b >= 1e12 ? (b / 1e12).toFixed(2) + ' TB' : b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : Math.round(b / 1e6) + ' MB');
const pct = (x) => (x == null ? '–' : (x < 10 ? x.toFixed(1) : Math.round(x)) + '%');
const heat = (t) => (t == null ? '' : t >= 85 ? 'hot' : t >= 70 ? 'warm' : 'cool');
const fill = (p) => (p >= 90 ? 'hot' : p >= 75 ? 'warm' : 'cool');
function since(s) {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}
const push = (k, v) => { if (v == null) return; hist[k].push(v); if (hist[k].length > KEEP) hist[k].shift(); };

function spark(values, max = 100) {
  if (values.length < 2) return '<svg class="spark" viewBox="0 0 100 30" preserveAspectRatio="none"></svg>';
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * 100},${30 - Math.min(1, v / max) * 28 - 1}`).join(' ');
  return `<svg class="spark" viewBox="0 0 100 30" preserveAspectRatio="none"><polygon points="0,30 ${pts} 100,30" /><polyline points="${pts}" /></svg>`;
}
const bar = (p, cls = fill(p)) => `<div class="sys-bar"><i class="${cls}" style="width:${Math.max(0, Math.min(100, p))}%"></i></div>`;

function tile({ icon, title, big, cls = '', lines, chart }) {
  return `<div class="sys-tile">
    <div class="sys-tile-top"><span class="sys-ico">${icon}</span><span class="sys-title">${esc(title)}</span></div>
    <div class="sys-big ${cls}">${big}</div>
    ${lines.map((l) => `<div class="sys-line">${l}</div>`).join('')}
    ${chart || ''}
  </div>`;
}

function cpuTemp(d) {
  const cpu = d.sensors.filter((s) => /cpu/i.test(s.type) || /cpu|core|tctl|tdie|package/i.test(s.name) && !/gpu/i.test(s.type));
  const pick = cpu.find((s) => /tctl|tdie|package|cpu \(tctl|core \(tctl/i.test(s.name)) || cpu[0];
  return pick ? pick.value : null;
}

function render(d) {
  last = d;
  const ramUsed = d.ram.total - d.ram.free, ramPct = (ramUsed / d.ram.total) * 100;
  const g = d.gpus[0];
  const ct = cpuTemp(d);
  push('cpu', d.cpu.load); push('ram', ramPct);
  if (g) { push('gpu', g.load); push('gpuTemp', g.temp); }

  $('#sysInfo').textContent = `${d.host} · on for ${since(d.uptime)}`;
  const tiles = [
    tile({
      icon: '⚙', title: 'CPU', big: pct(d.cpu.load), cls: fill(d.cpu.load ?? 0),
      lines: [esc(d.cpu.name), `${d.cpu.cores} threads${ct != null ? ` · <b class="${heat(ct)}">${Math.round(ct)}°C</b>` : ''}`],
      chart: spark(hist.cpu),
    }),
    tile({
      icon: '▥', title: 'RAM', big: pct(ramPct), cls: fill(ramPct),
      lines: [`${gb(ramUsed)} used of ${gb(d.ram.total)}`, `<b class="cool">${gb(d.ram.free)} free</b>`],
      chart: spark(hist.ram),
    }),
  ];
  for (const [i, x] of d.gpus.entries()) {
    tiles.push(tile({
      icon: '▣', title: d.gpus.length > 1 ? `GPU ${i + 1}` : 'GPU', big: x.temp != null ? `${x.temp}°C` : pct(x.load), cls: heat(x.temp),
      lines: [esc(x.name), `${pct(x.load)} busy · ${gb(x.memUsed)} / ${gb(x.memTotal)} VRAM${x.fan != null ? ` · fan ${x.fan}%` : ''}${x.power != null ? ` · ${Math.round(x.power)} W` : ''}`],
      chart: i === 0 ? spark(hist.gpuTemp, 100) : '',
    }));
  }
  $('#sysTiles').innerHTML = tiles.join('');

  // Temperatures
  const temps = [];
  for (const x of d.gpus) if (x.temp != null) temps.push({ hw: x.name, name: 'GPU', value: x.temp });
  for (const s of d.sensors) if (!(d.gpus.length && /gpu/i.test(s.type) && /core|gpu$/i.test(s.name))) temps.push(s);
  for (const k of d.disks) if (k.temp) temps.push({ hw: k.model || k.drive, name: `Disk ${k.drive}`, value: k.temp });
  const groups = new Map();
  for (const t of temps) { if (!groups.has(t.hw)) groups.set(t.hw, []); groups.get(t.hw).push(t); }
  let th = [...groups].map(([hw, list]) => `<div class="sys-temp-hw">${esc(hw || 'Sensors')}</div>` +
    list.map((t) => `<div class="sys-temp"><span>${esc(t.name)}</span>${bar(t.value, heat(t.value))}<b class="${heat(t.value)}">${Math.round(t.value)}°C</b></div>`).join('')).join('');
  if (ct == null) {
    th += `<p class="hint">CPU and disk temperatures: Windows doesn't share them. Run <a href="https://github.com/LibreHardwareMonitor/LibreHardwareMonitor" target="_blank" rel="noopener">LibreHardwareMonitor</a> as administrator and turn on <i>Options → Remote Web Server → Run</i>; HypeClip then shows them here.</p>`;
  }
  $('#sysTemps').innerHTML = th || '<p class="hint">No temperature sensors found.</p>';

  // Disks
  $('#sysDisks').innerHTML = d.disks.map((k) => {
    const used = k.size - k.free, p = (used / k.size) * 100;
    const kind = [k.media, k.bus].filter(Boolean).join(' · ');
    const health = k.health && k.health !== 'Healthy' ? ` <b class="hot">${esc(k.health)}</b>` : '';
    return `<div class="sys-disk">
      <div class="sys-disk-top"><b>${esc(k.drive)}</b> <span>${esc(k.label)}</span><span class="muted">${esc(k.model || '')}${kind ? ` (${esc(kind)})` : ''}</span>${health}</div>
      ${bar(p)}
      <div class="sys-disk-num"><span class="${fill(p)}">${gb(k.free)} free</span><span class="muted">${gb(used)} used of ${gb(k.size)}${k.temp ? ` · ${k.temp}°C` : ''}</span></div>
    </div>`;
  }).join('') || '<p class="hint">No disks found.</p>';

  renderProcs();
}

function renderProcs() {
  if (!last) return;
  const list = [...last.programs].sort((a, b) => b[sortBy] - a[sortBy] || b.mem - a.mem).slice(0, 12);
  const maxCpu = Math.max(1, ...list.map((p) => p.cpu));
  const maxMem = Math.max(1, ...list.map((p) => p.mem));
  $('#sysProcs').innerHTML = list.map((p) => `<tr>
    <td><span class="sys-pname">${esc(p.name)}</span>${p.count > 1 ? ` <span class="muted">×${p.count}</span>` : ''}</td>
    <td class="num">${sortBy === 'cpu' ? bar((p.cpu / maxCpu) * 100, 'blue') : ''}${pct(p.cpu)}</td>
    <td class="num">${sortBy === 'mem' ? bar((p.mem / maxMem) * 100, 'blue') : ''}${gb(p.mem)}</td>
  </tr>`).join('');
}

document.querySelectorAll('#sysSort button').forEach((b) => {
  b.classList.toggle('on', b.dataset.sort === sortBy);
  b.addEventListener('click', () => {
    sortBy = localStorage.sysSort = b.dataset.sort;
    document.querySelectorAll('#sysSort button').forEach((x) => x.classList.toggle('on', x === b));
    renderProcs();
  });
});

async function tick() {
  if (!on || busy || document.hidden) return;
  busy = true;
  try {
    const res = await fetch('/api/system');
    if (res.status === 401) { location.replace('/login.html'); return; }
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || 'Could not read the PC');
    $('#sysErr').hidden = true;
    render(d);
  } catch (e) {
    $('#sysErr').hidden = false;
    $('#sysErr').textContent = e.message;
  } finally { busy = false; }
}

// Read the PC only while the tab is open and the page is visible.
export function sysWatch(open) {
  on = open;
  clearInterval(timer);
  timer = null;
  if (on) { tick(); timer = setInterval(tick, EVERY_MS); }
}
document.addEventListener('visibilitychange', () => { if (on && !document.hidden) tick(); });
