// What the PC is doing: CPU, RAM, GPU, disks, temperatures and the programs
// using the most. Read only while someone has the System tab open.
//
// Temperatures: Windows itself only reports some of them. The GPU comes from
// nvidia-smi (NVIDIA drivers). CPU, motherboard and disk temperatures need
// LibreHardwareMonitor (or OpenHardwareMonitor) running; HypeClip reads its sensors.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

const exec = (cmd, args, timeout = 15000) => new Promise((resolve, reject) => {
  execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 20 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(out)));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ps = (script) => exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
  `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ErrorActionPreference='SilentlyContinue'; ${script}`]).then((o) => JSON.parse(o || 'null'));
const arr = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);

// ---------- CPU load (all cores) ----------
let lastCpu = null;
function cpuLoad() {
  const now = os.cpus().map((c) => c.times);
  const prev = lastCpu;
  lastCpu = now;
  if (!prev) return null;
  let busy = 0, total = 0;
  now.forEach((t, i) => {
    const p = prev[i];
    const all = (k) => t[k] - p[k];
    const sum = all('user') + all('nice') + all('sys') + all('irq') + all('idle');
    busy += sum - all('idle');
    total += sum;
  });
  return total > 0 ? Math.round((busy / total) * 1000) / 10 : null;
}

