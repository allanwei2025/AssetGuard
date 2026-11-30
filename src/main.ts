import './style.css';
import * as XLSX from 'xlsx';
import JSZip from 'jszip';
import type { IScannerControls } from '@zxing/browser';
import { db, uid, normalizeCode, type Asset, type Batch } from './db';
import { startLiveScan, cameraErrorMessage, decodeBarcodeFromPhoto, compressPhoto } from './barcode';

/* ---------------- 状态 ---------------- */
let batches: Batch[] = [];
let currentBatch: Batch | null = null;
let assets: Asset[] = [];
let filter: 'all' | 'todo' | 'done' = 'all';
let keyword = '';
let view: 'list' | 'scan' = 'list';
let detailAsset: Asset | null = null;
let scanControls: IScannerControls | null = null;
let photoUrls = new Map<string, string>(); // assetId -> objectURL（列表缩略图）

const app = document.getElementById('app')!;

function esc(s: string): string {
  return (s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
function fmtTime(ts: number | null): string {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function photoFileName(a: Asset): string {
  const safe = (a.barcode || a.id).replace(/[^\w\-]+/g, '_');
  return `${safe}.jpg`;
}

/* ---------------- 数据加载 ---------------- */
async function loadAll() {
  batches = (await db.getBatches()).sort((x, y) => y.createdAt - x.createdAt);
  const savedId = await db.getMeta('currentBatchId');
  currentBatch = batches.find(b => b.id === savedId) || batches[0] || null;
  await loadAssets();
}
async function loadAssets() {
  photoUrls.forEach(u => URL.revokeObjectURL(u));
  photoUrls.clear();
  assets = currentBatch ? await db.getAssets(currentBatch.id) : [];
  for (const a of assets) {
    if (a.photoName) {
      const blob = await db.getPhoto(a.id);
      if (blob) photoUrls.set(a.id, URL.createObjectURL(blob));
    }
  }
}
async function selectBatch(id: string) {
  currentBatch = batches.find(b => b.id === id) || null;
  await db.setMeta('currentBatchId', id);
  await loadAssets();
  render();
}

/* ---------------- 导入 / 模板 ---------------- */
const TEMPLATE_HEADERS = ['资产条码', '资产名称', '序列号', '图片', '使用部门', '存放地点'];

function downloadTemplate() {
  const ws = XLSX.utils.aoa_to_sheet([TEMPLATE_HEADERS, ['TEST-001', '测试用台式电脑', 'SN-TEST-001', '', '测试部门', '测试存放点']]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '资产清单');
  XLSX.writeFile(wb, '大鱼的天空-导入模板.xlsx');
}

function findCol(headers: string[], names: string[]): number {
  return headers.findIndex(h => names.some(n => h.replace(/\s/g, '') === n || h.includes(n)));
}

async function importFile(file: File) {
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: 'array' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows: any[][] = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
  if (!rows.length) { alert('表格是空的，没有可导入的数据。'); return; }
  const headers = rows[0].map(h => String(h).trim());
  const iBarcode = findCol(headers, ['资产条码', '条码', '资产编号']);
  const iName = findCol(headers, ['资产名称', '名称']);
  const iSerial = findCol(headers, ['序列号']);
  const iPhoto = findCol(headers, ['图片', '照片']);
  if (iBarcode < 0 && iName < 0) { alert('没有找到「资产条码」或「资产名称」列，请检查表头。'); return; }

  const batch: Batch = {
    id: uid(),
    name: file.name.replace(/\.[^.]+$/, '') + '（' + new Date().toLocaleDateString('zh-CN') + '）',
    headers,
    createdAt: Date.now(),
  };
  await db.putBatch(batch);
  let count = 0;
  for (const row of rows.slice(1)) {
    const cells = headers.map((_, i) => String(row[i] ?? '').trim());
    if (cells.every(c => !c)) continue;
    const extra: Record<string, string> = {};
    headers.forEach((h, i) => {
      if (i !== iBarcode && i !== iName && i !== iSerial && i !== iPhoto) extra[h] = cells[i];
    });
    const asset: Asset = {
      id: uid() + count,
      batchId: batch.id,
      barcode: iBarcode >= 0 ? cells[iBarcode] : '',
      name: iName >= 0 ? cells[iName] : '',
      serial: iSerial >= 0 ? cells[iSerial] : '',
      extra,
      photoName: '',
      photographedAt: null,
      note: '',
    };
    await db.putAsset(asset);
    count++;
  }
  batches = (await db.getBatches()).sort((x, y) => y.createdAt - x.createdAt);
  await selectBatch(batch.id);
  alert(`导入成功，共 ${count} 条记录。`);
}

/* ---------------- 导出 ---------------- */
function buildExportRows(): { headers: string[]; rows: string[][] } {
  const baseHeaders = currentBatch ? currentBatch.headers : TEMPLATE_HEADERS;
  const headers = [...baseHeaders];
  if (!headers.some(h => h.includes('图片') || h.includes('照片'))) headers.push('图片');
  headers.push('拍照状态', '拍照时间');
  const iB = findCol(baseHeaders, ['资产条码', '条码', '资产编号']);
  const iN = findCol(baseHeaders, ['资产名称', '名称']);
  const iS = findCol(baseHeaders, ['序列号']);
  const iP = headers.findIndex(h => h.includes('图片') || h.includes('照片'));
  const rows = assets.map(a => {
    const row = new Array(headers.length).fill('');
    baseHeaders.forEach((h, i) => {
      if (i === iB) row[i] = a.barcode;
      else if (i === iN) row[i] = a.name;
      else if (i === iS) row[i] = a.serial;
      else row[i] = a.extra[h] ?? '';
    });
    row[iP] = a.photoName || '';
    row[headers.length - 2] = a.photographedAt ? '已拍照' : '未拍照';
    row[headers.length - 1] = fmtTime(a.photographedAt);
    return row;
  });
  return { headers, rows };
}

function exportWorkbook(): Blob {
  const { headers, rows } = buildExportRows();
  const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '资产采集');
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  return new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

function saveBlob(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

async function exportZip() {
  const zip = new JSZip();
  zip.file('资产采集.xlsx', exportWorkbook());
  const folder = zip.folder('照片')!;
  for (const a of assets) {
    if (!a.photoName) continue;
    const blob = await db.getPhoto(a.id);
    if (blob) folder.file(a.photoName, blob);
  }
  const blob = await zip.generateAsync({ type: 'blob' });
  saveBlob(blob, '大鱼的天空-完整包.zip');
}

/* ---------------- 资产操作 ---------------- */
async function saveAssetPhoto(a: Asset, file: File) {
  const compressed = await compressPhoto(file);
  a.photoName = photoFileName(a);
  a.photographedAt = Date.now();
  await db.putPhoto(a.id, compressed);
  await db.putAsset(a);
  await loadAssets();
}

/**
 * 模糊查找：没有精确命中时，在 资产条码 / 序列号 / 资产名称 上找候选。
 * - 输入 ≥4 字符且是条码/序列号的后缀（输尾号）优先
 * - 其次是条码/序列号包含输入
 * - 再次是名称包含输入
 * 最多返回 10 条，供用户点选，而不是直接报「未找到」。
 */
export function lookupAsset(code: string, pool: Asset[] = assets): { exact: Asset | null; candidates: Asset[] } {
  const n = normalizeCode(code);
  const raw = code.trim().toLowerCase();
  const exact = n
    ? pool.find(a => normalizeCode(a.barcode) === n) || pool.find(a => normalizeCode(a.serial) === n) || null
    : null;
  if (exact) return { exact, candidates: [] };
  if (!raw && !n) return { exact: null, candidates: [] };
  const scored: Array<{ a: Asset; score: number }> = [];
  for (const a of pool) {
    const b = normalizeCode(a.barcode);
    const s = normalizeCode(a.serial);
    let score = -1;
    if (n.length >= 4 && ((b && b.endsWith(n)) || (s && s.endsWith(n)))) score = 0;
    else if (n && ((b && b.includes(n)) || (s && s.includes(n)))) score = 1;
    else if ((raw.length >= 2 && a.name.toLowerCase().includes(raw)) || (n.length >= 2 && normalizeCode(a.name).includes(n))) score = 2;
    if (score >= 0) scored.push({ a, score });
  }
  scored.sort((x, y) => x.score - y.score);
  return { exact: null, candidates: scored.slice(0, 10).map(x => x.a) };
}

async function deleteCurrentBatch() {
  if (!currentBatch) return;
  if (!confirm(`确定删除批次「${currentBatch.name}」及其全部 ${assets.length} 条记录和照片吗？此操作不可恢复。`)) return;
  for (const a of assets) {
    await db.deletePhoto(a.id);
    await db.deleteAsset(a.id);
  }
  await db.deleteBatch(currentBatch.id);
  currentBatch = null;
  await loadAll();
  render();
}

/* ---------------- 渲染 ---------------- */
function render() {
  stopScan();
  if (view === 'scan') { renderScan(); return; }
  const done = assets.filter(a => a.photographedAt).length;
  const list = assets.filter(a => {
    if (filter === 'todo' && a.photographedAt) return false;
    if (filter === 'done' && !a.photographedAt) return false;
    if (keyword) {
      const k = keyword.toLowerCase();
      const hay = `${a.barcode} ${a.name} ${a.serial} ${a.note} ${Object.values(a.extra).join(' ')}`.toLowerCase();
      if (!hay.includes(k)) return false;
    }
    return true;
  });

  app.innerHTML = `
    <header class="app-head">
      <h1>🐟 大鱼的天空</h1>
      <p>固定资产报废 · 年终采集工具（独立版）</p>
      ${currentBatch ? `<div class="progress"><div style="width:${assets.length ? (done / assets.length) * 100 : 0}%"></div></div>
      <div class="progress-text">已拍照 ${done} / ${assets.length} 条</div>` : ''}
    </header>

    ${batches.length ? `
    <select class="batch-select" id="batchSel">
      ${batches.map(b => `<option value="${b.id}" ${currentBatch && b.id === currentBatch.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}
    </select>` : ''}

    <div class="card">
      <div class="row">
        <label class="btn" style="flex:1">📥 导入表格<input type="file" id="importFile" accept=".xlsx,.xls,.csv" class="hidden"></label>
        <button class="btn secondary" id="tplBtn">下载模板</button>
      </div>
      <p class="muted" style="margin-top:8px">支持 Excel / CSV，按表头名识别 资产条码 / 资产名称 / 序列号 / 图片，其他列原样保留。数据保存在本机浏览器中。</p>
    </div>

    ${currentBatch ? `
    <button class="btn big green" id="goScan" style="margin-bottom:10px">📷 扫码定位资产</button>
    <div class="toolbar">
      <input type="search" id="search" placeholder="搜索条码 / 名称 / 序列号" value="${esc(keyword)}">
    </div>
    <div class="tabs">
      <button data-f="all" class="${filter === 'all' ? 'active' : ''}">全部 ${assets.length}</button>
      <button data-f="todo" class="${filter === 'todo' ? 'active' : ''}">待拍 ${assets.length - done}</button>
      <button data-f="done" class="${filter === 'done' ? 'active' : ''}">已拍 ${done}</button>
    </div>
    <div id="assetList">
      ${list.length ? list.map(a => `
        <div class="card asset" data-id="${a.id}">
          ${photoUrls.get(a.id) ? `<img class="thumb" src="${photoUrls.get(a.id)}" alt="">` : `<div class="no-photo">暂无<br>照片</div>`}
          <div style="flex:1;min-width:0">
            <h3>${esc(a.name) || '（无名称）'} <span class="badge ${a.photographedAt ? 'done' : 'todo'}">${a.photographedAt ? '已拍照' : '待拍照'}</span></h3>
            <div class="meta">条码：${esc(a.barcode) || '—'}<br>序列号：${esc(a.serial) || '—'}${a.note ? `<br>备注：${esc(a.note)}` : ''}</div>
          </div>
        </div>`).join('') : '<div class="card muted">没有符合条件的记录。</div>'}
    </div>
    <div class="card">
      <div class="row">
        <button class="btn secondary" id="addBtn">＋ 手动新增</button>
        <button class="btn" id="exportBtn">导出表格</button>
      </div>
      <div class="row" style="margin-top:8px">
        <button class="btn secondary" id="zipBtn">导出完整包（ZIP）</button>
        <button class="btn danger" id="delBatchBtn">删除本批次</button>
      </div>
    </div>` : `
    <div class="card muted">还没有数据。请先导入资产清单表格，或点「下载模板」看格式。</div>
    <button class="btn block secondary" id="addBtnEmpty">＋ 手动新增一条</button>`}

    <footer class="foot">数据存储在本机浏览器（IndexedDB），换设备/换浏览器看不到，请及时导出备份。</footer>
    <div id="modalRoot"></div>
  `;

  document.getElementById('batchSel')?.addEventListener('change', e => selectBatch((e.target as HTMLSelectElement).value));
  document.getElementById('importFile')?.addEventListener('change', async e => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (f) { try { await importFile(f); } catch (err) { alert('导入失败：' + (err as Error).message); } }
  });
  document.getElementById('tplBtn')?.addEventListener('click', downloadTemplate);
  document.getElementById('goScan')?.addEventListener('click', () => { view = 'scan'; render(); });
  document.getElementById('search')?.addEventListener('input', e => {
    keyword = (e.target as HTMLInputElement).value;
    // 只重渲染列表部分，避免输入框丢焦点：简单起见重渲染后恢复焦点
    const pos = (e.target as HTMLInputElement).selectionStart;
    render();
    const s = document.getElementById('search') as HTMLInputElement | null;
    if (s) { s.focus(); s.setSelectionRange(pos, pos); }
  });
  document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => {
    filter = (b as HTMLElement).dataset.f as typeof filter;
    render();
  }));
  document.querySelectorAll('.asset').forEach(el => el.addEventListener('click', () => {
    const a = assets.find(x => x.id === (el as HTMLElement).dataset.id);
    if (a) openDetail(a);
  }));
  document.getElementById('exportBtn')?.addEventListener('click', () => saveBlob(exportWorkbook(), '大鱼的天空-资产采集.xlsx'));
  document.getElementById('zipBtn')?.addEventListener('click', exportZip);
  document.getElementById('delBatchBtn')?.addEventListener('click', deleteCurrentBatch);
  const addHandler = () => openEdit(null);
  document.getElementById('addBtn')?.addEventListener('click', addHandler);
  document.getElementById('addBtnEmpty')?.addEventListener('click', addHandler);
  if (detailAsset) renderDetail();
}

/* ---------------- 详情 / 编辑 ---------------- */
function openDetail(a: Asset) { detailAsset = a; renderDetail(); }
function closeDetail() { detailAsset = null; const r = document.getElementById('modalRoot'); if (r) r.innerHTML = ''; }

function renderDetail() {
  const root = document.getElementById('modalRoot');
  if (!root || !detailAsset) return;
  const a = detailAsset;
  const url = photoUrls.get(a.id);
  root.innerHTML = `
  <div class="modal-mask" id="mask">
    <div class="modal">
      <h2>${esc(a.name) || '（无名称）'}</h2>
      ${url ? `<img class="detail-photo" src="${url}" alt="资产照片">` : ''}
      <div class="kv">
        <div><b>资产条码</b>${esc(a.barcode) || '—'}</div>
        <div><b>序列号</b>${esc(a.serial) || '—'}</div>
        ${Object.entries(a.extra).map(([k, v]) => `<div><b>${esc(k)}</b>${esc(v) || '—'}</div>`).join('')}
        <div><b>拍照状态</b>${a.photographedAt ? '已拍照 · ' + fmtTime(a.photographedAt) : '未拍照'}</div>
      </div>
      <div class="field" style="margin-top:10px">
        <label>备注</label>
        <textarea id="noteText" placeholder="填写备注…">${esc(a.note)}</textarea>
      </div>
      <div class="row">
        <label class="btn green">📸 拍照<input type="file" id="takePhoto" accept="image/*" capture="environment" class="hidden"></label>
        <label class="btn secondary">🖼 相册选图<input type="file" id="pickPhoto" accept="image/*" class="hidden"></label>
      </div>
      <div class="row" style="margin-top:8px">
        <button class="btn" id="saveNote">保存备注</button>
        <button class="btn secondary" id="editBtn">编辑</button>
      </div>
      <div class="row" style="margin-top:8px">
        <button class="btn danger" id="delBtn">删除记录</button>
        <button class="btn secondary" id="closeBtn">关闭</button>
      </div>
    </div>
  </div>`;
  const onPhoto = async (e: Event) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (!f) return;
    await saveAssetPhoto(a, f);
    detailAsset = assets.find(x => x.id === a.id) || a;
    render();
  };
  document.getElementById('takePhoto')?.addEventListener('change', onPhoto);
  document.getElementById('pickPhoto')?.addEventListener('change', onPhoto);
  document.getElementById('saveNote')?.addEventListener('click', async () => {
    a.note = (document.getElementById('noteText') as HTMLTextAreaElement).value;
    await db.putAsset(a);
    await loadAssets();
    render();
    alert('备注已保存');
  });
  document.getElementById('editBtn')?.addEventListener('click', () => openEdit(a));
  document.getElementById('delBtn')?.addEventListener('click', async () => {
    if (!confirm('确定删除这条记录及其照片吗？')) return;
    await db.deletePhoto(a.id);
    await db.deleteAsset(a.id);
    closeDetail();
    await loadAssets();
    render();
  });
  document.getElementById('closeBtn')?.addEventListener('click', () => { closeDetail(); });
  document.getElementById('mask')?.addEventListener('click', e => { if (e.target === e.currentTarget) closeDetail(); });
}

function openEdit(a: Asset | null) {
  const root = document.getElementById('modalRoot');
  if (!root) return;
  const isNew = !a;
  const asset: Asset = a || { id: uid(), batchId: currentBatch?.id || '', barcode: '', name: '', serial: '', extra: {}, photoName: '', photographedAt: null, note: '' };
  root.innerHTML = `
  <div class="modal-mask"><div class="modal">
    <h2>${isNew ? '手动新增资产' : '编辑资产'}</h2>
    <div class="field"><label>资产条码</label><input type="text" id="fBarcode" value="${esc(asset.barcode)}"></div>
    <div class="field"><label>资产名称</label><input type="text" id="fName" value="${esc(asset.name)}"></div>
    <div class="field"><label>序列号</label><input type="text" id="fSerial" value="${esc(asset.serial)}"></div>
    <div class="field"><label>备注</label><textarea id="fNote">${esc(asset.note)}</textarea></div>
    <div class="row">
      <button class="btn" id="saveEdit">保存</button>
      <button class="btn secondary" id="cancelEdit">取消</button>
    </div>
  </div></div>`;
  document.getElementById('cancelEdit')?.addEventListener('click', () => { closeDetail(); if (!isNew) openDetail(asset); });
  document.getElementById('saveEdit')?.addEventListener('click', async () => {
    asset.barcode = (document.getElementById('fBarcode') as HTMLInputElement).value.trim();
    asset.name = (document.getElementById('fName') as HTMLInputElement).value.trim();
    asset.serial = (document.getElementById('fSerial') as HTMLInputElement).value.trim();
    asset.note = (document.getElementById('fNote') as HTMLTextAreaElement).value;
    if (isNew && !currentBatch) {
      const batch: Batch = { id: uid(), name: '手动录入（' + new Date().toLocaleDateString('zh-CN') + '）', headers: [...TEMPLATE_HEADERS], createdAt: Date.now() };
      await db.putBatch(batch);
      asset.batchId = batch.id;
      batches = (await db.getBatches()).sort((x, y) => y.createdAt - x.createdAt);
      await db.setMeta('currentBatchId', batch.id);
      currentBatch = batch;
    }
    await db.putAsset(asset);
    closeDetail();
    await loadAssets();
    render();
  });
}

/* ---------------- 扫码页 ---------------- */
function stopScan() {
  if (scanControls) { try { scanControls.stop(); } catch { /* ignore */ } scanControls = null; }
}

function renderScan() {
  app.innerHTML = `
    <header class="app-head"><h1>📷 扫码定位</h1><p>对准一维条码，或用拍照识别 / 手动输入</p></header>
    <div class="card">
      <div class="viewfinder hidden" id="vf"><video id="scanVideo" playsinline muted></video><div class="frame"></div><div class="guide"></div></div>
      <div id="scanMsg"></div>
      <button class="btn big green" id="startCam" style="margin-top:10px">开启相机扫码</button>
      <button class="btn big secondary hidden" id="stopCam" style="margin-top:10px">关闭相机</button>
      <p class="muted" style="margin-top:8px">提示：相机只会在你点击「开启相机」后打开，并弹出授权提示，请点「允许」。</p>
    </div>
    <div class="card">
      <p style="font-size:15px;margin-bottom:8px"><b>拍条码照片识别</b>（免相机授权，走系统相机）</p>
      <div class="row">
        <label class="btn">📸 拍条码<input type="file" id="scanPhoto" accept="image/*" capture="environment" class="hidden"></label>
        <label class="btn secondary">🖼 选照片<input type="file" id="scanPick" accept="image/*" class="hidden"></label>
      </div>
      <div id="photoMsg"></div>
    </div>
    <div class="card">
      <p style="font-size:15px;margin-bottom:8px"><b>手动输入条码</b>（支持模糊查找）</p>
      <div class="row">
        <input type="text" id="manualCode" placeholder="条码 / 序列号 / 名称，或条码尾号" style="flex:2">
        <button class="btn" id="manualGo">查找</button>
      </div>
      <div id="manualMsg"></div>
    </div>
    <div id="lookupResult"></div>
    <button class="btn block secondary" id="backBtn">← 返回列表</button>
    <div id="modalRoot"></div>
  `;

  const msg = (html: string, ok = false) => {
    const el = document.getElementById('scanMsg');
    if (el) el.innerHTML = html ? `<div class="${ok ? 'ok-box' : 'error-box'}">${esc(html)}</div>` : '';
  };

  document.getElementById('backBtn')?.addEventListener('click', () => { stopScan(); view = 'list'; render(); });
  document.getElementById('startCam')?.addEventListener('click', async () => {
    const video = document.getElementById('scanVideo') as HTMLVideoElement;
    document.getElementById('vf')?.classList.remove('hidden');
    document.getElementById('startCam')?.classList.add('hidden');
    document.getElementById('stopCam')?.classList.remove('hidden');
    msg('');
    let handled = false;
    try {
      scanControls = await startLiveScan(video,
        text => {
          if (handled) return;
          handled = true;
          stopScan();
          gotoCode(text);
        },
        err => { if (!handled) msg(cameraErrorMessage(err)); });
    } catch (err) {
      msg(cameraErrorMessage(err));
      document.getElementById('startCam')?.classList.remove('hidden');
      document.getElementById('stopCam')?.classList.add('hidden');
    }
  });
  document.getElementById('stopCam')?.addEventListener('click', () => {
    stopScan();
    document.getElementById('vf')?.classList.add('hidden');
    document.getElementById('startCam')?.classList.remove('hidden');
    document.getElementById('stopCam')?.classList.add('hidden');
  });

  const onScanPhoto = async (e: Event) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    const pm = document.getElementById('photoMsg');
    if (!f) return;
    if (pm) pm.innerHTML = '<div class="ok-box">正在识别照片中的条码…</div>';
    const text = await decodeBarcodeFromPhoto(f);
    if (text) gotoCode(text);
    else if (pm) pm.innerHTML = '<div class="error-box">没有从照片中识别出条码。请让条码尽量占满画面、光线充足、不要反光，再拍一张试试；或使用手动输入。</div>';
  };
  document.getElementById('scanPhoto')?.addEventListener('change', onScanPhoto);
  document.getElementById('scanPick')?.addEventListener('change', onScanPhoto);

  const manual = () => {
    const code = (document.getElementById('manualCode') as HTMLInputElement).value.trim();
    if (code) gotoCode(code, true);
  };
  document.getElementById('manualGo')?.addEventListener('click', manual);
  document.getElementById('manualCode')?.addEventListener('keydown', e => { if ((e as KeyboardEvent).key === 'Enter') manual(); });

  if (detailAsset) renderDetail();
}

function gotoCode(code: string, fromManual = false) {
  const { exact, candidates } = lookupAsset(code);
  if (exact) {
    view = 'list';
    render();
    openDetail(exact);
    return;
  }
  if (view === 'scan') {
    const box = document.getElementById('lookupResult');
    if (!box) return;
    if (candidates.length) {
      // 有模糊候选：列出来让用户点选，绝不直接报「未找到」
      box.innerHTML = `
        <div class="ok-box">与「${esc(code)}」完全一致的记录没有找到，但有 ${candidates.length} 条可能相关的记录，点一条打开：</div>
        ${candidates.map(a => `
          <div class="card asset candidate" data-id="${a.id}">
            ${photoUrls.get(a.id) ? `<img class="thumb" src="${photoUrls.get(a.id)}" alt="">` : `<div class="no-photo">暂无<br>照片</div>`}
            <div style="flex:1;min-width:0">
              <h3>${esc(a.name) || '（无名称）'} <span class="badge ${a.photographedAt ? 'done' : 'todo'}">${a.photographedAt ? '已拍照' : '待拍照'}</span></h3>
              <div class="meta">条码：${esc(a.barcode) || '—'}<br>序列号：${esc(a.serial) || '—'}</div>
            </div>
          </div>`).join('')}`;
      box.querySelectorAll('.candidate').forEach(el => el.addEventListener('click', () => {
        const a = assets.find(x => x.id === (el as HTMLElement).dataset.id);
        if (a) { view = 'list'; render(); openDetail(a); }
      }));
      box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } else {
      box.innerHTML = `<div class="error-box">没有找到与「${esc(code)}」相关的资产${fromManual ? '' : '（识别结果）'}。请确认它属于当前批次，或换条码尾号 / 名称关键词再试。</div>`;
    }
  } else {
    alert(`没有找到与「${code}」相关的资产。`);
  }
}

/* ---------------- 启动 ---------------- */
loadAll().then(render).catch(err => {
  app.innerHTML = `<div class="card"><p>启动失败：${esc((err as Error).message)}</p><p class="muted">请确认浏览器支持 IndexedDB（不要用无痕模式）。</p></div>`;
});
