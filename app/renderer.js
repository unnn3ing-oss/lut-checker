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
let exportBusy = false, exportCancelReq = false; // 照片匯出狀態（一次只能一個）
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
  photo: { id: null, ready: false, loading: false, token: 0, err: '', dims: new Map(), info: new Map() }, // 照片（GPU）：載入狀態、尺寸與色彩資訊
  thumbs: new Map(), thumbReq: new Set(),
  pointer: false, deferred: false, timer: 0,
  gpu: { ok: false, message: '', api: null }, // WebGPU 繪製（影片）；不可用時只顯示靜態畫格
  port: null, // 與主程序的播放通道（MessagePort）
  loop: false, // 循環播放（全域設定）
  raw: false, // 按住看原始（調色暫時關閉）
  tab: 'grade', // 右側面板：資訊或調色
  pos: new Map(), // 素材 id -> 目前張數（切換素材後保留）
  media: new Map(), // 素材 id -> { total, fps, width, height }，來自播放通道
  still: { key: '' }, // 目前 GPU 畫格對應的位置鍵，避免重複請求
  play: newPlay()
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
    case 'transcoding':
      if (S.play.playing) return { short: '播放中，轉檔暫停', full: '播放中，轉檔暫停', tone: 'busy' };
      return { short: '轉代理 ' + pct(it) + '%', full: '轉代理中 ' + pct(it) + '%', tone: 'busy' };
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
/* 照片（GPU）：photo:get 取得 16-bit 資料後交給 GPU；切換素材時以序號忽略過期的載入。 */
const isPhotoItem = it => !!it && it.state === 'photo';
const photoReady = it => !!it && S.photo.id === it.id && S.photo.ready;
function ensurePhoto (it) {
  // 不重新請求的情況：載入中、已失敗（等待重新選取才再試，避免重試迴圈）、或已在 GPU 上且仍是目前的畫面
  if (S.photo.id === it.id) {
    if (S.photo.loading || S.photo.err) return;
    if (S.photo.ready && frameOwned(it)) return;
  }
  const token = ++S.photo.token;
  S.photo.id = it.id; S.photo.ready = false; S.photo.loading = true; S.photo.err = '';
  api.photoGet(it.id).then(d => {
    if (token !== S.photo.token) return;
    S.photo.loading = false;
    S.photo.dims.set(String(it.id), { w: d.width, h: d.height });
    S.photo.info.set(String(it.id), { kind: d.kind, icc: d.icc || '', warning: d.warning || '' });
    // 載入完成前已切換到其他素材：不寫入 GPU（會蓋掉其他畫面），之後重新選取時再載入
    if (!sameId(S.selId, it.id)) { S.photo.ready = false; return; }
    if (!S.gpu.api) throw new Error('此環境沒有 WebGPU，無法顯示照片');
    S.gpu.api.loadPhoto(d.codes, d.width, d.height);
    S.still.key = ''; // GPU 的輸入緩衝已改為照片，影片靜態畫格需要重新產生
    S.gpu.frameId = it.id;
    S.photo.ready = true;
    // 上傳後一定要重新繪製：否則若調色設定的回覆比照片先到，之後不會再有繪製，畫面會停在空白
    presentSoon();
    const c = $('#gpuStage');
    c.width = d.width; c.height = d.height;
    loadGrade();
    renderAll();
  }).catch(err => {
    if (token !== S.photo.token) return;
    S.photo.loading = false;
    S.photo.err = frameErr(err);
    announce('無法讀取照片：' + S.photo.err);
    renderAll();
  });
}
function renderPhoto (it) {
  const stage = $('#stageWrap'), card = $('#msgCard'), badge = $('#badge'), ph = $('#ph');
  const canvas2d = $('#stage'), gpuCanvas = $('#gpuStage');
  if (!S.gpu.ok) {
    // 沒有 WebGPU：2D 預覽（engine.frame 的 PNG），不調色
    ensureStage(it);
    canvas2d.hidden = false; gpuCanvas.hidden = true;
    if (S.stage.err) {
      stage.hidden = true; badge.hidden = true; ph.hidden = true; card.hidden = false;
      card.innerHTML = '<p class="h2">無法取得畫格</p><p>' + esc(S.stage.err) + '</p>';
      return;
    }
    card.hidden = true; stage.hidden = false; ph.hidden = true;
    badge.hidden = false; badge.className = 'badge'; badge.innerHTML = '<span>靜態照片 · 原檔 · 無 WebGPU，不套用調色</span>';
    layoutStage(it);
    drawStage();
    return;
  }
  ensurePhoto(it);
  if (S.photo.err && sameId(S.photo.id, it.id)) {
    stage.hidden = true; badge.hidden = true; ph.hidden = true; card.hidden = false;
    card.innerHTML = '<p class="h2">無法讀取照片</p><p>' + esc(S.photo.err) + '</p>';
    return;
  }
  canvas2d.hidden = true; gpuCanvas.hidden = false;
  card.hidden = true; stage.hidden = false;
  layoutStage(it);
  const ready = photoReady(it);
  ph.hidden = ready; ph.textContent = '讀取照片中…';
  const info = S.photo.info.get(String(it.id));
  badge.hidden = false; badge.className = 'badge';
  badge.innerHTML = '<span>' + esc('靜態照片 · 原檔 · ' + (info && info.kind === 'raw' ? '相機 RAW（ACES AP0 解碼）' : 'sRGB')) + '</span>';
}