// ---------- programs ----------
// CPU seconds per process; CPU % = how much that grew since the last look.
let lastProcs = null;
async function readProcs() {
  if (process.platform === 'win32') {
    const list = await ps('Get-Process | Select-Object Id, ProcessName, CPU, WorkingSet64 | ConvertTo-Json -Compress');
    return arr(list).filter((p) => p.Id > 4).map((p) => ({ id: p.Id, name: p.ProcessName, cpu: p.CPU || 0, mem: p.WorkingSet64 || 0 }));
  }
  const out = await exec('ps', ['-Ao', 'pid=,time=,rss=,comm=']);
  return out.trim().split('\n').map((l) => {
    const [, id, time, rss, name] = /^\s*(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/.exec(l) || [];
    if (!id) return null;
    const [d, hms] = time.includes('-') ? time.split('-') : [0, time];
    const secs = Number(d) * 86400 + hms.split(':').reduce((a, x) => a * 60 + Number(x), 0);
    return { id: Number(id), name: name.split('/').pop(), cpu: secs, mem: Number(rss) * 1024 };
  }).filter(Boolean);
}
function programs(now, at) {
  const prev = lastProcs;
  lastProcs = { at, byId: new Map(now.map((p) => [p.id, p])) };
  const secs = prev ? (at - prev.at) / 1000 : 0;
  const cores = os.cpus().length;
  const groups = new Map();
  for (const p of now) {
    const before = prev?.byId.get(p.id);
    const used = before ? Math.max(0, p.cpu - before.cpu) : 0;
    const g = groups.get(p.name) || { name: p.name, count: 0, cpu: 0, mem: 0 };
    g.count++;
    g.cpu += secs > 0 ? (used / secs / cores) * 100 : 0;
    g.mem += p.mem;
    groups.set(p.name, g);
  }
  return [...groups.values()].map((g) => ({ ...g, cpu: Math.round(g.cpu * 10) / 10 }));
}

// ---------- GPU (NVIDIA) ----------
async function gpus() {
  try {
    const out = await exec('nvidia-smi', ['--query-gpu=name,temperature.gpu,utilization.gpu,memory.used,memory.total,fan.speed,power.draw', '--format=csv,noheader,nounits'], 5000);
    const n = (x) => (Number.isFinite(Number(x)) && x.trim() !== '' ? Number(x) : null);
    return out.trim().split('\n').filter(Boolean).map((l) => {
      const [name, temp, load, memUsed, memTotal, fan, power] = l.split(',').map((s) => s.trim());
      return { name, temp: n(temp), load: n(load), memUsed: n(memUsed) * 1048576, memTotal: n(memTotal) * 1048576, fan: n(fan), power: n(power) };
    });
  } catch { return []; }
}

// ---------- temperature sensors (LibreHardwareMonitor / OpenHardwareMonitor / ACPI) ----------
// LibreHardwareMonitor's "Remote web server" (Options → Remote Web Server → Run), port 8085.
async function webSensors() {
  const res = await fetch(`http://127.0.0.1:${process.env.LHM_PORT || 8085}/data.json`, { signal: AbortSignal.timeout(1500) });
  const list = [];
  const walk = (node, hw) => {
    for (const c of node.Children || []) {
      if (c.Text === 'Temperatures') {
        for (const s of c.Children || []) {
          const value = parseFloat(String(s.Value).replace(',', '.'));
          if (Number.isFinite(value)) list.push({ name: s.Text, hw, type: /cpu|ryzen|intel|core/i.test(hw) ? 'cpu' : /gpu|nvidia|radeon|geforce/i.test(hw) ? 'gpu' : /ssd|hdd|nvme|disk|wdc|samsung|crucial|kingston/i.test(hw) ? 'storage' : 'other', value });
        }
      } else walk(c, c.Children?.some((x) => x.Text === 'Temperatures') ? c.Text : hw);
    }
  };
  walk(await res.json(), '');
  return list;
}

async function sensors() {
  if (process.platform !== 'win32') return { list: [], source: null };
  try { const list = await webSensors(); if (list.length) return { list, source: 'LibreHardwareMonitor' }; } catch { /* not running */ }
  const r = await ps(`
    $out = @{ list = @(); source = $null }
    foreach ($ns in 'root/LibreHardwareMonitor','root/OpenHardwareMonitor') {
      $s = Get-CimInstance -Namespace $ns -ClassName Sensor -Filter "SensorType='Temperature'"
      if ($s) {
        $hw = @{}; Get-CimInstance -Namespace $ns -ClassName Hardware | ForEach-Object { $hw[$_.Identifier] = $_.Name }
        $out.list = @($s | ForEach-Object { @{ name = $_.Name; hw = $hw[$_.Parent]; type = ($_.Parent -split '/')[1]; value = $_.Value } })
        $out.source = ($ns -split '/')[1]; break
      }
    }
    if (-not $out.source) {
      $z = Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature
      if ($z) { $out.list = @($z | ForEach-Object { @{ name = 'Thermal zone'; hw = 'Motherboard'; type = 'acpi'; value = [math]::Round($_.CurrentTemperature / 10 - 273.15, 1) } }); $out.source = 'acpi' }
    }
    $out | ConvertTo-Json -Compress -Depth 4`);
  return { list: arr(r?.list).filter((s) => s.value > 0 && s.value < 150), source: r?.source || null };
}

// ---------- disks ----------
async function disks() {
  if (process.platform === 'win32') {
    const r = await ps(`@{
      vol = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Select-Object DeviceID, VolumeName, Size, FreeSpace, FileSystem)
      part = @(Get-Partition | Where-Object DriveLetter | Select-Object DriveLetter, DiskNumber)
      phys = @(Get-PhysicalDisk | Select-Object DeviceId, FriendlyName, MediaType, BusType, HealthStatus, Size)
      temp = @(Get-PhysicalDisk | Get-StorageReliabilityCounter | Select-Object DeviceId, Temperature, Wear)
    } | ConvertTo-Json -Compress -Depth 4`);
    const phys = new Map(arr(r?.phys).map((d) => [String(d.DeviceId), d]));
    const temps = new Map(arr(r?.temp).map((d) => [String(d.DeviceId), d]));
    const diskOf = new Map(arr(r?.part).map((p) => [String(p.DriveLetter), String(p.DiskNumber)]));
    return arr(r?.vol).map((v) => {
      const num = diskOf.get(v.DeviceID[0]);
      const d = phys.get(num) || {};
      const t = temps.get(num) || {};
      const media = d.MediaType === 'SSD' || d.MediaType === 'HDD' ? d.MediaType : d.BusType === 'NVMe' ? 'SSD' : null;
      return {
        drive: v.DeviceID, label: v.VolumeName || '', fs: v.FileSystem, size: v.Size, free: v.FreeSpace,
        model: d.FriendlyName || null, media, bus: d.BusType || null, health: d.HealthStatus || null,
        temp: t.Temperature || null, wear: t.Wear ?? null,
      };
    });
  }
  try {
    const s = await fs.promises.statfs('/');
    return [{ drive: '/', label: '', size: s.blocks * s.bsize, free: s.bavail * s.bsize }];
  } catch { return []; }
}

// ---------- everything ----------
let slow = { at: 0, data: null, pending: null };
async function slowParts() {
  // Disks and sensors change slowly and cost more to read: every 15 seconds.
  if (slow.data && Date.now() - slow.at < 15000) return slow.data;
  slow.pending ||= Promise.all([disks().catch(() => []), sensors().catch(() => ({ list: [], source: null }))])
    .then(([d, s]) => { slow = { at: Date.now(), data: { disks: d, sensors: s }, pending: null }; return slow.data; })
    .finally(() => { slow.pending = null; });
  return slow.pending;
}

async function collect() {
  const first = !lastProcs || Date.now() - lastProcs.at > 30000;
  if (first) { lastProcs = null; cpuLoad(); programs(await readProcs().catch(() => []), Date.now()); await sleep(1000); }
  const [procs, gpu, parts] = await Promise.all([readProcs().catch(() => []), gpus(), slowParts()]);
  const at = Date.now();
  const cpus = os.cpus();
  return {
    at,
    host: os.hostname(),
    uptime: os.uptime(),
    cpu: { name: cpus[0]?.model?.trim(), cores: cpus.length, load: cpuLoad() },
    ram: { total: os.totalmem(), free: os.freemem() },
    gpus: gpu,
    disks: parts.disks,
    sensors: parts.sensors.list,
    sensorSource: parts.sensors.source,
    programs: programs(procs, at),
  };
}

// One reading at a time, shared by everyone looking; reused for a moment.
let cache = { at: 0, data: null, pending: null };
export function systemStatus() {
  if (cache.data && Date.now() - cache.at < 1500) return Promise.resolve(cache.data);
  cache.pending ||= collect()
    .then((d) => { cache = { at: Date.now(), data: d, pending: null }; return d; })
    .finally(() => { cache.pending = null; });
  return cache.pending;
}
