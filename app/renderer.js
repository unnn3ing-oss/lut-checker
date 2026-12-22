/* ColorGradeLab 介面（renderer）。只透過 preload 暴露的 window.cgl 與主程序溝通。 */
(function () {
'use strict';

const api = window.cgl;
const HW_MIN = 1.5; // 顯示用：硬解達此速度即視為硬解可直接播放（與 route 規則一致）

/* 小工具 */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sameId = (a, b) => String(a) === String(b);
const fmtMS = s => { s = Math.max(0, Math.round(Number(s) || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const dash = v => (v == null || v === '' ? '—' : v);
const find = id => S.items.find(i => sameId(i.id, id)) || null;
const sel = () => find(S.selId);
const isActive = it => ['waiting', 'judging', 'queued', 'transcoding'].includes(it.state);
const RAW_RE = /\.(arw|dng|cr2|cr3|nef|raf|orf|rw2)$/i;
const isRaw = it => RAW_RE.test(String(it.name || ''));
const isJudging = it => it.state === 'waiting' || it.state === 'judging';
const pct = it => {
  const p = it.progress && Number(it.progress.percent);
  return isFinite(p) ? Math.max(0, Math.min(100, Math.floor(p))) : 0;
};
const errText = err => String((err && err.message) || err || '未知錯誤').replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/* 狀態 */
const S = {
  items: [], selId: null, popOpen: false, detOpen: false, dlgId: null,
  tools: { ok: true, message: '' }, error: '',
  stage: { key: '', bitmap: null, token: 0, err: '' },
  thumbs: new Map(), thumbReq: new Set(),
  pointer: false, deferred: false, timer: 0
};

/* 旋轉：engine.frame() 回傳的畫格已套用旋轉（原檔由 ffmpeg 自動旋轉，代理檔由引擎的 rotate 濾鏡處理），
   所以這裡不再旋轉。只有版面比例需要依 source.rotation（逆時針角度）判斷是否對調寬高。 */
const isQuarterTurn = it => !!(it && it.source) && Math.abs(Number(it.source.rotation) || 0) % 180 === 90;

/* 狀態文字與色調 */
function label (it) {
  const hw = it.speeds && it.speeds.hw != null && it.speeds.hw >= HW_MIN;
  switch (it.state) {
    case 'waiting': return { short: '等待判斷', full: '等待判斷', tone: 'off' };
    case 'judging': return { short: '判斷中', full: '判斷中', tone: 'busy' };
    case 'queued': return { short: '等待轉檔', full: '等待轉檔', tone: 'busy' };
    case 'direct': return { short: '直接播放', full: '可直接播放（' + (hw ? '硬解' : '軟解') + '）' + (it.decisionCached ? ' · 沿用判斷' : ''), tone: 'ok' };
    case 'transcoding': return { short: '轉代理 ' + pct(it) + '%', full: '轉代理中 ' + pct(it) + '%', tone: 'busy' };
    case 'proxy': return { short: '代理就緒', full: '代理就緒' + (it.proxy && it.proxy.reused ? '（沿用快取）' : ''), tone: 'ok' };
    case 'no-proxy': return { short: '未建立代理', full: '尚未建立代理檔', tone: 'off' };
    case 'fallback': return { short: '代理失敗', full: '代理失敗，預覽原檔', tone: 'warn' };
    case 'cancelled': return it.source
      ? { short: '已取消', full: '已取消代理檔建立', tone: 'off' }
      : { short: '已取消', full: '已取消量測', tone: 'off' };
    case 'unsupported': return { short: '無法播放', full: '無法播放', tone: 'danger' };
    case 'photo': return { short: '靜態照片', full: '靜態照片', tone: 'off' };
  }
  return { short: String(it.state || ''), full: String(it.state || ''), tone: 'off' };
}
function judgeText (it) {
  return it.state === 'waiting'
    ? '等待前面的判斷完成，判斷一次只處理一個檔案'
    : '正在解前 3 秒，量測硬解與軟解速度';
}
function mediaMeta (it) {
  const s = it.source;
  if (!s) return '';
  const parts = [];
  if (s.width && s.height) parts.push(s.width + '×' + s.height);
  if (it.state !== 'photo' && s.fps) parts.push(s.fps + ' fps');
  if (s.pixFmt) parts.push(s.pixFmt);
  return parts.join(' · ');
}
function frameErr (err) {
  const m = errText(err);
  return m.indexOf('NEED_LIBRAW') >= 0 ? '需要安裝 LibRaw 才能預覽此 RAW' : m;
}
function mb (bytes) { return bytes ? (Math.round(bytes / 1e5) / 10).toFixed(1) : ''; }

/* 畫格：engine.frame(id) 回傳 PNG，轉成 ImageBitmap 後畫到 canvas（含旋轉） */
async function fetchBitmap (id) {
  const u8 = await api.frame(id);
  return createImageBitmap(new Blob([u8], { type: 'image/png' }));
}
function drawFrame (canvas, bm, cssW, cssH) {
  const d = window.devicePixelRatio || 1;
  canvas.style.width = cssW + 'px';
  canvas.style.height = cssH + 'px';
  canvas.width = Math.max(1, Math.round(cssW * d));
  canvas.height = Math.max(1, Math.round(cssH * d));
  const x = canvas.getContext('2d');
  x.setTransform(1, 0, 0, 1, 0, 0);
  x.fillStyle = '#0b0b0b';
  x.fillRect(0, 0, canvas.width, canvas.height);
  const sw = bm.width, sh = bm.height;
  const k = Math.min(canvas.width / sw, canvas.height / sh);
  x.drawImage(bm, (canvas.width - sw * k) / 2, (canvas.height - sh * k) / 2, sw * k, sh * k);
}

/* 檢視區的靜態畫格 */
function stageKey (it) { return [String(it.id), it.preview || '', it.proxy ? 'p' : 'o'].join('|'); }
function ensureStage (it) {
  const key = stageKey(it);
  if (S.stage.key === key) return;
  const token = ++S.stage.token;
  S.stage.key = key;
  S.stage.err = '';
  if (S.stage.bitmap) { S.stage.bitmap.close(); S.stage.bitmap = null; }
  fetchBitmap(it.id).then(bm => {
    if (token !== S.stage.token) { bm.close(); return; }
    S.stage.bitmap = bm;
    drawStage();
  }).catch(err => {
    if (token !== S.stage.token) return;
    S.stage.err = frameErr(err);
    announce('無法取得畫格：' + S.stage.err);
    renderAll();
  });
}
function drawStage () {
  const it = sel(), box = $('#stageWrap');
  if (!S.stage.bitmap || !it || box.hidden) return;
  const w = box.clientWidth, h = box.clientHeight;
  if (w > 0 && h > 0) drawFrame($('#stage'), S.stage.bitmap, w, h);
}
function layoutStage (it) {
  const v = $('#viewer'), W = v.clientWidth - 48, H = v.clientHeight - 64;
  if (W <= 0 || H <= 0) return;
  const s = it && it.source;
  let ar = s && s.width && s.height ? s.width / s.height : 16 / 9;
  if (isQuarterTurn(it)) ar = 1 / ar;
  let w = W, h = W / ar;
  if (h > H) { h = H; w = H * ar; }
  const box = $('#stageWrap');
  box.style.width = Math.floor(w) + 'px';
  box.style.height = Math.floor(h) + 'px';
}

/* 素材清單縮圖（第一次能取得畫格時取一次） */
// 縮圖佇列：同時最多 2 個 frame() 請求；有素材判斷中時暫停。
const THUMB_PARALLEL = 2;
let thumbRunning = 0;
const thumbQueue = [];
const thumbFailed = new Set(); // 失敗過的縮圖不再重試，直到素材被移除
function thumbFor (it) {
  const k = String(it.id);
  if (S.thumbs.has(k) || S.thumbReq.has(k) || thumbFailed.has(k) || !it.source || isJudging(it) || it.state === 'unsupported') return;
  S.thumbReq.add(k);
  thumbQueue.push(it.id);
}
function pumpThumbs () {
  if (S.items.some(i => i.state === 'judging')) return;
  while (thumbRunning < THUMB_PARALLEL && thumbQueue.length) {
    const id = thumbQueue.shift();
    const k = String(id);
    if (!find(id)) { S.thumbReq.delete(k); continue; }
    thumbRunning++;
    fetchBitmap(id).then(bm => {
      if (!find(id)) { bm.close(); return; }
      S.thumbs.set(k, bm);
      paintThumbs();
    }).catch(() => { thumbFailed.add(k); }).finally(() => {
      thumbRunning--;
      S.thumbReq.delete(k);
      pumpThumbs();
    });
  }
}
function paintThumbs () {
  $$('canvas[data-thumb]').forEach(c => {
    const it = find(c.dataset.thumb), bm = S.thumbs.get(c.dataset.thumb);
    if (it && bm) drawFrame(c, bm, 64, 36);
  });
}
function pruneThumbs () {
  for (const [k, bm] of S.thumbs) {
    if (!S.items.some(i => sameId(i.id, k))) { bm.close(); S.thumbs.delete(k); }
  }
  for (const k of Array.from(thumbFailed)) {
    if (!S.items.some(i => sameId(i.id, k))) thumbFailed.delete(k);
  }
}

/* 渲染 */
function renderList () {
  $('#railCount').textContent = S.items.length + ' 項';
  const ul = $('#list');
  if (!S.items.length) { ul.innerHTML = '<li class="rail-empty">尚未匯入素材</li>'; return; }
  // 縮圖請求在 renderList 結束後才啟動，此時 S.items 已是最新狀態
  ul.innerHTML = S.items.map(it => {
    const l = label(it), cur = sameId(it.id, S.selId);
    thumbFor(it);
    return '<li><button type="button" class="media" data-act="select" data-id="' + esc(it.id) + '"' + (cur ? ' aria-current="true"' : '') + '>' +
      '<span class="thumb"><canvas data-thumb="' + esc(it.id) + '"></canvas></span>' +
      '<span class="mtxt"><span class="mname">' + esc(it.name) + '</span><span class="mmeta">' + esc(mediaMeta(it)) + '</span>' +
      '<span class="mstate"><i class="dot ' + l.tone + '"></i><span>' + esc(l.short) + '</span></span></span>' +
      '</button></li>';
  }).join('');
  paintThumbs();
  pumpThumbs();
}
function renderHeader () {
  $('#qBtn').setAttribute('aria-expanded', String(S.popOpen));
  $('#qPanel').hidden = !S.popOpen;
  const active = S.items.filter(isActive);
  $('#qCount').textContent = active.length;
  const enc = S.items.find(i => i.state === 'transcoding');
  let summary = '沒有背景工作';
  if (enc) {
    const eta = enc.progress && enc.progress.etaSec;
    summary = '轉代理中 ' + pct(enc) + '%' + (eta != null ? ' · 約 ' + fmtMS(eta) + ' 後完成' : '') + (active.length > 1 ? ' · 另 ' + (active.length - 1) + ' 項' : '');
  } else if (active.length) {
    summary = active.length + ' 項判斷或等待中';
  }
  $('#qSum').textContent = summary;
  $('#qList').innerHTML = active.length ? active.map(it => {
    const l = label(it);
    const cancel = '<div class="qacts"><button type="button" class="btn btn--sm btn--out" data-act="cancel" data-id="' + esc(it.id) + '">取消</button></div>';
    const bar = it.state === 'transcoding' ? '<div class="progress"><i data-pct="' + pct(it) + '"></i></div>' : '';
    return '<li class="qrow"><div class="qtop"><span class="qname">' + esc(it.name) + '</span><span class="qstate">' + esc(l.full) + '</span></div>' + bar + cancel + '</li>';
  }).join('') : '<li class="qrow"><span class="muted">目前沒有背景工作。</span></li>';
}
function errBox (text) {
  return '<div class="warnbox" role="alert"><svg class="ic" aria-hidden="true"><use href="#i-warn"/></svg><span>' + esc(text) + '</span></div>';
}
function renderInspector () {
  const it = sel(), box = $('#insp');
  const errHtml = S.error ? '<section class="sec">' + errBox(S.error) + '</section>' : '';
  if (!it) {
    box.innerHTML = errHtml + '<div class="ins-empty"><p class="h2">尚未選取素材</p><p class="muted">匯入素材後，這裡會顯示判斷原因、預覽來源與色彩資訊。</p></div>';
    return;
  }
  const l = label(it), st = it.state, id = esc(it.id), s = it.source;
  const isPhoto = st === 'photo';
  const isV = !isPhoto && !!s && st !== 'unsupported';
  const B = (act, text, cls, extra) => '<button type="button" class="btn ' + (cls || 'btn--out') + '" data-act="' + act + '" data-id="' + id + '"' + (extra || '') + '>' + text + '</button>';

  let desc = '', acts = '', extra = '', judge = '', progress = '';
  switch (st) {
    case 'waiting': desc = '等待前面的判斷完成。判斷一次只處理一個檔案。'; judge = judgeText(it); acts = B('cancel', '取消'); break;
    case 'queued': desc = '判斷完成，等待前面的代理檔建立結束。輪到此檔案時會自動開始。可以先處理其他素材。'; acts = B('cancel', '取消'); break;
    case 'judging': desc = '正在量測前 3 秒的解碼速度，決定預覽來源。'; judge = judgeText(it); acts = B('cancel', '取消'); break;
    case 'direct': desc = '解碼速度夠快，預覽原檔即可，不需要代理檔。'; break;
    case 'transcoding': {
      desc = '正在建立半解析度代理檔。可以繼續處理其他素材。';
      const p = it.progress || {};
      const frames = p.frame != null && p.expected != null ? '<span class="num">' + esc(p.frame) + ' / ' + esc(p.expected) + ' 影格</span>' : '';
      progress = '<div class="progress"><i data-pct="' + pct(it) + '"></i></div>' +
        '<p class="kvline">' + pct(it) + '%' + (frames ? ' · ' + frames : '') + (p.etaSec != null ? ' · 約 ' + fmtMS(p.etaSec) + ' 後完成' : '') + '</p>';
      acts = B('cancel', '取消');
      break;
    }
    case 'proxy': desc = '代理檔已完成，預設預覽代理檔。匯出仍使用原檔。'; break;
    case 'no-proxy': desc = '尚未建立代理檔。需要時按「建立代理檔」。'; if (it.canBuildProxy !== false) acts = B('build', '建立代理檔', 'btn--pri'); break;
    case 'fallback':
      desc = '代理檔建立失敗，目前預覽原檔。';
      extra = '<div class="warnbox"><svg class="ic" aria-hidden="true"><use href="#i-warn"/></svg><span>' + esc(it.reason || '代理檔建立失敗，目前預覽原檔。') + ' 請確認磁碟還有足夠空間，再按「建立代理檔」。</span></div>';
      if (it.canBuildProxy !== false) acts = B('build', '建立代理檔', 'btn--pri');
      break;
    case 'cancelled':
      if (!s) { desc = '已取消量測。需要時按「重新量測」。'; break; }
      desc = '已取消代理檔建立。需要時按「建立代理檔」。';
      if (it.canBuildProxy !== false) acts = B('build', '建立代理檔', 'btn--pri');
      break;
    case 'unsupported': desc = '無法播放此檔案。'; break;
    case 'photo': desc = '靜態照片，以原檔預覽，不需要代理檔。'; break;
    default: desc = '';
  }

  // 從清單移除：任何狀態都可用（處理中會由引擎中止）
  acts = (acts || '') + B('remove', '從清單移除');

  // 判斷原因與重新量測（需要有來源資訊才能量測）
  const canRemeasure = (!!s && !isPhoto && ['direct', 'proxy', 'no-proxy', 'fallback', 'cancelled'].includes(st)) ||
    (st === 'cancelled' && !s);
  const reMeasure = canRemeasure ? '<div class="acts">' + B('remeasure', '重新量測') + '</div>' : '';

  // 預覽來源
  const srcOK = isV && ['direct', 'proxy', 'no-proxy', 'fallback', 'cancelled', 'queued', 'transcoding'].includes(st);
  let srcNote = '';
  if (st === 'proxy') srcNote = it.preview === 'proxy' ? '目前預覽代理檔（半解析度）。匯出仍以原檔為準。' : '代理檔已就緒，可切換為代理檔預覽。匯出一律使用原檔。';
  else if (st === 'direct') srcNote = '直接預覽原檔，不需要代理檔。';
  else if (st === 'transcoding' || st === 'queued') srcNote = '代理檔完成後可切換為代理檔預覽。';
  else if (st === 'no-proxy') srcNote = '尚未建立代理檔，目前只能預覽原檔。';
  else if (st === 'fallback') srcNote = '代理檔未建立成功，只能預覽原檔。';
  else if (st === 'cancelled') srcNote = '已取消代理檔建立，目前只能預覽原檔。';
  // 只有真的會改變預覽的按鈕才可按：代理檔要已就緒，且目前不是該來源
  // 已選取的項目不是 disabled（維持選取外觀，點擊無動作）；只有不可用的選項才 disabled
  const canProxy = st === 'proxy';
  const srcHtml = srcOK
    ? '<div class="seg" role="group" aria-label="預覽來源">' +
      '<button type="button" data-act="src-original" data-id="' + id + '" aria-pressed="' + (it.preview !== 'proxy') + '"' + '>原檔</button>' +
      '<button type="button" data-act="src-proxy" data-id="' + id + '" aria-pressed="' + (it.preview === 'proxy') + '"' + (canProxy ? '' : ' disabled') + '>代理檔</button></div>' +
      '<p class="hint">' + esc(srcNote) + '</p>'
    : '<p class="hint">' + esc(isPhoto ? '靜態照片只有原檔，沒有預覽來源可切換。' : isJudging(it) ? '判斷完成後才能選擇預覽來源。' : '無法預覽，因此沒有預覽來源可選。') + '</p>';

  // 代理檔資訊
  const p = it.proxy;
  const proxySec = p
    ? '<section class="sec"><h3>代理檔</h3><dl class="kv"><dt>位置</dt><dd>本機快取資料夾</dd>' +
      '<dt>尺寸</dt><dd class="num">' + esc(dash(p.width)) + ' × ' + esc(dash(p.height)) + '（半解析度）</dd>' +
      '<dt>影格</dt><dd class="num">' + esc(dash(p.frames)) + '</dd>' +
      '<dt>大小</dt><dd class="num">' + (p.bytes ? '約 ' + esc(mb(p.bytes)) + ' MB' : '—') + '</dd></dl>' +
      '<div class="acts">' + B('delproxy', '刪除代理檔', 'btn--danger', isJudging(it) || st === 'transcoding' ? ' disabled title="處理中無法刪除"' : '') + '</div>' +
      '<p class="hint">只會刪除快取中的代理檔，原檔不會被刪除。</p></section>'
    : '';

  // 色彩資訊（讀自原檔）
  let colourSec = '';
  if (isV) {
    const c = s.colour || {};
    const marks = [c.primaries, c.transfer, c.space].filter(Boolean);
    const range = c.range === 'tv' ? '視訊範圍（tv）' : c.range === 'pc' ? '全範圍（pc）' : '未標記';
    colourSec = '<section class="sec"><h3>色彩資訊</h3><dl class="kv"><dt>色彩範圍</dt><dd>' + esc(range) + '</dd>' +
      '<dt>色彩標記</dt><dd>' + esc(marks.length ? marks.join(' · ') : '未標記') + '</dd><dt>讀取來源</dt><dd>原檔</dd></dl>' +
      '<p class="hint">色彩與旋轉資訊一律讀自原檔。代理檔不保證保留這些標記，匯出也一律從原檔進行。</p></section>';
  } else if (isPhoto) {
    colourSec = '<section class="sec"><h3>色彩資訊</h3><dl class="kv"><dt>色彩資訊</dt><dd>' + (isRaw(it) ? '讀自原檔（RAW）' : '讀自原檔') + '</dd></dl></section>';
  }

  // 詳細資訊（僅影片且有測速結果）
  const sp = it.speeds;
  const details = isV && sp
    ? '<details class="dt"' + (S.detOpen ? ' open' : '') + ' data-key="detail"><summary>詳細資訊<svg class="ic" aria-hidden="true"><use href="#i-chev"/></svg></summary>' +
      '<dl class="kv"><dt>硬解測速</dt><dd class="num">' + (sp.hw != null ? esc(sp.hw) + 'x' : '不可用') + '</dd>' +
      '<dt>軟解測速</dt><dd class="num">' + (sp.sw != null ? esc(sp.sw) + 'x' : '不可用') + '</dd>' +
      '<dt>判斷來源</dt><dd>' + (it.decisionCached ? '沿用上次紀錄（未重新測速）' : '本次量測') + '</dd>' +
      '<dt>規則</dt><dd>硬解 1.5x 以上或軟解 2x 以上即直接預覽原檔；都不夠則建立代理檔。測速只解前 3 秒。</dd>' +
      '<dt>格式</dt><dd>' + esc(mediaMeta(it)) + '</dd></dl></details>'
    : '';

  const reasonHtml = it.reason
    ? '<p class="body-t">' + esc(it.reason) + '</p>'
    : '<p class="muted">尚未完成判斷。</p>';

  box.innerHTML = errHtml +
    '<div class="ins-name">' + esc(it.name) + '</div>' +
    '<div class="ins-meta">' + esc(mediaMeta(it)) + '</div>' +
    '<section class="sec"><div class="stline"><i class="dot ' + l.tone + '"></i><span>' + esc(l.full) + '</span></div>' +
      '<p class="desc">' + esc(desc) + '</p>' +
      (judge ? '<p class="hint">' + esc(judge) + '</p>' : '') + progress + extra +
      (it.warning ? '<p class="hint">' + esc(it.warning) + '</p>' : '') +
      (acts ? '<div class="acts">' + acts + '</div>' : '') + '</section>' +
    '<section class="sec"><h3>判斷原因</h3>' + reasonHtml + reMeasure + '</section>' +
    '<section class="sec"><h3>預覽來源</h3>' + srcHtml + '</section>' +
    proxySec + colourSec + details;
  const d = $('details.dt', box);
  if (d) d.addEventListener('toggle', () => { S.detOpen = d.open; });
}

function renderViewer () {
  const it = sel();
  $('#empty').hidden = S.items.length > 0;
  const stage = $('#stageWrap'), card = $('#msgCard'), badge = $('#badge'), ph = $('#ph'), chip = $('#tbChip');
  if (!it) {
    $('#tbName').textContent = '未選取素材';
    chip.hidden = true; stage.hidden = true; card.hidden = true; badge.hidden = true; ph.hidden = true;
    return;
  }
  $('#tbName').textContent = it.name;
  const l = label(it);
  chip.hidden = false;
  $('#tbDot').className = 'dot ' + l.tone;
  $('#tbState').textContent = l.full;

  if (it.state === 'unsupported') {
    stage.hidden = true; badge.hidden = true; ph.hidden = true; card.hidden = false;
    card.innerHTML = '<p class="h2">無法播放此檔案</p><p>' + esc(it.reason || '此檔案無法解碼。') + '</p>' +
      '<p>請確認檔案能在其他播放器開啟；若檔案已損壞，請重新取得原檔後再匯入。</p>' +
      '<div class="acts"><button type="button" class="btn btn--out" data-act="remove" data-id="' + esc(it.id) + '">從清單移除</button></div>';
    return;
  }
  if (isJudging(it)) {
    stage.hidden = true; badge.hidden = true; ph.hidden = true; card.hidden = false;
    card.innerHTML = '<p class="h2">判斷播放路線中</p><p>' + esc(judgeText(it)) + '</p>';
    return;
  }

  layoutStage(it);
  ensureStage(it);
  if (S.stage.err) {
    stage.hidden = true; badge.hidden = true; ph.hidden = true; card.hidden = false;
    card.innerHTML = '<p class="h2">無法取得畫格</p><p>' + esc(S.stage.err) + '</p>';
    return;
  }
  card.hidden = true;
  stage.hidden = false; ph.hidden = false;
  const proxyOn = it.preview === 'proxy' && !!it.proxy;
  badge.hidden = false;
  badge.className = 'badge' + (proxyOn ? ' badge--proxy' : '');
  badge.innerHTML = (proxyOn ? '<svg class="ic" aria-hidden="true"><use href="#i-warn"/></svg>' : '') +
    '<span>' + esc(proxyOn ? '預覽來源：代理檔（半解析度）· 匯出仍用原檔' : '預覽來源：原檔') + '</span>';
  drawStage();
}

function renderFooter () {
  const n = S.items.length;
  const direct = S.items.filter(i => i.state === 'direct').length;
  const ready = S.items.filter(i => i.state === 'proxy').length;
  const need = S.items.filter(i => ['no-proxy', 'fallback', 'unsupported', 'cancelled'].includes(i.state)).length;
  $('#fSum').textContent = n ? '已匯入 ' + n + ' 項 · 可直接播放 ' + direct + ' · 代理就緒 ' + ready + ' · 需要處理 ' + need : '尚未匯入素材';
}
function renderEmpty () {
  const ok = S.tools.ok;
  $('#toolWarn').hidden = ok;
  $('#toolWarnText').textContent = ok ? '' : S.tools.message;
  $$('[data-act="import"]').forEach(b => { b.disabled = !ok; });
}
function applyBars () {
  $$('[data-pct]').forEach(el => { el.style.width = el.dataset.pct + '%'; });
}

/* 焦點保留：重新渲染後回到原本的控制項；找不到就回到素材清單的選取列 */
function keyOf (el) { return el.dataset.key || (el.dataset.act ? el.dataset.act + '#' + (el.dataset.id || '') : null); }
function visible (el) { return el.getClientRects().length > 0 && !el.disabled; }
function renderAll () {
  if (!find(S.selId)) S.selId = S.items.length ? S.items[0].id : null; // 素材由引擎事件加入時，自動選第一項
  const a = document.activeElement;
  const panel = a && a.closest ? a.closest('[data-panel]') : null;
  const pname = panel ? panel.dataset.panel : null;
  const k = a && a !== document.body ? keyOf(a) : null;
  renderList(); renderHeader(); renderInspector(); renderViewer(); renderFooter(); renderEmpty();
  applyBars();
  if (!k) return;
  const root = pname ? document.querySelector('[data-panel="' + pname + '"]') : null;
  let target = null;
  if (root) target = $$('[data-act],[data-key]', root).find(el => keyOf(el) === k && visible(el)) || null;
  if (!target) target = $$('#list [aria-current="true"]').find(visible) || null;
  if (target) target.focus({ preventScroll: true });
}
// 引擎變化很頻繁：合併成較少的重新渲染；按住滑鼠時延後，避免按鈕在 mousedown 與 click 之間被換掉。
function scheduleRender () {
  if (S.pointer) { S.deferred = true; return; }
  if (S.timer) return;
  S.timer = setTimeout(() => { S.timer = 0; renderAll(); }, 120);
}
function announce (text) { $('#live').textContent = text; }

/* 資料同步 */
function upsert (item) {
  const i = S.items.findIndex(x => sameId(x.id, item.id));
  if (i >= 0) S.items[i] = item; else S.items.push(item);
}
async function refresh () {
  S.items = await api.list();
  if (S.selId != null && !find(S.selId)) S.selId = S.items.length ? S.items[0].id : null;
  pruneThumbs();
}

/* 動作 */
async function attempt (fn) {
  S.error = '';
  try {
    await fn();
    await refresh();
  } catch (err) {
    S.error = errText(err);
    announce(S.error);
  }
  renderAll();
}
async function addPaths (paths) {
  if (!S.tools.ok || !paths || !paths.length) return;
  await attempt(async () => {
    const added = await api.add(paths);
    if (added && added.length) S.selId = added[0].id;
  });
}
async function importFiles () {
  let paths = [];
  try { paths = await api.openFiles(); } catch (err) { S.error = errText(err); renderAll(); return; }
  await addPaths(paths);
}

function openDlg (it) {
  S.dlgId = it.id;
  const size = mb(it.proxy && it.proxy.bytes);
  $('#dlgB').textContent = '只會刪除快取中的代理檔' + (size ? '（約 ' + size + ' MB）' : '') + '。原檔不會被刪除。刪除後若要用代理檔預覽，需要重新建立。';
  $('#scrim').hidden = false;
  $('#scrim [data-act="dlg-cancel"]').focus();
}
function closeDlg () { $('#scrim').hidden = true; S.dlgId = null; }

async function act (name, id) {
  const it = id != null ? find(id) : sel();
  switch (name) {
    case 'import': return importFiles();
    case 'queue': S.popOpen = !S.popOpen; return renderAll();
    case 'select': if (it) { S.selId = it.id; S.error = ''; } return renderAll();
    case 'dlg-cancel': closeDlg(); return renderAll();
    case 'dlg-confirm': {
      const t = find(S.dlgId);
      closeDlg();
      if (t) return attempt(() => api.deleteProxy(t.id));
      return renderAll();
    }
    case 'delproxy': if (it && it.proxy && !isJudging(it)) openDlg(it); return renderAll();
    case 'cancel': return it && attempt(() => api.cancel(it.id));
    case 'build': return it && attempt(() => api.buildProxy(it.id));
    case 'remeasure': return it && attempt(() => api.remeasure(it.id));
    case 'remove': return it && attempt(() => api.remove(it.id));
    case 'src-original': return it && it.preview === 'proxy' && attempt(() => api.setPreview(it.id, 'original'));
    case 'src-proxy': return it && it.state === 'proxy' && it.preview !== 'proxy' && attempt(() => api.setPreview(it.id, 'proxy'));
  }
}

/* 事件 */
document.addEventListener('pointerdown', () => { S.pointer = true; }, true);
const release = () => { S.pointer = false; if (S.deferred) { S.deferred = false; scheduleRender(); } };
document.addEventListener('pointerup', release, true);
document.addEventListener('pointercancel', release, true);
document.addEventListener('click', e => {
  if (S.popOpen && !e.target.closest('#qPanel,[data-act="queue"]')) { S.popOpen = false; renderAll(); }
  const b = e.target.closest('[data-act]');
  if (!b || b.disabled) return;
  act(b.dataset.act, b.dataset.id);
});
document.addEventListener('dragenter', e => { e.preventDefault(); document.body.classList.add('dragging'); });
document.addEventListener('dragover', e => { e.preventDefault(); });
document.addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
document.addEventListener('drop', e => {
  e.preventDefault();
  document.body.classList.remove('dragging');
  const paths = api.takeDroppedPaths();
  if (paths.length) addPaths(paths);
});
document.addEventListener('keydown', e => {
  const scrim = $('#scrim');
  if (!scrim.hidden) {
    if (e.key === 'Escape') { closeDlg(); renderAll(); return; }
    if (e.key === 'Tab') {
      const f = $$('#dlg button');
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
    return;
  }
  if (e.key === 'Escape' && S.popOpen) { S.popOpen = false; renderAll(); $('#qBtn').focus(); }
});
new ResizeObserver(() => {
  const it = sel();
  if (it && !$('#stageWrap').hidden) { layoutStage(it); drawStage(); }
}).observe($('#viewer'));

/* 啟動 */
async function init () {
  try {
    S.tools = await api.status();
  } catch (err) {
    S.tools = { ok: false, message: errText(err) };
  }
  api.onChange(item => { upsert(item); scheduleRender(); });
  try {
    S.items = await api.list();
    if (S.items.length) S.selId = S.items[0].id;
  } catch (err) {
    S.error = errText(err);
  }
  renderAll();
}
init();
})();