function layoutStage (it) {
  const v = $('#viewer'), W = v.clientWidth - 48, H = v.clientHeight - 64;
  if (W <= 0 || H <= 0) return;
  const s = it && it.source;
  const pd = it && it.state === 'photo' ? S.photo.dims.get(String(it.id)) : null;
  let ar = pd && pd.w && pd.h ? pd.w / pd.h : s && s.width && s.height ? s.width / s.height : 16 / 9;
  if (!pd && isQuarterTurn(it)) ar = 1 / ar;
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
  if (S.thumbs.has(k) || S.thumbReq.has(k) || thumbFailed.has(k) || (!it.source && !isPhotoItem(it)) || isJudging(it) || it.state === 'unsupported') return;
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
    }).catch(err => { if (errText(err).indexOf('CANCELLED') < 0) thumbFailed.add(k); }).finally(() => {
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

// 素材多選（批次套用用）：PICK.ids 保存素材編號的字串形式；anchor 為範圍選取的起點。
const PICK = { ids: new Set(), anchor: null };
// 清單重繪後把焦點放回同一個選取按鈕（鍵盤操作不會掉到頁面開頭）
function refocusPick (id) {
  requestAnimationFrame(() => {
    const el = Array.from(document.querySelectorAll('#list .pick')).find(x => String(x.dataset.id) === String(id));
    if (el) el.focus();
  });
}
function pickToggle (id) {
  const k = String(id);
  if (PICK.ids.has(k)) PICK.ids.delete(k); else PICK.ids.add(k);
  PICK.anchor = k;
  renderAll();
  refocusPick(id);
}
function pickRange (id) {
  const a = PICK.anchor == null ? -1 : S.items.findIndex(i => sameId(i.id, PICK.anchor));
  const b = S.items.findIndex(i => sameId(i.id, id));
  if (b < 0) return;
  if (a < 0) { PICK.ids.add(String(id)); PICK.anchor = String(id); renderAll(); refocusPick(id); return; }
  const lo = Math.min(a, b), hi = Math.max(a, b);
  for (let i = lo; i <= hi; i++) PICK.ids.add(String(S.items[i].id));
  renderAll();
  refocusPick(id);
}
const batchTargets = () => S.items.filter(i => PICK.ids.has(String(i.id)) && !sameId(i.id, S.selId));
function setDlgMsg (id, text, tone) {
  const el = $(id);
  el.textContent = text;
  el.hidden = !text;
  el.className = 'hint' + (tone === 'danger' ? ' danger' : '') + (id === '#batchMsg' ? ' pre' : '');
}
async function runBatch () {
  const src = S.selId, targets = batchTargets();
  if (src == null || !GR.g || !gradeCurrent(find(src)) || !targets.length) return;
  if (GR.busy) { setDlgMsg('#batchMsg', '請稍候，調色設定仍在更新。', 'danger'); return; }
  const opts = { exp: $('#bxExp').checked, k: $('#bxK').checked, tint: $('#bxK').checked, lut: $('#bxLut').checked };
  if (!opts.exp && !opts.k && !opts.lut) return;
  GR.busy = true;
  renderGradePanel();
  try {
    const res = await api.gradeBatch(src, targets.map(t => t.id), opts, haveKey());
    const seq = ++GR.seq;
    receive(src, 'batch', seq, res.view);
    const lines = [];
    const done = res.applied.filter(a => a.changed).length, same = res.applied.length - done;
    lines.push('已套用到 ' + done + ' 項' + (same ? '（另 ' + same + ' 項已與來源相同）' : '') + '。復原一次即可還原整批。');
    for (const a of res.applied) for (const n of a.notes) lines.push(a.name + '：' + n);
    for (const k of res.skipped) lines.push('略過 ' + k.name + '：' + k.reason);
    setDlgMsg('#batchMsg', lines.join('\n'), res.skipped.length || res.applied.some(a => a.notes.length) ? 'warn' : '');
    announce('已套用到 ' + done + ' 項素材');
  } catch (err) {
    setDlgMsg('#batchMsg', errText(err), 'danger');
    announce('套用失敗：' + errText(err));
  } finally {
    GR.busy = false;
    if (GR.queue) pump();
    renderGradePanel();
  }
}

/* 渲染 */
function renderList () {
  $('#railCount').textContent = S.items.length + ' 項';
  const ul = $('#list');
  if (!S.items.length) { ul.innerHTML = '<li class="rail-empty">尚未匯入素材</li>'; return; }
  // 縮圖請求在 renderList 結束後才啟動，此時 S.items 已是最新狀態
  // 已不存在的素材從選取集合移除
  for (const k of Array.from(PICK.ids)) if (!S.items.some(i => sameId(i.id, k))) PICK.ids.delete(k);
  ul.innerHTML = S.items.map(it => {
    const l = label(it), cur = sameId(it.id, S.selId), picked = PICK.ids.has(String(it.id));
    thumbFor(it);
    return '<li class="mrow' + (picked ? ' picked' : '') + '">' +
      '<button type="button" class="media" data-act="select" data-id="' + esc(it.id) + '"' + (cur ? ' aria-current="true"' : '') + '>' +
      '<span class="thumb"><canvas data-thumb="' + esc(it.id) + '"></canvas></span>' +
      '<span class="mtxt"><span class="mname">' + esc(it.name) + '</span><span class="mmeta">' + esc(mediaMeta(it)) + '</span>' +
      '<span class="mstate"><i class="dot ' + l.tone + '"></i><span>' + esc(l.short) + '</span></span></span>' +
      '</button>' +
      '<button type="button" class="pick" data-act="pick" data-id="' + esc(it.id) + '" aria-pressed="' + (picked ? 'true' : 'false') + '" aria-label="選取 ' + esc(it.name) + '"' + (cur ? ' title="目前素材（作為來源）"' : '') + '></button>' +
      '</li>';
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
    summary = S.play.playing
      ? '播放中，轉檔暫停'
      : '轉代理中 ' + pct(enc) + '%' + (eta != null ? ' · 約 ' + fmtMS(eta) + ' 後完成' : '');
    summary += active.length > 1 ? ' · 另 ' + (active.length - 1) + ' 項' : '';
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
  const it = sel(), box = $('#pInfo');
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
      desc = S.play.playing ? '播放中，轉檔已暫停，播放結束後會繼續建立代理檔。' : '正在建立半解析度代理檔。可以繼續處理其他素材。';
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
    const pi = S.photo.info.get(String(it.id)) || {};
    colourSec = '<section class="sec"><h3>色彩資訊</h3><dl class="kv"><dt>解碼</dt><dd>' + (isRaw(it) ? '相機 RAW：線性，ACES AP0（LibRaw -o 6）' : 'sRGB（非 sRGB 描述檔會顯示警告）') +
      '</dd><dt>色彩描述檔</dt><dd>' + esc(pi.icc || '未內嵌（視為 sRGB）') + '</dd></dl>' +
      (pi.warning ? '<p class="hint">' + esc(pi.warning) + '</p>' : '') + '</section>';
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
  const canvas2d = $('#stage'), gpuCanvas = $('#gpuStage');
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

  if (isPhotoItem(it)) return renderPhoto(it);
  layoutStage(it);
  const gpu = gpuMode(it);
  const P = S.play;
  canvas2d.hidden = gpu;
  gpuCanvas.hidden = !gpu;
  let err = '';
  if (gpu) {
    if (P.error && sameId(P.errorItem, it.id) && !P.playing) err = P.error;
    else if (!P.playing && !P.pending && !P.waiting) requestStillIfNeeded(it);
  } else {
    ensureStage(it);
    err = S.stage.err;
  }
  if (err) {
    stage.hidden = true; badge.hidden = true; ph.hidden = true; card.hidden = false;
    card.innerHTML = '<p class="h2">無法取得畫格</p><p>' + esc(err) + '</p>';
    return;
  }
  card.hidden = true;
  stage.hidden = false; ph.hidden = false;
  ph.textContent = gpu && P.playing && sameId(P.item, it.id) ? '播放畫格（非色彩基準）' : '靜態畫格（非色彩基準）';
  const proxyOn = it.preview === 'proxy' && !!it.proxy;
  badge.hidden = false;
  badge.className = 'badge' + (proxyOn ? ' badge--proxy' : '');
  badge.innerHTML = (proxyOn ? '<svg class="ic" aria-hidden="true"><use href="#i-warn"/></svg>' : '') +
    '<span>' + esc(proxyOn ? '預覽來源：代理檔（半解析度）· 匯出仍用原檔' : '預覽來源：原檔') + '</span>';
  if (!gpu) drawStage();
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
  // 選取改變：照片的錯誤訊息清除（重新選取時才會再試一次）；切換離開仍在載入的照片時結束其解碼
  const selKey = S.selId == null ? '' : String(S.selId);
  if (selKey !== S.photo.lastSel) {
    S.photo.lastSel = selKey;
    S.photo.err = '';
    if (S.photo.loading && S.photo.id != null && String(S.photo.id) !== selKey) {
      S.photo.token++; S.photo.loading = false;
      api.photoCancel(S.photo.id).catch(() => {});
    }
  }
  checkPlayTarget();
  const a = document.activeElement;
  const panel = a && a.closest ? a.closest('[data-panel]') : null;
  const pname = panel ? panel.dataset.panel : null;
  const k = a && a !== document.body ? keyOf(a) : null;
  renderList(); renderHeader(); renderInspector(); renderViewer(); renderTransport(); renderFooter(); renderEmpty();
  loadGrade(); renderGradePanel();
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
    case 'select':
      PICK.ids.clear(); PICK.anchor = it ? String(it.id) : null; // 一般點選：清除多選，只保留目前素材
      if (it && !sameId(it.id, S.selId)) { stopPlayback(false); S.selId = it.id; S.error = ''; }
      return renderAll();
    case 'pick': if (it) pickToggle(it.id); return;
    case 'play': togglePlay(); return renderAll();
    case 'step-back': stepFrame(-1); return renderAll();
    case 'step-fwd': stepFrame(1); return renderAll();
    case 'loop': toggleLoop(); return renderAll();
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
    case 'src-original': if (it && it.preview === 'proxy') { stopPlayback(true); return attempt(() => api.setPreview(it.id, 'original')); } return;
    case 'src-proxy': if (it && it.state === 'proxy' && it.preview !== 'proxy') { stopPlayback(true); return attempt(() => api.setPreview(it.id, 'proxy')); } return;
  }
}

/* 播放（WebGPU）：主程序解碼成原始影格，經 MessagePort 送來；這裡依時鐘顯示，每張處理完回傳確認（ack）。
   同時只有一個播放；靜態畫格（單張）也走同一條路徑，讓檢視區與播放的顏色一致。 */
const PLAY_PREROLL = 3; // 開始播放前先緩衝的張數
const SEEK_DELAY = 100; // 拖曳時序列 seek 的最短間隔（毫秒）
function newPlay () {
  return {
    playing: false, pending: false, waiting: false, mode: '', run: 0, item: null, srcKey: '',
    width: 0, height: 0, fps: 24, total: 0, hw: false,
    queue: [], started: false, ended: false, seg: -1, segStart: 0, shown: -1, dropped: 0, raf: 0, rx: [],
    notice: '', error: '', errorItem: null, scrubbing: false, seekTimer: 0, seekTo: null,
    stillBusy: false, // 單張畫格要求尚未完成（拖曳時等它完成，再送最新位置）
  };
}
const mediaOf = it => (it && S.media.get(String(it.id))) || null;
const posOf = it => (it && S.pos.get(String(it.id))) || 0;
const srcKeyOf = it => [it.preview || '', it.proxy ? 'p' : 'o'].join('|');
const stillKeyOf = (it, pos) => [it.id, srcKeyOf(it), pos].join('|');
const busyPlay = () => S.play.playing || S.play.pending || S.play.waiting;
// 可以按播放的素材：已判斷（有來源），或判斷中（播放會等待判斷完成）。
const canPlayItem = it => !!it && it.state !== 'photo' && it.state !== 'unsupported' && (!!it.source || isJudging(it));
// 有底部播放列的素材：影片（非照片、非無法播放）
const transportOn = it => !!it && it.state !== 'photo' && it.state !== 'unsupported' && (!!it.source || isJudging(it));
// 檢視區用 WebGPU 畫格：WebGPU 可用、影片、已判斷
const gpuMode = it => S.gpu.ok && !!it && !!it.source && it.state !== 'photo' && it.state !== 'unsupported' && !isJudging(it);
function tcOf (frame, fps) {
  const n = Math.max(1, Math.round(fps || 24));
  const f = Math.max(0, Math.floor(frame));
  const s = Math.floor(f / n);
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60, f % n].map(v => String(v).padStart(2, '0')).join(':');
}
function sendPort (msg) { if (S.port) S.port.postMessage(msg); return !!S.port; }
function ackFrame (run) { sendPort({ t: 'ack', run }); }
function cancelRaf () { if (S.play.raf) cancelAnimationFrame(S.play.raf); S.play.raf = 0; }

// 開始串流播放（從第 frame 張）。判斷中會由主程序等待，完成後自動開始。
function playFrom (frame) {
  const it = sel(), P = S.play;
  if (!canPlayItem(it)) return;
  if (!S.port || !S.gpu.ok) return;
  cancelRaf();
  P.playing = false; P.waiting = false; P.pending = true; P.mode = 'stream';
  P.item = it.id; P.srcKey = srcKeyOf(it); P.queue = []; P.started = false; P.ended = false;
  P.shown = -1; P.dropped = 0; P.error = ''; P.errorItem = null; P.notice = ''; P.run = 0; // 舊的影格不再顯示
  S.pos.set(String(it.id), frame);
  S.still.key = '';
  sendPort({ t: 'start', id: it.id, frame, loop: S.loop });
}

// 單張畫格（暫停時顯示、拖曳與逐格移動用）。
function requestStill (frame) {
  const it = sel(), P = S.play;
  if (!gpuMode(it) || !S.port) return;
  cancelRaf();
  P.playing = false; P.pending = false; P.waiting = false; P.mode = 'still';
  P.item = it.id; P.srcKey = srcKeyOf(it); P.error = ''; P.errorItem = null; P.run = 0;
  S.still.key = stillKeyOf(it, frame);
  P.stillBusy = true;
  sendPort({ t: 'start', id: it.id, frame, count: 1 });
}
function requestStillIfNeeded (it) {
  const pos = posOf(it);
  if (S.still.key === stillKeyOf(it, pos)) return;
  if (!S.port) return;
  const P = S.play;
  if (!sameId(P.item, it.id)) { P.dropped = 0; P.error = ''; P.errorItem = null; }
  P.item = it.id; P.srcKey = srcKeyOf(it); P.mode = 'still'; P.run = 0;
  S.still.key = stillKeyOf(it, pos);
  P.stillBusy = true;
  sendPort({ t: 'start', id: it.id, frame: pos, count: 1 });
}

// 停止播放（暫停）。keepPos：保留目前張數（切換來源時）。
function stopPlayback (keepPos) {
  const P = S.play;
  if (!busyPlay()) return;
  const it = find(P.item);
  if (keepPos && it && P.shown >= 0) S.pos.set(String(it.id), P.shown);
  sendPort({ t: 'stop' });
  cancelRaf();
  P.playing = false; P.pending = false; P.waiting = false;
  P.queue = []; P.run = 0; P.stillBusy = false;
  // 畫面上的最後一張若就是目前位置，才算已顯示；否則清空，讓下次重新請求
  if (it) S.still.key = P.shown >= 0 && P.shown === posOf(it) ? stillKeyOf(it, P.shown) : '';
  presentSoon(); // 暫停後回到 exact 路徑（畫面上的最後一張重新以高精度繪製）
}

function finishPlayback () {
  const P = S.play;
  cancelRaf();
  P.playing = false; P.run = 0;
  const it = find(P.item);
  if (it && P.shown >= 0) { S.pos.set(String(it.id), P.shown); S.still.key = stillKeyOf(it, P.shown); }
  renderAll();
  presentSoon();
  announce('播放結束');
}

// 依播放時鐘顯示影格：每張在 n／fps 秒時顯示；落後時只顯示最新的一張，略過的算掉格。
function tick (now) {
  const P = S.play;
  P.raf = 0;
  if (!P.playing) return;
  if (!P.started) {
    if (P.queue.length < PLAY_PREROLL && !P.ended) { P.raf = requestAnimationFrame(tick); return; }
    P.started = true;
  }
  let show = null;
  while (P.queue.length) {
    const f = P.queue[0];
    if (f.n === 0 && f.seg !== P.seg) { P.seg = f.seg; P.segStart = now; } // 新一輪（循環）從這張開始計時
    const due = P.segStart + (f.n * 1000) / P.fps;
    if (due > now) break;
    P.queue.shift();
    if (show) { P.dropped++; ackFrame(show.run); }
    show = f;
  }
  if (show) {
    // 落後超過 250 毫秒：以現在為新的時間起點，之後的影格不會一次追趕
    if (now - (P.segStart + (show.n * 1000) / P.fps) > 250) P.segStart = now - (show.n * 1000) / P.fps;
    presentStream(show);
  }
  if (!P.queue.length && P.ended) return finishPlayback();
  if (P.playing) P.raf = requestAnimationFrame(tick);
}

// 診斷：每秒收到的影格數（滑動視窗 1 秒）
function noteReceived () {
  const now = performance.now(), t = S.play.rx;
  t.push(now);
  while (t.length && now - t[0] > 1000) t.shift();
}
function recvFps () {
  const now = performance.now(), t = S.play.rx;
  while (t.length && now - t[0] > 1000) t.shift();
  return t.length;
}

function presentStream (f) {
  const P = S.play;
  S.gpu.api.upload(f.buf, P.width, P.height);
  S.gpu.frameId = P.item;
  presentFrame();
  P.shown = f.abs;
  S.pos.set(String(P.item), f.abs);
  ackFrame(f.run);
  renderTransport();
}

// 主程序送來的訊息
function onPlayMsg (m) {
  const P = S.play;
  if (!m || typeof m !== 'object') return;
  switch (m.t) {
    case 'waiting':
      P.waiting = true; P.pending = false; P.item = m.id; P.errorItem = null;
      renderAll(); announce('判斷完成後會自動開始播放');
      return;
    case 'started': {
      P.waiting = false; P.pending = false; P.run = m.run; P.item = m.id; P.error = ''; P.errorItem = null; P.notice = '';
      P.width = m.width; P.height = m.height; P.fps = m.fps || 24; P.total = m.total || 0; P.hw = !!m.hardware;
      S.media.set(String(m.id), { total: m.total || 0, fps: m.fps || 24, width: m.width, height: m.height });
      const c = $('#gpuStage');
      c.width = m.width; c.height = m.height;
      if (S.gpu.api) S.gpu.api.setColour({ range: m.colour && m.colour.range, space: m.colour && m.colour.space, height: m.height });
      if (m.count === 1) {
        P.mode = 'still'; P.playing = false;
      } else {
        P.mode = 'stream'; P.playing = true; P.started = false; P.ended = false; P.queue = []; P.seg = -1; P.dropped = 0; P.rx = [];
        cancelRaf();
        P.raf = requestAnimationFrame(tick);
      }
      renderAll();
      return;
    }
    case 'frame':
      if (m.run !== P.run) { ackFrame(m.run); return; } // 過期的影格：只確認，不顯示
      noteReceived();
      if (P.mode === 'still') {
        S.gpu.api.upload(m.buf, P.width, P.height);
        S.gpu.frameId = P.item;
        presentFrame();
        P.shown = m.abs;
        S.pos.set(String(P.item), m.abs);
        ackFrame(m.run);
        P.stillBusy = false;
        renderTransport();
        flushSeek();
        return;
      }
      P.queue.push(m);
      return;
    case 'end':
      if (m.run !== P.run) return;
      P.ended = true;
      if (P.mode === 'stream' && P.playing && !P.queue.length) finishPlayback();
      return;
    case 'notice':
      if (m.run === P.run || !m.run) { P.notice = m.text || ''; renderTransport(); }
      return;
    case 'error':
      if (m.run !== P.run && m.run !== 0) return;
      P.error = m.text || '播放失敗';
      P.errorItem = P.item;
      P.stillBusy = false;
      cancelRaf();
      P.playing = false; P.pending = false; P.waiting = false; P.queue = []; P.run = 0;
      renderAll();
      announce(P.error);
      return;
  }
}

// 素材被切換、移除，或預覽來源改變時停止播放（來源改變時保留張數）。
function checkPlayTarget () {
  const P = S.play;
  if (!busyPlay()) return;
  const it = sel();
  if (!it || !sameId(it.id, P.item)) return stopPlayback(false);
  if (it.state === 'unsupported' || it.state === 'photo') return stopPlayback(false);
  if (P.srcKey && srcKeyOf(it) !== P.srcKey) { stopPlayback(true); S.still.key = ''; return; }
}

function togglePlay () {
  if (busyPlay()) return stopPlayback(true);
  const it = sel(), m = mediaOf(it);
  let f = posOf(it);
  if (m && m.total && f >= m.total - 1) f = 0; // 已在結尾：從頭開始
  playFrom(f);
}
function stepFrame (delta) {
  const it = sel();
  if (!transportOn(it) || !gpuMode(it)) return;
  if (busyPlay()) stopPlayback(true);
  const m = mediaOf(it);
  const max = m && m.total ? m.total - 1 : Infinity;
  const f = Math.min(max, Math.max(0, posOf(it) + delta));
  S.pos.set(String(it.id), f);
  requestStill(f);
}
function toggleLoop () {
  S.loop = !S.loop;
  announce(S.loop ? '已開啟循環播放' : '已關閉循環播放');
  if (S.play.playing) playFrom(S.play.shown >= 0 ? S.play.shown : posOf(sel()));
}
// 拖曳播放位置：限制送出頻率；播放中重新開始，暫停時顯示該張。
function scheduleSeek (frame) {
  const P = S.play;
  P.seekTo = frame;
  if (P.seekTimer) return;
  P.seekTimer = setTimeout(() => { P.seekTimer = 0; flushSeek(); }, SEEK_DELAY);
}
// 送出拖曳的最新位置。暫停時若上一張還沒完成，等它完成後（onPlayMsg 的 frame）再送，不累積請求。
function flushSeek () {
  const P = S.play;
  if (P.seekTo == null) return;
  if (!busyPlay() && P.stillBusy) return;
  const target = P.seekTo;
  P.seekTo = null;
  const it = sel();
  if (!it) return;
  S.pos.set(String(it.id), target);
  if (busyPlay()) playFrom(target);
  else requestStill(target);
  renderAll();
}

// 底部播放列：只更新文字與狀態，不重建按鈕（保留鍵盤焦點）。
function renderTransport () {
  const it = sel(), bar = $('#transport');
  const on = transportOn(it);
  bar.hidden = !on;
  if (!on) return;
  const P = S.play, ok = S.gpu.ok, m = mediaOf(it);
  const here = P.playing && sameId(P.item, it.id);
  const busy = here || (busyPlay() && sameId(P.item, it.id));
  const pos = here && P.shown >= 0 ? P.shown : posOf(it);
  const fps = m ? m.fps : 24, total = m ? m.total : 0;
  const can = ok && canPlayItem(it);
  const playBtn = $('#tPlay');
  playBtn.disabled = !can;
  playBtn.setAttribute('aria-label', busy ? '暫停' : '播放');
  playBtn.title = (busy ? '暫停' : '播放') + '（Space）';
  $('#tPlayIc').setAttribute('href', busy ? '#i-pause' : '#i-play');
  $('#tPrev').disabled = !ok || !total;
  $('#tNext').disabled = !ok || !total;
  const sc = $('#tScrub');
  sc.disabled = !ok || !total;
  sc.max = String(Math.max(0, total - 1));
  if (!P.scrubbing) sc.value = String(pos);
  $('#tTc').textContent = tcOf(pos, fps);
  $('#tTotal').textContent = total ? tcOf(total, fps) : '--:--:--:--';
  $('#tFrame').textContent = total ? '第 ' + (pos + 1) + ' 格 / ' + total : '—';
  const loop = $('#tLoop');
  loop.disabled = !ok;
  loop.setAttribute('aria-pressed', String(S.loop));
  let status;
  if (!ok) status = S.gpu.message;
  else if (P.error && sameId(P.errorItem, it.id)) status = P.error;
  else if (P.waiting && sameId(P.item, it.id)) status = '判斷完成後自動開始播放';
  else if (P.pending && sameId(P.item, it.id)) status = '準備播放中';
  else if (here) status = '播放中' + (P.hw ? '（硬解）' : '');
  else if (!it.source) status = '判斷完成後才能播放';
  else status = '已暫停';
  if (here && P.notice) status += ' · ' + P.notice;
  const st = $('#tStat');
  if (here && ok) {
    // 播放中的診斷：收到的影格速率、GPU 每張畫面的時間、掉格數／總格數
    const g = S.gpu.api ? S.gpu.api.stats() : null;
    const gpuText = g && g.ms != null ? ' · GPU ' + g.ms.toFixed(g.ms < 10 ? 1 : 0) + ' ms' : '';
    status += ' · ' + recvFps() + '/' + (P.fps || '?') + ' fps' + gpuText + ' · 掉格 ' + P.dropped + '/' + (P.total || total);
  }
  st.textContent = status + (ok && sameId(P.item, it.id) && P.dropped && !here ? ' · 掉格 ' + P.dropped : '');
  st.className = 'tstat' + (ok && sameId(P.item, it.id) && P.dropped ? ' warn' : '');
}

// 鍵盤：不搶走按鈕與輸入框的按鍵。空白鍵播放／暫停，←→ 逐格，L 循環。
// 焦點在按鈕上時，← → 與 L 仍然生效；空白鍵在素材清單的按鈕上也生效（其他按鈕保留原生的空白鍵行為）。
// 輸入框、滑桿與可編輯區域不攔截。長按的空白鍵與 L 不重複觸發。
function transportKey (e) {
  if (e.metaKey || e.ctrlKey || e.altKey) return false;
  if (!S.port && !S.gpu.ok) return false;
  const t = e.target && e.target.closest ? e.target : null;
  if (t && t.closest('input,textarea,select,[contenteditable="true"]')) return false;
  if (!transportOn(sel())) return false;
  const isSpace = e.key === ' ' || e.key === 'Spacebar';
  if (isSpace && t && t.closest('button') && !t.closest('.media')) return false;
  let handled = true;
  switch (e.key) {
    case ' ': case 'Spacebar': if (!e.repeat) togglePlay(); break;
    case 'ArrowLeft': stepFrame(-1); break;
    case 'ArrowRight': stepFrame(1); break;
    case 'l': case 'L': if (!e.repeat) toggleLoop(); break;
    default: handled = false;
  }
  if (handled) { e.preventDefault(); renderAll(); }
  return handled;
}

// 拖曳位置（滑桿）
(function bindScrub () {
  const sc = $('#tScrub');
  sc.addEventListener('pointerdown', () => { S.play.scrubbing = true; });
  document.addEventListener('pointerup', () => { S.play.scrubbing = false; }, true);
  document.addEventListener('pointercancel', () => { S.play.scrubbing = false; }, true);
  sc.addEventListener('input', () => {
    const it = sel();
    if (!it || !gpuMode(it)) return;
    const f = Number(sc.value) || 0;
    S.pos.set(String(it.id), f);
    scheduleSeek(f);
    renderTransport();
  });
})();

/* 調色（右側面板）：設定由主程序保存與計算；這裡只送出變更、套用回傳的 GPU 參數並更新顯示。
   面板的控制項是靜態的，數值只在沒有焦點時更新，拖曳時不會被重建。 */
const GP = {
  exp: { min: -5, max: 5, step: 0.1, dec: 1, def: 0, label: '曝光', fmt: v => (v > 0 ? '+' : '') + v.toFixed(1) },
  k: { min: 2000, max: 12000, step: 50, dec: 0, label: '色溫', fmt: v => v + 'K' },
  tint: { min: -100, max: 100, step: 1, dec: 0, def: 0, label: '色調', fmt: v => (v > 0 ? '+' : '') + v },
};
const INPUT_NAME = { 'slog3-cine': 'S-Log3/S-Gamut3.Cine', 'slog3-s3': 'S-Log3/S-Gamut3', rec709: 'Rec.709', srgb: 'sRGB', raw: '相機 RAW' };
const LUT_CLS_NAME = { scene: '場景型', output: '輸出型', display: '顯示域' };
const LUT_SPACE_NAME = { acescct: 'ACEScct', 'slog3-sgamut3cine': 'S-Log3 S-Gamut3.Cine', 'slog3-sgamut3': 'S-Log3 S-Gamut3', display: '顯示值' };
const SUGGEST_TEXT = '建議：S-Log3/S-Gamut3.Cine（僅供參考，需由你確認）';
// 調色狀態：g 為主程序回傳的設定；grading 表示目前畫面是否套用調色（已確認且參數可用）
const GR = { id: null, g: null, canUndo: false, grading: false, err: '', errKind: '', msg: '', tone: '', dragging: {}, dragCp: {}, seq: 0, busy: false, queue: null };

const haveKey = () => (S.gpu.api ? S.gpu.api.lutKey() : null);
const dirtyGrade = g => !!g && (g.exp !== 0 || g.k !== g.shot || g.tint !== 0 || !!g.lut);
const isCur = id => !!GR.id && sameId(GR.id, id);
const gradeCurrent = it => !!it && isCur(it.id);
// GPU 上的畫格屬於哪一個素材：只有屬於目前素材的畫格才套用調色
const frameOwned = it => !!it && S.gpu.frameId != null && sameId(S.gpu.frameId, it.id);

// 畫面上的調色只看目前素材：已確認、參數可用、畫格屬於這個素材，且沒有按住看原始。
// 模式：未確認或按住看原始為 raw；播放中或拖曳滑桿時為 lut（3D LUT，每張畫面一次查表）；其餘（暫停且穩定）為 exact。
const dragging = () => !!(GR.dragging.exp || GR.dragging.k || GR.dragging.tint);
function presentFrame () {
  if (!S.gpu.api) return;
  const it = sel();
  const graded = !!(GR.grading && gradeCurrent(it) && frameOwned(it) && !S.raw);
  const mode = !graded ? 'raw' : (S.play.playing || dragging()) ? 'lut' : 'exact';
  S.gpu.api.present({ mode });
}
// 調色相關的重繪合併到下一個動畫影格（同一個影格內多次變更只繪製一次，也只烘焙一次）
function presentSoon () {
  if (S.presentRaf) return;
  S.presentRaf = requestAnimationFrame(() => { S.presentRaf = 0; presentFrame(); });
}

function gradeLockReason () {
  const it = sel();
  if (!it) return '尚未選取素材';
  if (it.state === 'photo') {
    if (!S.gpu.ok) return S.gpu.message || '此環境沒有 WebGPU，無法調色';
    if (S.photo.err && sameId(S.photo.id, it.id)) return '照片無法讀取，不能調色';
    return photoReady(it) ? '' : '照片載入中…';
  }
  if (it.state === 'unsupported') return '無法播放的檔案不能調色';
  if (isJudging(it) || !it.source) return '判斷完成後才能調色';
  if (!S.gpu.ok) return S.gpu.message || '此環境沒有 WebGPU，無法調色';
  if (!gradeCurrent(it) || !GR.g) return '正在讀取調色設定…';
  return '';
}

// 送出一個調色請求。每次請求有序號：只有最新的回覆會更新面板與參數；過期的回覆只把 LUT 資料交給 GPU。
function send (id, kind, fn) {
  const seq = ++GR.seq;
  return fn().then(view => receive(id, kind, seq, view)).catch(err => {
    if (seq !== GR.seq || !isCur(id)) return;
    GR.err = errText(err); GR.errKind = kind; announce(GR.err); renderGradePanel();
  });
}

function receive (id, kind, seq, view) {
  const gpu = S.gpu.api, gp = view.gpu || {};
  if (seq !== GR.seq || !isCur(id)) {
    if (gpu && gp.luts) gpu.setGrade({ params: null, luts: gp.luts, lutKey: gp.lutKey, lutDomain: gpu.domainFor(view.grade && view.grade.input) });
    return;
  }
  // GPU 上的 LUT 與主程序不同，又沒有附上資料：要求完整資料後再套用（主程序會附上 LUT，不會無限重試）
  if (gpu && !gp.luts && gp.lutKey !== 'none' && gp.lutKey !== gpu.lutKey()) {
    return send(id, kind, () => api.gradeGet(id, null));
  }
  if (gpu) gpu.setGrade({ params: gp.params || null, luts: gp.luts || null, lutKey: gp.lutKey, lutDomain: gpu.domainFor(view.grade && view.grade.input) });
  // 匯出用的調色快照（與預覽同一組參數與 LUT）
  if (gp.lutKey === 'none') S.photo.lutSnap = null;
  else if (gp.luts) S.photo.lutSnap = { luts: gp.luts, key: gp.lutKey };
  S.photo.snap = gp.params ? { params: gp.params.slice(), luts: gp.lutKey === 'none' ? null : (S.photo.lutSnap && S.photo.lutSnap.key === gp.lutKey ? S.photo.lutSnap.luts : null), lutKey: gp.lutKey, lutDomain: window.CglGpu.domainFor(view.grade && view.grade.input), id: id } : null;
  GR.g = view.grade;
  GR.canUndo = !!view.canUndo;
  GR.err = gp.error || '';
  GR.errKind = GR.err ? 'grade' : '';
  GR.grading = !!gp.params && !gp.error && view.grade.confirmed;
  presentSoon();
  renderGradePanel();
}

const gradeCall = (id, kind, fn) => send(id, kind, fn);

// 面板的設定變更：同一時間只送出一個請求；送出中的新值會合併成最後一筆（例如拖曳時只保留最新的數值）。
function gSet (patch, checkpoint, kind = 'grade') {
  const id = GR.id;
  if (!id || !GR.g || gradeLockReason()) return;
  GR.msg = ''; GR.tone = '';
  if (GR.busy) {
    const q = GR.queue && sameId(GR.queue.id, id) ? GR.queue : { id, patch: {}, checkpoint: false, kind };
    Object.assign(q.patch, patch);
    q.checkpoint = q.checkpoint || !!checkpoint;
    GR.queue = q;
    return;
  }
  GR.busy = true;
  return send(id, kind, () => api.gradeSet(id, patch, { checkpoint: !!checkpoint, haveKey: haveKey() })).finally(pump);
}
function pump () {
  GR.busy = false;
  const q = GR.queue;
  GR.queue = null;
  if (q && isCur(q.id)) gSet(q.patch, q.checkpoint, q.kind);
}
/* 照片匯出：快照（素材與調色參數）→ 主程序讀取原始解析度 → 分段 GPU 調色（與預覽同一路徑）→ 分段寫回 16-bit → 完成或取消 */
function exportAvailable (it) {
  const sn = S.photo.snap;
  return !!it && it.state === 'photo' && photoReady(it) && !!sn && sameId(sn.id, it.id) && (sn.lutKey === 'none' || !!sn.luts);
}
function syncExportForm () {
  const fmt = (document.querySelector('input[name=expFmt]:checked') || {}).value;
  $('#expQBox').hidden = fmt !== 'jpeg';
}
function setExportProg (pct, text) {
  $('#expProg').value = Math.max(0, Math.min(100, pct));
  $('#expProgText').textContent = text;
}
// 對話框共用：焦點限制在對話框內（Tab 循環）、Escape 交給 onEscape、其餘按鍵不傳到全域快捷鍵（原生控制項的預設行為照常）。
let expReturnFocus = null, lrReturnFocus = null;
function modalFocusables (dlgSel) {
  return Array.from($(dlgSel).querySelectorAll('button:not([disabled]), input:not([disabled])')).filter(el => el.offsetParent !== null);
}
function modalKeys (e, scrimSel, dlgSel, onEscape) {
  if ($(scrimSel).hidden) return;
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onEscape(); return; }
  if (e.key === 'Tab') {
    const f = modalFocusables(dlgSel);
    if (f.length) {
      const first = f[0], last = f[f.length - 1], cur = document.activeElement;
      const inside = $(dlgSel).contains(cur);
      if (e.shiftKey && (cur === first || !inside)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (cur === last || !inside)) { e.preventDefault(); first.focus(); }
    }
  }
  e.stopPropagation();
}
function expKeyGuard (e) {
  modalKeys(e, '#expScrim', '#expDlg', () => {
    if (exportBusy) { if (!$('#expCancel').disabled) $('#expCancel').click(); }
    else closeExport();
  });
}
function lrKeyGuard (e) { modalKeys(e, '#lrScrim', '#lrDlg', closeLr); }
function openExport () {
  if (exportBusy || !exportAvailable(sel())) return;
  $('#expErr').hidden = true;
  $('#expProgBox').hidden = true;
  syncExportForm();
  expReturnFocus = document.activeElement;
  $('#expScrim').hidden = false;
  // 初始焦點放在格式選項（不是匯出按鈕）：避免空白鍵或 Enter 直接以預設值開始匯出
  (document.querySelector('input[name=expFmt]:checked') || $('#expGo')).focus();
}
function closeExport () {
  if (exportBusy) return;
  $('#expScrim').hidden = true;
  if (expReturnFocus && expReturnFocus.isConnected) expReturnFocus.focus();
  expReturnFocus = null;
}
function openLr () {
  const it = sel();
  if (!it || !GR.g || !gradeCurrent(it)) { gradeMsg('請先選取素材，再建立 LUT。', 'warn'); return; }
  setDlgMsg('#lrSaveMsg', '', '');
  setDlgMsg('#lrLoadMsg', '', '');
  lrReturnFocus = document.activeElement;
  $('#lrScrim').hidden = false;
  $('#lrSave').focus();
}
function closeLr () {
  $('#lrScrim').hidden = true;
  if (lrReturnFocus && lrReturnFocus.isConnected) lrReturnFocus.focus();
  lrReturnFocus = null;
}
async function lrSaveChart () {
  setDlgMsg('#lrSaveMsg', '正在產生色卡…', '');
  try {
    const r = await api.lutChart();
    setDlgMsg('#lrSaveMsg', r.cancelled ? '' : '已儲存：' + r.name, '');
  } catch (err) { setDlgMsg('#lrSaveMsg', errText(err), 'danger'); }
}
async function lrLoadChart () {
  const it = sel();
  if (!it || !GR.g) return;
  setDlgMsg('#lrLoadMsg', '', '');
  try {
    const res = await api.lutFromChart(it.id, haveKey());
    if (res.cancelled) return;
    const seq = ++GR.seq;
    receive(it.id, 'lut', seq, res);
    closeLr();
    gradeMsg('已建立 ' + res.lrName + '，並套用為顯示域 LUT。');
    announce('已建立 LUT：' + res.lrName);
  } catch (err) { setDlgMsg('#lrLoadMsg', errText(err), 'danger'); }
}
// Lightroom preset（.xmp）：以近似方式轉成顯示域 LUT；結果列出已套用與未支援的項目。報告只顯示在產生它的素材上，且目前 LUT 仍是它產生的那一個。
function renderXmpReport (g) {
  const rep = GR.xmpRep;
  const show = !!(rep && GR.id != null && sameId(rep.id, GR.id) && g && g.lut && g.lut.name === rep.lutName);
  $('#xmpReport').hidden = !show;
  if (!show) return;
  $('#xmpApplied').textContent = rep.applied.length ? rep.applied.join('、') : '沒有可套用的設定（preset 為空，或強度為 0）';
  const ul = $('#xmpIgnored');
  ul.replaceChildren();
  if (!rep.ignored.length) {
    const li = document.createElement('li'); li.textContent = '沒有'; ul.appendChild(li);
  }
  for (const it of rep.ignored) {
    const li = document.createElement('li'); li.textContent = it.name + '：' + it.reason; ul.appendChild(li);
  }
}
function showXmpResult (id, res) {
  const seq = ++GR.seq;
  receive(id, 'lut', seq, res);
  const rep = res.xmpReport;
  if (rep) {
    GR.xmpRep = { ...rep, id };
    renderXmpReport(GR.g);
    const m = '已套用 ' + rep.name + '（強度 ' + rep.strength + '%），為顯示域 LUT（近似）。';
    gradeMsg(m); announce(m);
  }
}
async function openXmp () {
  const it = sel();
  if (!it || !GR.g) return;
  setDlgMsg('#xmpMsg', '', '');
  try {
    const res = await api.presetXmp(it.id, Number($('#xmpStrength').value), haveKey());
    if (res.cancelled) return;
    showXmpResult(it.id, res);
  } catch (err) { setDlgMsg('#xmpMsg', errText(err), 'danger'); }
}
async function loadXmpDropped (file) {
  const it = sel();
  if (!it || !GR.g) { announce('請先選擇素材，再拖入 .xmp preset'); return; }
  setDlgMsg('#xmpMsg', '', '');
  try {
    const res = await api.presetXmpFile(it.id, file, Number($('#xmpStrength').value), haveKey());
    showXmpResult(it.id, res);
  } catch (err) { setDlgMsg('#xmpMsg', errText(err), 'danger'); }
}
// 強度滑桿放開時才重新產生（一次歷史紀錄）；拖曳中只更新數字
async function changeXmpStrength () {
  const it = sel();
  if (!it || !GR.g || !GR.g.preset) return;
  setDlgMsg('#xmpMsg', '', '');
  try {
    const res = await api.presetStrength(it.id, Number($('#xmpStrength').value), haveKey());
    if (res.xmpReport) showXmpResult(it.id, res);
    else renderGradePanel();
  } catch (err) { setDlgMsg('#xmpMsg', errText(err), 'danger'); }
}
function exportShowErr (text) {
  $('#expErr').textContent = text;
  $('#expErr').hidden = false;
}
async function runExport () {
  const it = sel();
  if (exportBusy || !exportAvailable(it)) return;
  const sn = S.photo.snap; // 凍結：之後切換素材或改參數都不影響這次匯出
  const fmt = document.querySelector('input[name=expFmt]:checked').value;
  const size = document.querySelector('input[name=expSize]:checked').value;
  const quality = Number($('#expQ').value);
  exportBusy = true; exportCancelReq = false;
  $('#expGo').disabled = true; $('#expErr').hidden = true; $('#expProgBox').hidden = false;
  setExportProg(0, '準備中…');
  let token = null, gpu = null;
  try {
    const begun = await api.exportBegin({ id: it.id, format: fmt, quality, size });
    if (begun.cancelled) return;
    token = begun.token;
    const W = begun.width, H = begun.height;
    gpu = await window.CglGpu.create(document.createElement('canvas'), { shaders: S.gpu.shaders });
    gpu.setGrade({ params: sn.params, luts: sn.luts, lutKey: sn.lutKey, lutDomain: sn.lutDomain });
    // 欄分塊：每塊最寬 4096 px，所有紋理與緩衝都低於 WebGPU 預設的 8192 上限與 128 MB 綁定上限。
    // 調色是逐像素的，分塊不影響結果。每塊在錯誤範圍內執行，任何 GPU 錯誤都會中止匯出。
    const TILE_W = 4096;
    const tileW = Math.min(W, TILE_W);
    // 每段至多 2^21 像素：工作群組（64 執行緒）約 32768 個，低於 WebGPU 每維 65535 的上限
    const rowsPer = Math.max(1, Math.floor(2097152 / tileW));
    for (let y = 0; y < H; y += rowsPer) {
      if (exportCancelReq) throw Object.assign(new Error('已取消匯出'), { cancelled: true });
      const n = Math.min(rowsPer, H - y);
      const out = new Uint16Array(n * W * 3);
      for (let x = 0; x < W; x += tileW) {
        if (exportCancelReq) throw Object.assign(new Error('已取消匯出'), { cancelled: true });
        const tw = Math.min(tileW, W - x);
        const codes = await api.exportRead(token, y, n, x, tw);
        await gpu.scoped(async () => {
          gpu.loadPhoto(codes, tw, n);
          await gpu.readback({ mode: 'exact' }); // 調色結果寫入 bufB（與預覽同一個精確路徑；8-bit 結果不使用）
          const f = await gpu.readbackFloat('graded');
          for (let i = 0; i < n * tw; i++) {
            const px = Math.floor(i / tw), col = i - px * tw;
            const o = (px * W + x + col) * 3;
            for (let c = 0; c < 3; c++) {
              const v = Math.round(f[i * 4 + c] * 65535);
              out[o + c] = v < 0 ? 0 : v > 65535 ? 65535 : v;
            }
          }
        });
      }
      await api.exportWrite(token, y, n, out);
      setExportProg((y + n) / H * 100, Math.round((y + n) / H * 100) + '%');
    }
    const done = await api.exportFinish(token);
    token = null;
    setExportProg(100, '完成');
    announce('已匯出照片：' + done.name);
    $('#expScrim').hidden = true;
  } catch (err) {
    if (token) { await api.exportCancel(token).catch(() => {}); token = null; }
    if (err && err.cancelled) { setExportProg(0, '已取消'); announce('已取消匯出'); }
    else { exportShowErr(errText(err)); announce('匯出失敗：' + errText(err)); }
  } finally {
    if (gpu) { try { gpu.destroy(); } catch (_) { /* 裝置已遺失 */ } }
    exportBusy = false; exportCancelReq = false;
    $('#expGo').disabled = false; $('#expCancel').disabled = false;
    renderGradePanel();
  }
}

function gradeMsg (text, tone) { GR.msg = text; GR.tone = tone || ''; GR.err = ''; GR.errKind = ''; renderGradePanel(); }

// 切換素材時讀取該素材的設定（讀取完成前不套用調色）
function loadGrade () {
  const it = sel();
  if (!it || gradeCurrent(it)) return;
  // 沒有 GPU 或照片：不讀取設定（GPU 就緒後會再讀）
  if (!S.gpu.ok) { GR.id = null; GR.g = null; GR.grading = false; GR.busy = false; GR.queue = null; return; }
  GR.id = it.id; GR.g = null; GR.canUndo = false; GR.grading = false; GR.err = ''; GR.errKind = ''; GR.msg = ''; GR.tone = '';
  GR.busy = false; GR.queue = null; GR.dragging = {}; GR.dragCp = {};
  send(it.id, 'grade', () => api.gradeGet(it.id, haveKey()));
}

function renderTabs () {
  $('#tabInfo').setAttribute('aria-pressed', String(S.tab === 'info'));
  $('#tabGrade').setAttribute('aria-pressed', String(S.tab === 'grade'));
  $('#pInfo').hidden = S.tab !== 'info';
  $('#pGrade').hidden = S.tab !== 'grade';
}

function renderGradePanel () {
  renderTabs();
  const it = sel(), g = GR.g, lock = gradeLockReason(), dis = !!lock;
  const ready = !lock && !!g;
  const msgEl = $('#gMsg');
  let text = '', tone = '';
  if (lock) { text = lock; tone = 'warn'; }
  else if (GR.err && GR.errKind === 'grade') { text = GR.err; tone = 'warn'; }
  else if (it && it.state === 'photo' && (S.photo.info.get(String(it.id)) || {}).warning) { text = S.photo.info.get(String(it.id)).warning; tone = 'warn'; }
  else if (GR.msg) { text = GR.msg; tone = GR.tone; }
  else if (g && g.mediaNote) { text = g.mediaNote; tone = 'warn'; }
  else if (g && !g.confirmed) { text = '尚未確認輸入色彩空間，目前不套用調色。'; tone = 'warn'; }
  msgEl.textContent = text;
  msgEl.className = 'gmsg' + (tone ? ' ' + tone : '');
  // 輸入色彩空間
  const confirmed = !!(g && g.confirmed);
  $('#inDot').className = 'dot ' + (confirmed ? '' : 'warn');
  const photo = !!it && it.state === 'photo';
  $('#inStatus').textContent = !g ? '—' : photo ? '自動：' + INPUT_NAME[g.input] + '（依素材決定，不需確認）' : confirmed ? '已確認：' + INPUT_NAME[g.input] : '未確認，目前為暫定設定';
  $('#inSuggest').textContent = photo ? '' : SUGGEST_TEXT;
  $('#inSuggest').hidden = photo;
  $('#inRadios').hidden = photo;
  $('#inActs').hidden = photo;
  $$('input[name=inSp]').forEach(r => { r.checked = !!g && r.value === g.input; r.disabled = !ready; });
  const btn = $('#btnConfirm');
  btn.disabled = !ready || confirmed;
  btn.textContent = confirmed ? '已確認' : '確認輸入色彩空間';
  btn.className = 'btn ' + (confirmed ? 'btn--out' : 'btn--pri');
  // 照片匯出（照片才顯示）
  $('#photoExportSec').hidden = !photo;
  $('#btnExport').disabled = !exportAvailable(it) || exportBusy;
  // 基本調整
  $('#n-shot').disabled = !ready;
  if (document.activeElement !== $('#n-shot')) $('#n-shot').value = g ? g.shot : '';
  for (const k of ['exp', 'k', 'tint']) {
    const p = GP[k], v = g ? g[k] : p.def || 0;
    $('#s-' + k).disabled = !ready;
    $('#n-' + k).disabled = !ready;
    // 滑桿：只有指標拖曳中才不覆寫（鍵盤、復原、重設都會同步）；數字欄：正在輸入時不覆寫
    if (!GR.dragging[k]) $('#s-' + k).value = v;
    if (document.activeElement !== $('#n-' + k)) $('#n-' + k).value = g ? v.toFixed(p.dec) : '';
    const rb = document.querySelector('[data-greset="' + k + '"]');
    rb.disabled = !ready || (k === 'k' ? g.k === g.shot : v === p.def);
  }
  // 3D LUT
  const l = g && g.lut;
  $('#btnLoad').disabled = !ready;
  $('#btnLrLut').disabled = !ready || !g;
  $('#btnXmp').disabled = !ready || !g;
  $('#xmpStrength').disabled = !ready || !g || !g.preset;
  if (g && g.preset && document.activeElement !== $('#xmpStrength')) { $('#xmpStrength').value = g.preset.strength; $('#xmpStrengthV').textContent = g.preset.strength; }
  renderXmpReport(g);
  // 套用到其他素材：有勾選其他素材時才顯示
  const targets = batchTargets();
  $('#batchSec').hidden = !targets.length || !g;
  $('#batchInfo').textContent = '已選 ' + targets.length + ' 項（不含目前素材）。只複製勾選的項目；不會複製輸入色彩空間或拍攝色溫。';
  $('#btnBatch').disabled = !targets.length || !(($('#bxExp').checked) || ($('#bxK').checked) || ($('#bxLut').checked)) || GR.busy || !ready;
  $('#btnLoad').textContent = l ? '更換 .cube' : '載入 .cube';
  $('#lutBox').hidden = !l;
  const lutErr = $('#lutErr');
  const showErr = GR.errKind === 'lut' && GR.err;
  lutErr.hidden = !showErr;
  lutErr.textContent = showErr ? GR.err : '';
  if (l) {
    $('#lutName').textContent = l.name;
    $('#lutSize').textContent = l.grid + ' × ' + l.grid + ' × ' + l.grid;
    $$('input[name=lutCls]').forEach(r => {
      r.checked = r.value === l.cls;
      r.disabled = !ready || (r.value === 'output' && g.input === 'rec709');
      r.closest('.opt').classList.toggle('is-dis', r.disabled);
    });
    const sp = l.cls && l.cls !== 'display';
    $('#lutSpaceBox').hidden = !sp;
    $('#lutDisplayNote').hidden = l.cls !== 'display';
    $$('input[name=lutSpace]').forEach(r => { r.checked = r.value === l.space; r.disabled = !ready; });
    const w = $('#lutWarn');
    if (g.lutNote) { w.textContent = g.lutNote; w.className = 'hint warn'; }
    else if (!l.cls) { w.textContent = '尚未選擇類型，LUT 不會套用。'; w.className = 'hint warn'; }
    else if (!l.space) { w.textContent = '請選擇這個 LUT 的輸入色彩空間，才會套用。'; w.className = 'hint warn'; }
    else { w.textContent = '已套用：' + LUT_CLS_NAME[l.cls] + '，輸入為 ' + LUT_SPACE_NAME[l.space] + '。'; w.className = 'hint'; }
  }
  $('#btnRemoveLut').disabled = !ready || !l;
  // 輸出
  let out = '未套用（待確認輸入色彩空間）', note = '確認輸入色彩空間後才會套用調色。';
  if (g && g.confirmed) {
    if (g.input === 'rec709') { out = '不做色調映射'; note = '來源已是 Rec.709，不再做色調映射。'; }
    else if (l && l.cls === 'output' && g.input !== 'rec709' && !g.lutNote) { out = '由輸出型 LUT 取代'; note = '輸出型 LUT 取代 ACES 輸出轉換。匯出仍使用原檔。'; }
    else { out = 'ACES 2.0 Rec.709'; note = '使用 ACES 2.0 將工作空間轉為 Rec.709 顯示。'; }
  }
  $('#outVal').textContent = out;
  $('#outNote').textContent = note;
  // 按住、復原、全部重設
  $('#btnHold').disabled = !ready;
  $('#btnHold').setAttribute('aria-pressed', String(!!S.raw));
  $('#btnUndo').disabled = !ready || !GR.canUndo;
  $('#btnResetAll').disabled = !ready || !dirtyGrade(g);
  $('#rawFlag').hidden = !S.raw;
  // 假設
  const c = (it && it.source && it.source.colour) || {};
  $('#aIn').textContent = g ? INPUT_NAME[g.input] + (confirmed ? '（已確認）' : '（未確認，暫定）') : '—';
  $('#aShot').textContent = g ? g.shot + 'K' : '—';
  $('#aK').textContent = g ? g.k + 'K' + (g.k === g.shot ? '（無變化）' : '') : '—';
  $('#aRange').textContent = isPhotoItem(it) ? '全範圍（16-bit）' : c.range === 'pc' ? '全範圍（pc）' : c.range === 'tv' ? '視訊範圍（tv）' : '未標記，暫以視訊範圍（tv）';
  $('#aOut').textContent = out;
  // 檢視區的輸入狀態
  const chip = $('#tbInput');
  const showChip = !!g && !lock;
  chip.hidden = !showChip;
  chip.className = 'chip' + (confirmed ? '' : ' chip--warn');
  $('#tbInputDot').className = 'dot ' + (confirmed ? '' : 'warn');
  $('#tbInputText').textContent = confirmed ? '輸入：' + INPUT_NAME[g.input] : '輸入未確認，未套用調色';
}

function setGradeParam (k, v, checkpoint) {
  const p = GP[k];
  v = Math.min(p.max, Math.max(p.min, v));
  v = Number((Math.round(v / p.step) * p.step).toFixed(p.dec));
  const patch = {};
  patch[k] = v;
  return gSet(patch, checkpoint);
}
function resetGradeParam (k) {
  if (!GR.g) return;
  if (k === 'k' ? GR.g.k === GR.g.shot : GR.g[k] === GP[k].def) return;
  const id = GR.id;
  gradeMsg(GP[k].label + '已重設' + (k === 'k' ? '為拍攝色溫 ' + GR.g.shot + 'K' : '') + '。可按「復原」還原。', 'ok');
  gradeCall(id, 'grade', () => api.gradeReset(id, k, haveKey()));
}
function undoGrade () {
  if (!GR.canUndo || !GR.id) return;
  const id = GR.id;
  gradeMsg('已復原上一步', 'ok');
  let skipped = [];
  gradeCall(id, 'grade', () => api.gradeUndo(id, haveKey()).then(v => { skipped = v.undoSkipped || []; return v; })).then(() => {
    if (!skipped.length) return;
    const m = '以下素材在套用後又被修改，未一併還原：' + skipped.join('、');
    gradeMsg(m, 'warn'); announce(m);
  });
}
function holdOn () { if (!S.raw) { S.raw = true; presentFrame(); renderAll(); } }
function holdOff () { if (S.raw) { S.raw = false; presentFrame(); renderAll(); } }

function bindGrade () {
  // 指標放開（或視窗失去焦點）時結束拖曳，面板改由主程序回覆的數值同步
  const endDrag = () => {
    const was = dragging();
    for (const k of ['exp', 'k', 'tint']) { GR.dragging[k] = false; GR.dragCp[k] = false; }
    if (was) presentSoon(); // 放開後回到 exact 路徑
  };
  document.addEventListener('pointerup', endDrag, true);
  document.addEventListener('pointercancel', endDrag, true);
  window.addEventListener('blur', () => { endDrag(); holdOff(); });
  $$('input[name=inSp]').forEach(r => r.addEventListener('change', () => {
    if (!GR.g || r.value === GR.g.input) return;
    gSet({ input: r.value }, true);
    gradeMsg('已改為 ' + INPUT_NAME[r.value] + '，需要重新確認。', 'warn');
  }));
  $('#btnExport').addEventListener('click', openExport);
  window.addEventListener('keydown', expKeyGuard, true); // 捕捉階段：先於文件層與元素層的全域快捷鍵
  window.addEventListener('keydown', lrKeyGuard, true);
  $('#btnBatch').addEventListener('click', runBatch);
  for (const id of ['#bxExp', '#bxK', '#bxLut']) $(id).addEventListener('change', renderGradePanel);
  $('#btnLrLut').addEventListener('click', openLr);
  $('#btnXmp').addEventListener('click', openXmp);
  $('#xmpStrength').addEventListener('input', e => { $('#xmpStrengthV').textContent = e.target.value; });
  $('#xmpStrength').addEventListener('change', changeXmpStrength);
  $('#lrSave').addEventListener('click', lrSaveChart);
  $('#lrLoad').addEventListener('click', lrLoadChart);
  $('#lrClose').addEventListener('click', closeLr);
  $('#expGo').addEventListener('click', runExport);
  $('#expCancel').addEventListener('click', () => { if (exportBusy) { exportCancelReq = true; $('#expCancel').disabled = true; setExportProg(Number($('#expProg').value), '正在取消…'); } else closeExport(); });
  $('#expQ').addEventListener('input', e => { $('#expQV').textContent = e.target.value; });
  $$('input[name=expFmt]').forEach(r => r.addEventListener('change', syncExportForm));
  $('#btnConfirm').addEventListener('click', () => {
    if (!GR.g || GR.g.confirmed) return;
    gSet({ confirmed: true }, true);
    gradeMsg('已確認輸入色彩空間：' + INPUT_NAME[GR.g.input] + '。', 'ok');
  });
  for (const k of ['exp', 'k', 'tint']) {
    const sl = $('#s-' + k), nb = $('#n-' + k), rb = document.querySelector('[data-greset="' + k + '"]');
    sl.addEventListener('pointerdown', () => { GR.dragging[k] = true; GR.dragCp[k] = false; });
    sl.addEventListener('input', () => {
      const cp = !GR.dragCp[k]; // 一次拖曳只記錄一個復原點
      GR.dragCp[k] = true;
      setGradeParam(k, Number(sl.value), cp);
    });
    sl.addEventListener('keydown', e => {
      if (!GR.g) return;
      const p = GP[k], cur = GR.g[k], big = e.shiftKey ? 10 : 1;
      let v;
      switch (e.key) {
        case 'ArrowRight': case 'ArrowUp': v = cur + p.step * big; break;
        case 'ArrowLeft': case 'ArrowDown': v = cur - p.step * big; break;
        case 'PageUp': v = cur + p.step * 10; break;
        case 'PageDown': v = cur - p.step * 10; break;
        case 'Home': v = p.min; break;
        case 'End': v = p.max; break;
        default: return;
      }
      e.preventDefault();
      setGradeParam(k, v, !e.repeat);
    });
    sl.addEventListener('dblclick', () => resetGradeParam(k));
    nb.addEventListener('change', () => {
      const v = parseFloat(nb.value);
      if (!isFinite(v)) { renderAll(); return; }
      setGradeParam(k, v, true);
    });
    rb.addEventListener('click', () => resetGradeParam(k));
  }
  $('#n-shot').addEventListener('change', e => {
    const v = parseFloat(e.target.value);
    if (!isFinite(v) || !GR.g) { renderAll(); return; }
    const shot = Math.round(Math.min(12000, Math.max(2000, v)) / 50) * 50;
    gSet({ shot }, true);
    gradeMsg('拍攝色溫設為 ' + shot + 'K。');
  });
  $('#btnLoad').addEventListener('click', () => {
    const it = sel();
    if (!it || !GR.id) return;
    gradeMsg('');
    gradeCall(GR.id, 'lut', () => api.lutOpen(GR.id)).then(() => {
      if (!GR.err && GR.g && GR.g.lut) gradeMsg('已載入 LUT：' + GR.g.lut.name + '。請選擇類型與輸入色彩空間後才會套用。', 'ok');
    });
  });
  $$('input[name=lutCls]').forEach(r => r.addEventListener('change', () => {
    if (!GR.g || !GR.g.lut || r.disabled) return;
    gSet({ lutCls: r.value }, true);
    gradeMsg('LUT 類型：' + LUT_CLS_NAME[r.value] + '。');
  }));
  $$('input[name=lutSpace]').forEach(r => r.addEventListener('change', () => {
    if (!GR.g || !GR.g.lut || r.disabled) return;
    gSet({ lutSpace: r.value }, true);
    gradeMsg('LUT 輸入色彩空間：' + LUT_SPACE_NAME[r.value] + '。');
  }));
  $('#btnRemoveLut').addEventListener('click', () => {
    if (!GR.id || !GR.g || !GR.g.lut) return;
    gradeMsg('已移除 LUT。');
    gradeCall(GR.id, 'grade', () => api.lutRemove(GR.id, haveKey()));
  });
  $('#btnResetAll').addEventListener('click', () => {
    if (!GR.g || !dirtyGrade(GR.g)) return;
    const id = GR.id;
    gradeMsg('已全部重設（曝光、色溫、色調、LUT）。拍攝色溫不變。可按「復原」還原。', 'ok');
    gradeCall(id, 'grade', () => api.gradeReset(id, 'all', haveKey()));
  });
  $('#btnUndo').addEventListener('click', undoGrade);
  const hold = $('#btnHold');
  hold.addEventListener('pointerdown', e => { e.preventDefault(); holdOn(); });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(t => hold.addEventListener(t, holdOff));
  hold.addEventListener('keydown', e => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); holdOn(); } });
  hold.addEventListener('keyup', e => { if (e.key === ' ' || e.key === 'Enter') holdOff(); });
  hold.addEventListener('blur', holdOff);
  $('#tabInfo').addEventListener('click', () => { S.tab = 'info'; renderAll(); });
  $('#tabGrade').addEventListener('click', () => { S.tab = 'grade'; renderAll(); });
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
  if (b.dataset.act === 'select' && (e.shiftKey || e.ctrlKey || e.metaKey)) {
    if (e.shiftKey) pickRange(b.dataset.id); else pickToggle(b.dataset.id);
    return;
  }
  act(b.dataset.act, b.dataset.id);
});
document.addEventListener('dragenter', e => { e.preventDefault(); document.body.classList.add('dragging'); });
document.addEventListener('dragover', e => { e.preventDefault(); });
document.addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
document.addEventListener('drop', e => {
  e.preventDefault();
  document.body.classList.remove('dragging');
  const paths = api.takeDroppedPaths();
  const xmps = paths.filter(p => /\.xmp$/i.test(p));
  const media = paths.filter(p => !/\.xmp$/i.test(p));
  if (media.length) addPaths(media);
  if (xmps.length) {
    if (S.tab !== 'grade') { S.tab = 'grade'; renderAll(); }
    loadXmpDropped(xmps[0]);
  }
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
  if (e.key === 'Escape' && S.popOpen) { S.popOpen = false; renderAll(); $('#qBtn').focus(); return; }
  const inText = e.target.matches && e.target.matches('input[type=number], input[type=text]');
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && !inText) { e.preventDefault(); undoGrade(); return; }
  if (e.key === '\\' && !inText && !e.repeat) { e.preventDefault(); holdOn(); return; }
  transportKey(e);
});
document.addEventListener('keyup', e => { if (e.key === '\\') holdOff(); });
// 素材清單按鈕上的空白鍵：放開時一併吞掉，避免觸發按鈕的點擊（與 keydown 的播放切換不重複）
document.addEventListener('keyup', e => {
  if ((e.key === ' ' || e.key === 'Spacebar') && e.target && e.target.closest && e.target.closest('.media')) e.preventDefault();
});
// 切到背景時停止播放（保留位置）
document.addEventListener('visibilitychange', () => {
  if (document.hidden && busyPlay()) { stopPlayback(true); renderAll(); }
});
new ResizeObserver(() => {
  const it = sel();
  if (it && !$('#stageWrap').hidden) { layoutStage(it); drawStage(); }
}).observe($('#viewer'));

