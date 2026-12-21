const $ = (id) => document.getElementById(id);
let me = null;
let appState = null;
let socket = null;
let activeRole = 'leader';
let toastTimer;
let leaderHeartbeatTimer = null;
let zoomScale = 1;
let zoomX = 0;
let zoomY = 0;
let zoomDrag = null;
const zoomPointers = new Map();
let pinchStart = null;

function showToast(message) {
  const el = $('toast'); el.textContent = message; el.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
}
function setConnection(online) {
  const el = $('connection'); el.classList.toggle('online', online);
  el.innerHTML = `<i></i>${online ? 'متصل مباشرة' : 'انقطع الاتصال'}`;
}
async function api(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'حدث خطأ');
  return data;
}
function jsonOptions(method, body) { return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }; }
function showView(view) {
  ['loginView','leaderView','judgeView'].forEach(id => $(id).classList.add('hidden'));
  $(view).classList.remove('hidden');
  $('logoutBtn').classList.toggle('hidden', view === 'loginView');
  document.body.classList.toggle('login-screen', view === 'loginView');
  if (view === 'loginView') {
    $('loginActions').classList.remove('hidden');
    $('loginCard').classList.add('hidden');
    $('leaderLogin').classList.add('hidden');
    $('judgeLogin').classList.add('hidden');
    $('loginError').classList.add('hidden');
  }
}
function statusBadge(status) {
  const map = {
    passed: ['مجتازة','pass'], not_passed: ['غير مجتازة','fail'], tie: ['متساوي التقييم','tie'], pending: ['بانتظار التقييم','pending'],
    pass: ['مجتاز','pass'], fail: ['غير مجتاز','fail']
  };
  const [label, cls] = map[status] || map.pending;
  return `<span class="status ${cls}">${label}</span>`;
}
function connectSocket() {
  if (socket) socket.disconnect();
  socket = io();
  socket.on('connect', () => setConnection(true));
  socket.on('disconnect', () => setConnection(false));
  socket.on('state:changed', () => refreshState());
}
async function refreshState() {
  if (!me) return;
  try { appState = await api('/api/state'); render(); } catch (e) { showToast(e.message); }
}
async function refreshJudgeOptions() {
  const judges = await api('/api/judge-list');
  $('judgeSelect').innerHTML = '<option value="">اختر اسمك</option>' + judges.map(j => `<option value="${j.id}">${escapeHtml(j.name)}</option>`).join('');
}
function escapeHtml(value) { return String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
async function enter(user) {
  me = user;
  showView(user.role === 'leader' ? 'leaderView' : 'judgeView');
  connectSocket();
  if (leaderHeartbeatTimer) clearInterval(leaderHeartbeatTimer);
  if (user.role === 'leader') {
    try { await api('/api/leader/heartbeat', { method: 'POST' }); } catch (err) { showToast(err.message); }
    leaderHeartbeatTimer = setInterval(async () => {
      if (me?.role !== 'leader') return;
      try { await api('/api/leader/heartbeat', { method: 'POST' }); } catch (err) { showToast(err.message); }
    }, 15000);
  }
  await refreshState();
}
function render() {
  if (!appState) return;
  if (appState.role === 'leader') renderLeader(); else renderJudge();
}
function renderLeader() {
  const images = appState.images || [];
  const currentIndex = images.findIndex(i => i.id === appState.currentImageId);
  const current = currentIndex >= 0 ? images[currentIndex] : null;
  $('imageCount').textContent = `${images.length} / 50`;
  $('judgeCount').textContent = `${appState.judges.length} / 4`;
  $('judgeCountSmall').textContent = `${appState.judges.length}/4`;
  if ($('allowSecondLeader')) {
    $('allowSecondLeader').checked = !!appState.allowSecondLeader;
    $('leaderAccessBadge').textContent = appState.allowSecondLeader ? 'مفعّل' : 'غير مفعّل';
    $('leaderAccessBadge').classList.toggle('access-enabled', !!appState.allowSecondLeader);
  }
  $('currentNumber').textContent = current ? `الصورة رقم ${current.image_no}` : 'لا توجد صورة';
  $('slidePosition').textContent = current ? `${currentIndex + 1} / ${images.length}` : `0 / ${images.length}`;
  $('prevBtn').disabled = !current || currentIndex <= 0;
  $('nextBtn').disabled = !current || currentIndex >= images.length - 1;
  if (current) $('leaderImageStage').className = 'image-stage';
  else $('leaderImageStage').className = 'image-stage empty-stage';
  $('leaderImageStage').innerHTML = current
    ? `<img src="/image/${current.id}" alt="الصورة رقم ${current.image_no}">
       <button class="photo-delete-btn" type="button" data-delete-current-image="${current.id}" aria-label="حذف الصورة رقم ${current.image_no}" title="حذف هذه الصورة">×</button>`
    : '<div class="empty-icon">▧</div><strong>أضف الصور لبدء العرض</strong><span>يمكنك رفع 50 صورة كحد أقصى</span>';
  $('judgeList').innerHTML = appState.judges.length ? appState.judges.map(j => `<div class="judge-item"><div class="judge-name"><span class="judge-avatar">${escapeHtml(j.name.slice(0,1))}</span>${escapeHtml(j.name)}</div><div class="judge-actions"><button class="mini-btn" data-reset="${j.id}">تغيير الرمز</button><button class="mini-btn delete" data-delete="${j.id}">حذف</button></div></div>`).join('') : '<div class="muted-empty">لم تتم إضافة حكام بعد</div>';
  renderResults();
}
function renderResults() {
  const results = appState.results || [];
  if (!results.length) { $('resultsTable').innerHTML = '<div class="muted-empty">ستظهر النتائج بعد إضافة الصور والحكام.</div>'; return; }
  const judgeHeaders = appState.judges.map(j => `<th>${escapeHtml(j.name)}</th>`).join('');
  const rows = results.map(img => {
    const cells = appState.judges.map(j => {
      const vote = img.votes.find(v => v.judge_id === j.id);
      return `<td>${vote ? statusBadge(vote.value) : '<span class="vote-cell">—</span>'}</td>`;
    }).join('');
    const res = img.result;
    const resultLabel = res.status === 'passed' ? 'passed' : res.status === 'not_passed' ? 'not_passed' : res.status === 'tie' ? 'tie' : 'pending';
    const currentClass = img.id === appState.currentImageId ? 'current-row' : '';
    return `<tr class="${currentClass}"><td><span class="photo-number">الصورة ${img.image_no}</span></td>${cells}<td>${res.pass} مجتاز / ${res.fail} غير مجتاز</td><td>${statusBadge(resultLabel)}</td><td><button class="mini-btn" data-goto="${img.id}">عرض</button> <button class="mini-btn delete" data-delete-image="${img.id}">حذف</button></td></tr>`;
  }).join('');
  $('resultsTable').innerHTML = `<table class="results-table"><thead><tr><th>الصورة</th>${judgeHeaders}<th>الأصوات</th><th>النتيجة النهائية</th><th>تحكم</th></tr></thead><tbody>${rows}</tbody></table>`;
}
function renderJudge() {
  $('judgeWelcome').textContent = me.judgeName || '';
  const img = appState.currentImage;
  const ownVote = img ? appState.ownVotes.find(v => v.image_id === img.id) : null;
  $('judgeImageNumber').textContent = img ? `الصورة رقم ${img.image_no}` : 'بانتظار الليدر';
  $('judgeImageStage').className = img ? 'image-stage' : 'image-stage empty-stage';
  $('judgeImageStage').innerHTML = img ? `<img src="/image/${img.id}" alt="الصورة رقم ${img.image_no}" data-zoom-image style="cursor:zoom-in">` : '<div class="empty-icon">◷</div><strong>بانتظار عرض الصورة</strong><span>ستظهر الصورة هنا تلقائيًا عند انتقال الليدر إليها</span>';
  $('openZoomBtn').disabled = !img;
  $('passBtn').disabled = !img; $('failBtn').disabled = !img;
  $('passBtn').classList.toggle('selected', ownVote?.value === 'pass');
  $('failBtn').classList.toggle('selected', ownVote?.value === 'fail');
  $('myVoteStatus').innerHTML = ownVote ? `تم حفظ تقييمك: ${statusBadge(ownVote.value)}` : 'لم يتم تسجيل تقييمك لهذه الصورة بعد';
  const history = [...appState.ownVotes].sort((a,b) => a.image_id-b.image_id).map(v => {
    const image = appState.images.find(i => i.id === v.image_id);
    return image ? `<div class="history-chip"><b>الصورة ${image.image_no}</b>${statusBadge(v.value)}</div>` : '';
  }).join('');
  $('myHistoryList').innerHTML = history || '<div class="muted-empty">لا توجد تقييمات بعد.</div>';
}

document.querySelectorAll('.role-btn').forEach(btn => btn.addEventListener('click', async () => {
  activeRole = btn.dataset.role;
  $('loginActions').classList.add('hidden');
  $('loginCard').classList.remove('hidden');
  $('leaderLogin').classList.toggle('hidden', activeRole !== 'leader');
  $('judgeLogin').classList.toggle('hidden', activeRole !== 'judge');
  $('loginError').classList.add('hidden');
  if (activeRole === 'judge') await refreshJudgeOptions();
  const focusTarget = activeRole === 'leader' ? $('leaderPassword') : $('judgeSelect');
  focusTarget?.focus();
}));
$('loginBackBtn').addEventListener('click', () => {
  $('loginCard').classList.add('hidden');
  $('loginActions').classList.remove('hidden');
  $('loginError').classList.add('hidden');
  $('leaderPassword').value = '';
  $('judgePin').value = '';
});
$('leaderLogin').addEventListener('submit', async e => {
  e.preventDefault(); $('loginError').classList.add('hidden');
  try { const data = await api('/api/login/leader', jsonOptions('POST', { password: $('leaderPassword').value })); await enter(data.user); }
  catch (err) { $('loginError').textContent = err.message; $('loginError').classList.remove('hidden'); }
});
$('judgeLogin').addEventListener('submit', async e => {
  e.preventDefault(); $('loginError').classList.add('hidden');
  try { const data = await api('/api/login/judge', jsonOptions('POST', { judgeId: $('judgeSelect').value, pin: $('judgePin').value })); await enter(data.user); }
  catch (err) { $('loginError').textContent = err.message; $('loginError').classList.remove('hidden'); }
});
$('logoutBtn').addEventListener('click', async () => {
  if (leaderHeartbeatTimer) { clearInterval(leaderHeartbeatTimer); leaderHeartbeatTimer = null; }
  try { await api('/api/logout', { method: 'POST' }); } catch {}
  if (socket) socket.disconnect();
  me = null; appState = null;
  $('leaderPassword').value = ''; $('judgePin').value = '';
  showView('loginView'); refreshJudgeOptions().catch(()=>{});
});
$('addJudgeForm').addEventListener('submit', async e => {
  e.preventDefault();
  try { await api('/api/judges', jsonOptions('POST', { name: $('newJudgeName').value, pin: $('newJudgePin').value })); $('newJudgeName').value = ''; $('newJudgePin').value = ''; await refreshState(); await refreshJudgeOptions(); showToast('تمت إضافة الحكم'); }
  catch (err) { showToast(err.message); }
});
$('judgeList').addEventListener('click', async e => {
  const del = e.target.closest('[data-delete]'); const reset = e.target.closest('[data-reset]');
  if (del) { if (!confirm('هل تريد حذف هذا الحكم؟ سيتم حذف تقييماته أيضًا.')) return; try { await api(`/api/judges/${del.dataset.delete}`, { method: 'DELETE' }); await refreshState(); await refreshJudgeOptions(); showToast('تم حذف الحكم'); } catch(err) { showToast(err.message); } }
  if (reset) { const pin = prompt('أدخل الرمز الجديد (4 إلى 8 أرقام):'); if (!pin) return; try { await api(`/api/judges/${reset.dataset.reset}/pin`, jsonOptions('PUT', {pin})); showToast('تم تحديث رمز الحكم'); } catch(err) { showToast(err.message); } }
});
$('photoUpload').addEventListener('change', async e => {
  const files = [...e.target.files]; if (!files.length) return;
  const fd = new FormData(); files.forEach(f => fd.append('photos', f));
  try { const res = await fetch('/api/images', { method: 'POST', body: fd }); const data = await res.json(); if (!res.ok) throw new Error(data.error); showToast(`تمت إضافة ${data.added} صورة`); await refreshState(); }
  catch(err) { showToast(err.message); } finally { e.target.value = ''; }
});
async function moveToIndex(delta) {
  const images = appState.images; const idx = images.findIndex(i => i.id === appState.currentImageId); const target = images[idx + delta]; if (!target) return;
  try { await api('/api/current-image', jsonOptions('POST', { imageId: target.id })); await refreshState(); } catch(err) { showToast(err.message); }
}
$('prevBtn').addEventListener('click', () => moveToIndex(-1));
$('nextBtn').addEventListener('click', () => moveToIndex(1));

// Quick delete control on the leader's currently displayed photo.
$('leaderImageStage').addEventListener('click', async e => {
  const del = e.target.closest('[data-delete-current-image]');
  if (!del) return;
  const imageId = Number(del.dataset.deleteCurrentImage);
  const image = appState?.images?.find(item => item.id === imageId);
  if (!image) return;
  if (!confirm(`هل تريد حذف الصورة رقم ${image.image_no}؟ سيتم حذف تقييمات الحكام لهذه الصورة أيضًا.`)) return;
  del.disabled = true;
  try {
    await api(`/api/images/${imageId}`, { method: 'DELETE' });
    await refreshState();
    showToast(`تم حذف الصورة رقم ${image.image_no}`);
  } catch (err) {
    del.disabled = false;
    showToast(err.message);
  }
});
$('resultsTable').addEventListener('click', async e => {
  const del = e.target.closest('[data-delete-image]');
  if (del) { if (!confirm('هل تريد حذف الصورة؟ سيُحذف معها تقييم الحكام لهذه الصورة.')) return; try { await api(`/api/images/${del.dataset.deleteImage}`, { method: 'DELETE' }); await refreshState(); showToast('تم حذف الصورة مع الاحتفاظ بترقيم باقي الصور'); } catch(err) { showToast(err.message); } return; }
  const btn = e.target.closest('[data-goto]'); if (!btn) return;
  try { await api('/api/current-image', jsonOptions('POST', { imageId: Number(btn.dataset.goto) })); await refreshState(); window.scrollTo({top:0,behavior:'smooth'}); } catch(err) { showToast(err.message); }
});
$('allowSecondLeader').addEventListener('change', async e => {
  const enabled = e.target.checked;
  try {
    await api('/api/settings/second-leader', jsonOptions('PUT', { enabled }));
    showToast(enabled ? 'تم السماح بدخول ليدر ثانٍ بنفس كلمة المرور' : 'تم إيقاف دخول الليدر الثاني');
    await refreshState();
  } catch (err) {
    e.target.checked = !enabled;
    showToast(err.message);
  }
});
$('refreshBtn').addEventListener('click', refreshState);
async function vote(value) {
  const img = appState?.currentImage; if (!img) return;
  try { await api('/api/vote', jsonOptions('POST', { imageId: img.id, value })); await refreshState(); showToast('تم حفظ تقييمك بسرية'); }
  catch(err) { showToast(err.message); }
}
$('passBtn').addEventListener('click', () => vote('pass'));
$('failBtn').addEventListener('click', () => vote('fail'));

function applyZoom() {
  const img = $('zoomImage');
  img.style.transform = `translate(${zoomX}px, ${zoomY}px) scale(${zoomScale})`;
  $('zoomLevel').textContent = `${Math.round(zoomScale * 100)}%`;
  $('zoomOutBtn').disabled = zoomScale <= 1;
  $('zoomInBtn').disabled = zoomScale >= 4;
}
function resetZoom() { zoomScale = 1; zoomX = 0; zoomY = 0; applyZoom(); }
function openImageZoom() {
  const current = appState?.currentImage;
  if (!current) return;
  $('zoomImage').src = `/image/${current.id}`;
  $('zoomPhotoLabel').textContent = `الصورة رقم ${current.image_no}`;
  resetZoom();
  $('imageZoomModal').classList.remove('hidden');
  document.body.classList.add('modal-open');
}
function closeImageZoom() {
  $('imageZoomModal').classList.add('hidden');
  document.body.classList.remove('modal-open');
  $('zoomImage').src = '';
  zoomDrag = null;
  zoomPointers.clear();
  pinchStart = null;
}
$('openZoomBtn').addEventListener('click', openImageZoom);
$('judgeImageStage').addEventListener('click', e => { if (e.target.closest('img')) openImageZoom(); });
$('zoomCloseBtn').addEventListener('click', closeImageZoom);
$('imageZoomModal').addEventListener('click', e => { if (e.target === $('imageZoomModal')) closeImageZoom(); });
$('zoomInBtn').addEventListener('click', () => { zoomScale = Math.min(4, +(zoomScale + 0.25).toFixed(2)); applyZoom(); });
$('zoomOutBtn').addEventListener('click', () => { zoomScale = Math.max(1, +(zoomScale - 0.25).toFixed(2)); if (zoomScale === 1) { zoomX = 0; zoomY = 0; } applyZoom(); });
$('zoomResetBtn').addEventListener('click', resetZoom);
$('zoomViewport').addEventListener('wheel', e => { e.preventDefault(); zoomScale = Math.max(1, Math.min(4, zoomScale + (e.deltaY < 0 ? 0.15 : -0.15))); if (zoomScale === 1) { zoomX = 0; zoomY = 0; } applyZoom(); }, {passive:false});
function pointerDistance(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
$('zoomViewport').addEventListener('pointerdown', e => {
  e.preventDefault();
  $('zoomViewport').setPointerCapture(e.pointerId);
  zoomPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (zoomPointers.size >= 2) {
    const pts = [...zoomPointers.values()];
    pinchStart = { distance: Math.max(1, pointerDistance(pts[0], pts[1])), scale: zoomScale };
    zoomDrag = null;
  } else if (zoomScale > 1) {
    zoomDrag = { id: e.pointerId, x: e.clientX, y: e.clientY, ox: zoomX, oy: zoomY };
  }
});
$('zoomViewport').addEventListener('pointermove', e => {
  if (!zoomPointers.has(e.pointerId)) return;
  zoomPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (zoomPointers.size >= 2 && pinchStart) {
    const pts = [...zoomPointers.values()];
    const ratio = pointerDistance(pts[0], pts[1]) / pinchStart.distance;
    zoomScale = Math.max(1, Math.min(4, +(pinchStart.scale * ratio).toFixed(2)));
    if (zoomScale === 1) { zoomX = 0; zoomY = 0; }
    applyZoom();
    return;
  }
  if (zoomDrag && zoomDrag.id === e.pointerId) {
    zoomX = zoomDrag.ox + e.clientX - zoomDrag.x;
    zoomY = zoomDrag.oy + e.clientY - zoomDrag.y;
    applyZoom();
  }
});
function finishZoomPointer(e) {
  zoomPointers.delete(e.pointerId);
  if (zoomPointers.size < 2) pinchStart = null;
  if (zoomPointers.size === 1 && zoomScale > 1) {
    const [id, point] = [...zoomPointers.entries()][0];
    zoomDrag = { id, x: point.x, y: point.y, ox: zoomX, oy: zoomY };
  } else zoomDrag = null;
}
$('zoomViewport').addEventListener('pointerup', finishZoomPointer);
$('zoomViewport').addEventListener('pointercancel', finishZoomPointer);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('imageZoomModal').classList.contains('hidden')) closeImageZoom(); });

(async function init() {
  try {
    await refreshJudgeOptions();
    const data = await api('/api/me');
    if (data.user) await enter(data.user); else showView('loginView');
  } catch { showView('loginView'); }
})();