/* 啟動 */
bindGrade();
window.addEventListener('message', e => {
  if (e.source !== window || !e.data || e.data.cgl !== 'player-port') return;
  const port = e.ports && e.ports[0];
  if (!port) return;
  S.port = port;
  port.onmessage = ev => onPlayMsg(ev.data);
  port.start();
  renderAll();
});
async function initGpu () {
  try {
    const shaders = await api.colorShaders();
    S.gpu.shaders = shaders;
    S.gpu.api = await window.CglGpu.create($('#gpuStage'), { onLost: onGpuLost, shaders });
    S.gpu.ok = true;
    S.gpu.message = '';
    GR.id = null; GR.g = null; GR.grading = false; GR.busy = false; GR.queue = null; S.gpu.frameId = null; // 新的 GPU 尚未有參數與畫格：重新讀取目前素材的設定
  } catch (err) {
    S.gpu.ok = false;
    S.gpu.message = '無法使用 WebGPU（' + errText(err) + '），只能預覽靜態畫格，不能播放。';
  }
  renderAll();
}
// 圖形裝置遺失：停止播放（保留位置）；第一次嘗試重建，之後再遺失就只能看靜態畫格。
function onGpuLost () {
  if (busyPlay()) stopPlayback(true);
  S.play.stillBusy = false;
  S.play.seekTo = null;
  S.still.key = '';
  S.photo.ready = false; S.photo.loading = false; S.photo.token++;
  S.gpu.ok = false;
  S.gpu.api = null;
  S.gpu.frameId = null;
  if (!S.gpu.retried) {
    S.gpu.retried = true;
    S.gpu.message = '圖形裝置已遺失，正在重建…';
    renderAll();
    initGpu();
    return;
  }
  S.gpu.message = '圖形裝置已遺失，只能預覽靜態畫格，不能播放。';
  renderAll();
}
async function init () {
  initGpu();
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
