/* ============================================================
   TELECOOP Collection Route — App Logic (app.js)
   - 100% Supabase Reads (telecoop-read) with Sheets Auto-Fallback
   - Live Heartbeat Sync (20s + Tab Focus + Online Listener)
   - IndexedDB Instant Cache (< 0.3s Repeat Loads)
   - 0ms Local Member Autocomplete
   - Default Theme: Dark Liquid Glass
   ============================================================ */

// ===== CONFIGURATION =====
const CONFIG = {
  SUPABASE_READ_URL: 'https://jqsoesguovgznfifykiu.supabase.co/functions/v1/telecoop-read',
  GAS_WRITE_URL:     'https://script.google.com/macros/s/AKfycbzaYtYhONgomInEczfjfl_xxbvfdI15RWi7YGpRmIhbU0xzSxj90DkxB5DNK-suvF5L/exec',
  HEARTBEAT_MS:      20000, // 20-second live heartbeat
  READ_TIMEOUT_MS:   10000,
  WRITE_TIMEOUT_MS:  25000
};

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

// ===== STATE =====
const state = {
  dueDate: 'AKINSE',
  month: '',
  year: '',
  routes: [],
  members: [],         // Cached Supabase members for 0ms local search
  lastHash: '',
  lastSource: '',      // 'supabase' | 'sheets-fallback'
  selectedIndex: null,
  editingIndex: null,
  isLight: false,      // Default = Dark Theme
  isSyncing: false,
  pendingRefresh: false,
  heartbeatTimer: null
};

const $ = (sel) => document.querySelector(sel);


/* ============================================================
   INDEXEDDB INSTANT CACHE (Matches Main TELECOOP Website)
   ============================================================ */

const CACHE = {
  dbName: 'telecoop_route_cache_v1',
  storeName: 'snapshots',

  open() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) return reject(new Error('No IndexedDB'));
      const req = indexedDB.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  },

  async get(key) {
    try {
      const db = await this.open();
      return await new Promise((resolve) => {
        const tx = db.transaction(this.storeName, 'readonly');
        const req = tx.objectStore(this.storeName).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch (_) {
      return null;
    }
  },

  async set(key, value) {
    try {
      const db = await this.open();
      await new Promise((resolve) => {
        const tx = db.transaction(this.storeName, 'readwrite');
        tx.objectStore(this.storeName).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (_) { /* ignore quota / private mode */ }
  }
};

function routeCacheKey(due, month, year) {
  return `route_${due}_${month}_${year}`;
}


/* ============================================================
   API LAYER (SUPABASE READS + SHEETS WRITES & AUTO-FALLBACK)
   ============================================================ */

async function fetchJsonWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal, redirect: 'follow' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

const api = {
  async fetchSupabaseRoute(dueDate, month, year, knownHash = '') {
    const url = new URL(CONFIG.SUPABASE_READ_URL);
    url.searchParams.set('action', 'collectionRoute');
    url.searchParams.set('dueDate', dueDate);
    url.searchParams.set('month', month);
    url.searchParams.set('year', year);
    if (knownHash) url.searchParams.set('knownHash', knownHash);
    const json = await fetchJsonWithTimeout(url.toString(), { method: 'GET' }, CONFIG.READ_TIMEOUT_MS);
    if (!json || json.ok === false) throw new Error(json?.error || 'Supabase read error');
    return json;
  },

  async fetchSupabaseMembers() {
    const url = new URL(CONFIG.SUPABASE_READ_URL);
    url.searchParams.set('action', 'customers');
    const json = await fetchJsonWithTimeout(url.toString(), { method: 'GET' }, CONFIG.READ_TIMEOUT_MS);
    if (!json || json.ok === false) throw new Error(json?.error || 'Supabase members error');
    // Convert row arrays (DB_HEADERS) into compact member lookup objects
    // DB_HEADERS: 5=Account Number, 6=First, 7=Middle, 8=Last, 9=Suffix, 14=Membership Level, 15=Due Date
    const rows = Array.isArray(json.rows) ? json.rows : [];
    return rows.map((r) => {
      const acct = String(r[5] || '').trim();
      const fullName = [r[6], r[7], r[8], r[9]].map((x) => String(x || '').trim()).filter(Boolean).join(' ');
      return {
        accountNo: acct,
        fullName,
        membershipLevel: String(r[14] || '').trim(),
        dueDate: String(r[15] || '').trim()
      };
    }).filter((m) => m.accountNo);
  },

  async fetchGasSyncFallback(dueDate, month, year) {
    const url = new URL(CONFIG.GAS_WRITE_URL);
    url.searchParams.set('action', 'syncAll');
    url.searchParams.set('dueDate', dueDate);
    url.searchParams.set('month', month);
    url.searchParams.set('year', year);
    const json = await fetchJsonWithTimeout(url.toString(), { method: 'GET' }, CONFIG.WRITE_TIMEOUT_MS);
    if (json?.error) throw new Error(json.error);
    return {
      ok: true,
      unchanged: false,
      routes: json.routes || [],
      totals: json.totals || { gcash: 0, cash: 0 },
      hash: '',
      updated: new Date().toISOString()
    };
  },

  async mutateGas(action, data) {
    try {
      const json = await fetchJsonWithTimeout(
        CONFIG.GAS_WRITE_URL,
        {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({ action, ...data })
        },
        CONFIG.WRITE_TIMEOUT_MS
      );
      if (json && !json.error) return json;
    } catch (_) { /* fallback to GET mutation */ }

    const url = new URL(CONFIG.GAS_WRITE_URL);
    url.searchParams.set('action', action);
    url.searchParams.set('data', JSON.stringify(data));
    return fetchJsonWithTimeout(url.toString(), { method: 'GET' }, CONFIG.WRITE_TIMEOUT_MS);
  }
};


/* ============================================================
   BOOT LOADING SCREEN (TELECOOP LIQUID GLASS)
   ============================================================ */

const BOOT = {
  setStep(stepName, status) {
    const el = document.querySelector(`.boot-step[data-step="${stepName}"]`);
    if (!el) return;
    el.classList.remove('active', 'done', 'error');
    if (status) el.classList.add(status);
  },

  setProgress(pct, sub) {
    const bar = $('#bootBar');
    const lbl = $('#bootPct');
    const subEl = $('#bootSub');
    if (bar) bar.style.width = Math.min(100, Math.max(0, pct)) + '%';
    if (lbl) lbl.textContent = Math.round(pct) + '%';
    if (sub && subEl) subEl.textContent = sub;
  },

  hide() {
    const el = $('#bootScreen');
    if (el) el.classList.add('out');
  },

  showError(msg) {
    const el = $('#bootScreen');
    if (el) el.classList.add('boot-has-err');
    const err = $('#bootErr');
    const errMsg = $('#bootErrMsg');
    if (errMsg) errMsg.textContent = msg;
    if (err) err.hidden = false;
  }
};


/* ============================================================
   ACTION PROGRESS MODAL & TOASTS
   ============================================================ */

let progressInterval = null;

function showLoading(msg, initialPercent = 24, title = 'Syncing') {
  const overlay = $('#loadingOverlay');
  if (title) $('#loadingTitle').textContent = title;
  if (msg) $('#loadingText').textContent = msg;

  clearInterval(progressInterval);
  updateProgress(initialPercent);
  overlay.classList.add('visible');

  let current = initialPercent;
  progressInterval = setInterval(() => {
    if (current < 88) {
      current += Math.random() * 6 + 2;
      updateProgress(current);
    }
  }, 200);
}

function updateProgress(percent, msg) {
  const p = Math.min(100, Math.max(0, percent));
  const fill = $('#progressBarFill');
  const label = $('#progressPercent');
  const text = $('#loadingText');
  if (fill) fill.style.width = p + '%';
  if (label) label.textContent = Math.round(p) + '%';
  if (msg && text) text.textContent = msg;
}

function hideLoading() {
  clearInterval(progressInterval);
  updateProgress(100, 'Done');
  setTimeout(() => {
    $('#loadingOverlay').classList.remove('visible');
    setTimeout(() => updateProgress(0), 200);
  }, 180);
}

function showToast(message, type) {
  let container = $('.toast-container');
  if (!container) {
    container = document.createElement('div');
    container.className = 'toast-container';
    document.body.appendChild(container);
  }

  const toast = document.createElement('div');
  toast.className = 'toast' + (type ? ' toast-' + type : '');
  toast.textContent = message;
  container.appendChild(toast);

  requestAnimationFrame(() => toast.classList.add('show'));

  setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), 220);
  }, 2600);
}


/* ============================================================
   CUSTOM MODAL SYSTEM
   ============================================================ */

function isModalOpen() {
  return $('#modalOverlay').classList.contains('visible');
}

function openModal(title, bodyHTML, footerHTML, onClose) {
  $('#modalTitle').textContent = title;
  $('#modalBody').innerHTML = bodyHTML;
  $('#modalFooter').innerHTML = footerHTML;
  $('#modalOverlay').classList.add('visible');
  document.body.style.overflow = 'hidden';
  window._modalOnClose = onClose || null;
}

function closeModal() {
  $('#modalOverlay').classList.remove('visible');
  document.body.style.overflow = '';

  if (window._modalOnClose) {
    const cb = window._modalOnClose;
    window._modalOnClose = null;
    cb();
  }

  setTimeout(() => {
    $('#modalBody').innerHTML = '';
    $('#modalFooter').innerHTML = '';
    if (state.pendingRefresh) {
      state.pendingRefresh = false;
      syncRoute({ quiet: true });
    }
  }, 200);
}


/* ============================================================
   THEME (DARK LIQUID GLASS DEFAULT)
   ============================================================ */

function applyTheme(isLight) {
  state.isLight = isLight;
  document.body.classList.toggle('light', isLight);
  localStorage.setItem('collectionRoute_theme', isLight ? 'light' : 'dark');

  const sun = $('.icon-sun');
  const moon = $('.icon-moon');
  const btn = $('#themeToggle');
  if (sun) sun.hidden = isLight;
  if (moon) moon.hidden = !isLight;
  if (btn) btn.title = isLight ? 'Switch to Dark Mode' : 'Switch to Light Mode';
}

function initTheme() {
  const saved = localStorage.getItem('collectionRoute_theme');
  applyTheme(saved === 'light'); // Dark is always default
}


/* ============================================================
   FORMATTING HELPERS
   ============================================================ */

function getMopType(mop) {
  if (!mop) return '';
  const s = String(mop).trim().toUpperCase();
  if (s.includes('GCASH') || s.includes('G-CASH')) return 'GCASH';
  if (s.includes('CASH')) return 'CASH';
  return s;
}

function formatMOP(mop) {
  if (!mop) return '<span class="mop-empty">—</span>';
  const type = getMopType(mop);
  if (type === 'GCASH') return '<span class="mop-badge mop-gcash">GCASH</span>';
  if (type === 'CASH') return '<span class="mop-badge mop-cash">CASH</span>';
  return '<span class="mop-badge mop-other">' + escapeHtml(mop) + '</span>';
}

function formatDisplayDate(val) {
  if (!val) return '—';
  const s = String(val).trim();
  if (!s) return '—';

  const parts = s.split('/');
  if (parts.length === 3) {
    const y = parts[2].length === 4 ? parts[2].substring(2) : parts[2];
    return `${parts[0].padStart(2, '0')}/${parts[1].padStart(2, '0')}/${y}`;
  }

  const iso = s.split('-');
  if (iso.length === 3 && iso[0].length === 4) {
    return `${iso[1]}/${iso[2]}/${iso[0].substring(2)}`;
  }

  const dt = new Date(s);
  if (!isNaN(dt.getTime())) {
    const mm = String(dt.getMonth() + 1).padStart(2, '0');
    const dd = String(dt.getDate()).padStart(2, '0');
    const yy = String(dt.getFullYear()).slice(-2);
    return `${mm}/${dd}/${yy}`;
  }
  return s;
}

function formatTimestamp(dateObj) {
  const d = dateObj instanceof Date && !isNaN(dateObj) ? dateObj : new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const yy = String(d.getFullYear()).slice(-2);
  let h = d.getHours();
  const ap = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  const m = String(d.getMinutes()).padStart(2, '0');
  return `${mm}/${dd}/${yy} ${h}:${m} ${ap}`;
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}


/* ============================================================
   LIVE STATUS & HEARTBEAT INDICATOR
   ============================================================ */

function setLiveStatus(mode, text) {
  const wrap = $('#liveStatus');
  const lbl = $('#lastUpdated');
  if (!wrap || !lbl) return;
  wrap.classList.remove('busy', 'offline');
  if (mode === 'busy') wrap.classList.add('busy');
  if (mode === 'offline') wrap.classList.add('offline');
  document.body.classList.toggle('is-syncing', mode === 'busy');
  if (text) lbl.textContent = text;
  const srcLabel = state.lastSource === 'supabase'
    ? 'Source: Supabase (Live Heartbeat 20s)'
    : state.lastSource === 'sheets-fallback'
    ? 'Source: Google Sheets (Supabase fallback)'
    : 'Live sync';
  wrap.title = srcLabel;
}


/* ============================================================
   TABLE & TOTALS RENDERING
   ============================================================ */

function renderTable() {
  const tbody = $('#routeTableBody');
  const empty = $('#emptyState');
  const scroll = $('#tableScroll');

  if (state.routes.length === 0) {
    tbody.innerHTML = '';
    empty.classList.add('visible');
    scroll.style.display = 'none';
    return;
  }

  empty.classList.remove('visible');
  scroll.style.display = '';

  tbody.innerHTML = state.routes.map((route, index) => {
    const classes = [];
    if (state.selectedIndex === index) classes.push('selected');
    const isEditing = state.editingIndex === index;
    if (isEditing) classes.push('editing');

    const seqDisplay = route.sequence + (isEditing ? '<span class="editing-tag">EDIT</span>' : '');
    const nameHtml = route.fullName
      ? escapeHtml(route.fullName)
      : '<span style="color:var(--dim);">(Not Found)</span>';
    const shortDate = formatDisplayDate(route.receivedDate);
    const lastMopText = route.lastMonthMop ? escapeHtml(String(route.lastMonthMop).trim().toUpperCase()) : '—';

    return '<tr data-index="' + index + '"' + (classes.length ? ' class="' + classes.join(' ') + '"' : '') + '>' +
      '<td class="col-seq num">' + seqDisplay + '</td>' +
      '<td class="col-account num">' + escapeHtml(route.accountNo) + '</td>' +
      '<td class="col-name">' +
        '<div class="cell-name-main">' + nameHtml + '</div>' +
        '<div class="cell-mobile-meta num"><span>' + escapeHtml(route.accountNo) + '</span><span>·</span><span>' + shortDate + '</span></div>' +
      '</td>' +
      '<td class="col-date num">' + shortDate + '</td>' +
      '<td class="col-mop">' +
        '<div class="cell-mop-main">' + formatMOP(route.mop) + '</div>' +
        '<div class="cell-mobile-last">Last: ' + lastMopText + '</div>' +
      '</td>' +
      '<td class="col-lastmop">' + formatMOP(route.lastMonthMop) + '</td>' +
      '</tr>';
  }).join('');

  tbody.querySelectorAll('tr').forEach((tr) => {
    tr.addEventListener('click', () => selectRow(parseInt(tr.dataset.index, 10)));
  });
}

function renderTotals() {
  let gcash = 0;
  let cash = 0;
  state.routes.forEach((r) => {
    const t = getMopType(r.mop);
    if (t === 'GCASH') gcash++;
    else if (t === 'CASH') cash++;
  });
  $('#totalGcash').textContent = gcash;
  $('#totalCash').textContent = cash;
}


/* ============================================================
   ROW SELECTION & BOTTOM INSPECTOR
   ============================================================ */

function selectRow(index) {
  if (state.selectedIndex === index) {
    deselectRow();
    return;
  }
  state.selectedIndex = index;
  const route = state.routes[index];
  if (!route) return;

  $('#infoAccountNo').textContent = route.accountNo || '—';
  $('#infoMemberName').textContent = route.fullName || '(No Name)';
  $('#infoMembershipLevel').textContent = route.membershipLevel || '—';
  $('#infoRemarks').textContent = route.remarks || '—';
  $('#actionPanel').classList.add('visible');

  $('#btnMoveUp').disabled = (index === 0);
  $('#btnMoveDown').disabled = (index === state.routes.length - 1);
  renderTable();
}

function deselectRow() {
  state.selectedIndex = null;
  state.editingIndex = null;
  $('#actionPanel').classList.remove('visible');
  renderTable();
}


/* ============================================================
   SYNC ENGINE (SUPABASE PRIMARY + LIVE HEARTBEAT + FALLBACK)
   ============================================================ */

async function loadMembersDirectory() {
  try {
    const list = await api.fetchSupabaseMembers();
    if (list.length > 0) {
      state.members = list;
      CACHE.set('members_dir', { list, savedAt: Date.now() });
    }
    return true;
  } catch (err) {
    console.warn('Supabase members fetch failed:', err);
    return false;
  }
}

async function syncRoute({ quiet = false, isHeartbeat = false, force = false } = {}) {
  if (state.isSyncing) return;
  if (isHeartbeat && (document.hidden || isModalOpen() || state.editingIndex !== null)) {
    return;
  }

  state.isSyncing = true;
  if (!quiet && !isHeartbeat) {
    showLoading('Reading ' + state.dueDate + ' route from Supabase…', 30, 'Syncing Route');
  }
  setLiveStatus('busy', isHeartbeat ? $('#lastUpdated').textContent : 'Syncing…');

  try {
    const knownHash = force ? '' : state.lastHash;
    let res;
    let source = 'supabase';

    try {
      res = await api.fetchSupabaseRoute(state.dueDate, state.month, state.year, knownHash);
      // If route_list hasn't been backfilled to Supabase yet (0 rows), check GAS fallback once on initial load
      if (!isHeartbeat && !res.unchanged && Array.isArray(res.routes) && res.routes.length === 0) {
        try {
          const fb = await api.fetchGasSyncFallback(state.dueDate, state.month, state.year);
          if (fb.routes && fb.routes.length > 0) {
            res = fb;
            source = 'sheets-fallback';
          }
        } catch (_) { /* keep Supabase empty list */ }
      }
    } catch (sbErr) {
      console.warn('Supabase read failed, falling back to Google Sheets:', sbErr);
      res = await api.fetchGasSyncFallback(state.dueDate, state.month, state.year);
      source = 'sheets-fallback';
    }

    state.lastSource = source;

    if (!res.unchanged) {
      if (isModalOpen() || state.editingIndex !== null) {
        state.pendingRefresh = true;
      } else {
        const prevSelectedAcct = state.selectedIndex !== null && state.routes[state.selectedIndex]
          ? state.routes[state.selectedIndex].accountNo
          : null;

        state.routes = res.routes || [];
        state.lastHash = res.hash || '';

        if (prevSelectedAcct) {
          const newIdx = state.routes.findIndex((r) => r.accountNo === prevSelectedAcct);
          if (newIdx >= 0) {
            state.selectedIndex = newIdx;
            const r = state.routes[newIdx];
            $('#infoAccountNo').textContent = r.accountNo || '—';
            $('#infoMemberName').textContent = r.fullName || '(No Name)';
            $('#infoMembershipLevel').textContent = r.membershipLevel || '—';
            $('#infoRemarks').textContent = r.remarks || '—';
          } else {
            deselectRow();
          }
        }

        renderTable();
        renderTotals();

        CACHE.set(routeCacheKey(state.dueDate, state.month, state.year), {
          routes: state.routes,
          hash: state.lastHash,
          updated: new Date().toISOString()
        });

        if (isHeartbeat) {
          showToast('Route updated live', 'success');
        }
      }
    }

    const stamp = formatTimestamp(new Date());
    const prefix = source === 'supabase' ? 'Live' : 'Sheets';
    setLiveStatus('ok', `${prefix} · ${stamp}`);
    if (!quiet && !isHeartbeat) {
      showToast('Synced ' + state.dueDate, 'success');
    }
  } catch (err) {
    setLiveStatus('offline', 'Offline · Tap Sync');
    if (!quiet && !isHeartbeat) {
      openModal(
        'Sync Failed',
        '<p>Unable to load route data from Supabase or Google Sheets.</p>' +
        '<p style="color:var(--muted);font-size:0.8rem;margin-top:8px;">' + escapeHtml(err.message) + '</p>',
        '<button class="btn btn-secondary" onclick="closeModal()">Close</button>'
      );
    }
  } finally {
    state.isSyncing = false;
    if (!quiet && !isHeartbeat) hideLoading();
  }
}

function startHeartbeat() {
  stopHeartbeat();
  state.heartbeatTimer = setInterval(() => {
    if (!document.hidden && navigator.onLine) {
      syncRoute({ quiet: true, isHeartbeat: true });
    }
  }, CONFIG.HEARTBEAT_MS);
}

function stopHeartbeat() {
  if (state.heartbeatTimer) {
    clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = null;
  }
}


/* ============================================================
   LOCAL 0ms MEMBER AUTOCOMPLETE (SUPPLIED BY SUPABASE)
   ============================================================ */

function searchMembersLocal(query) {
  const q = String(query || '').trim().toLowerCase();
  if (q.length < 2) return [];
  const matches = [];
  for (let i = 0; i < state.members.length && matches.length < 15; i++) {
    const m = state.members[i];
    if (m.accountNo.toLowerCase().includes(q) || m.fullName.toLowerCase().includes(q)) {
      matches.push(m);
    }
  }
  return matches;
}


/* ============================================================
   ADD ROW MODAL (0ms AUTOCOMPLETE + OPTIMISTIC UPDATE)
   ============================================================ */

function showAddRowModal() {
  const nextSeq = state.routes.length > 0
    ? Math.max(...state.routes.map((r) => r.sequence || 0)) + 1
    : 1;

  const bodyHTML =
    '<div><span class="route-target-pill">' + escapeHtml(state.dueDate) + ' ROUTE · Sequence #' + nextSeq + '</span></div>' +
    '<div class="form-group">' +
      '<label for="searchMemberInput">Search Member (Account # or Name)</label>' +
      '<div class="search-wrapper">' +
        '<input type="text" id="searchMemberInput" placeholder="Type account number or name…" autocomplete="off">' +
        '<div class="search-dropdown" id="searchDropdown"></div>' +
      '</div>' +
    '</div>' +
    '<div class="selected-member" id="selectedMember">' +
      '<p><strong>Account #:</strong> <span id="selectedAccountNo" class="num"></span></p>' +
      '<p><strong>Fullname:</strong> <span id="selectedFullName"></span></p>' +
      '<p><strong>Level:</strong> <span id="selectedLevel"></span></p>' +
    '</div>' +
    '<div class="form-group">' +
      '<label for="addRemarks">Remarks (Optional)</label>' +
      '<input type="text" id="addRemarks" placeholder="Enter collection notes…">' +
    '</div>';

  const footerHTML =
    '<button type="button" class="btn btn-secondary" onclick="closeModal()">Cancel</button>' +
    '<button type="button" class="btn btn-primary" id="btnConfirmAdd" disabled>Add to ' + escapeHtml(state.dueDate) + '</button>';

  openModal('Add Member to Route', bodyHTML, footerHTML);

  let selectedMemberObj = null;
  const input = $('#searchMemberInput');
  const dropdown = $('#searchDropdown');
  const confirmBtn = $('#btnConfirmAdd');

  setTimeout(() => input.focus(), 100);

  function pickMember(m) {
    selectedMemberObj = m;
    input.value = m.accountNo + ' — ' + m.fullName;
    dropdown.classList.remove('visible');
    $('#selectedAccountNo').textContent = m.accountNo;
    $('#selectedFullName').textContent = m.fullName;
    $('#selectedLevel').textContent = m.membershipLevel || 'Standard';
    $('#selectedMember').classList.add('visible');
    confirmBtn.disabled = false;
  }

  input.addEventListener('input', () => {
    selectedMemberObj = null;
    confirmBtn.disabled = true;
    $('#selectedMember').classList.remove('visible');

    const query = input.value.trim();
    if (query.length < 2) {
      dropdown.classList.remove('visible');
      dropdown.innerHTML = '';
      return;
    }

    if (/^\d{6,12}$/.test(query)) {
      selectedMemberObj = { accountNo: query, fullName: '', membershipLevel: '' };
      confirmBtn.disabled = false;
    }

    const matches = searchMembersLocal(query);
    if (matches.length > 0) {
      dropdown.innerHTML = matches.map((m) =>
        '<div class="dropdown-item" data-acct="' + escapeHtml(m.accountNo) + '">' +
          '<div class="dropdown-item-details">' +
            '<strong>' + escapeHtml(m.accountNo) + '</strong>' +
            '<span>' + escapeHtml(m.fullName) + '</span>' +
          '</div>' +
          (m.membershipLevel ? '<span class="dropdown-item-meta">' + escapeHtml(m.membershipLevel) + '</span>' : '') +
        '</div>'
      ).join('');
      dropdown.classList.add('visible');

      dropdown.querySelectorAll('.dropdown-item').forEach((el) => {
        el.addEventListener('click', () => {
          const found = matches.find((x) => x.accountNo === el.dataset.acct);
          if (found) pickMember(found);
        });
      });
    } else {
      dropdown.innerHTML = '<div class="dropdown-empty">No matching member found</div>';
      dropdown.classList.add('visible');
    }
  });

  confirmBtn.addEventListener('click', async () => {
    const acct = selectedMemberObj ? selectedMemberObj.accountNo : input.value.trim();
    if (!acct) return;
    const remarks = ($('#addRemarks') || {}).value || '';

    closeModal();

    // Optimistic insert
    const optimisticRow = {
      sequence: nextSeq,
      accountNo: acct,
      fullName: selectedMemberObj?.fullName || '',
      membershipLevel: selectedMemberObj?.membershipLevel || '',
      receivedDate: '',
      mop: '',
      lastMonthMop: '',
      remarks,
      rowIndex: 0
    };
    state.routes.push(optimisticRow);
    renderTable();
    renderTotals();
    setLiveStatus('busy', 'Saving new route…');

    try {
      const res = await api.mutateGas('addRoute', {
        accountNo: acct,
        dueDate: state.dueDate,
        remarks
      });
      if (res?.error) throw new Error(res.error);
      showToast('Added to ' + state.dueDate, 'success');
      await syncRoute({ quiet: true, force: true });
    } catch (err) {
      showToast('Save failed: ' + err.message, 'error');
      await syncRoute({ quiet: true, force: true });
    }
  });
}


/* ============================================================
   EDIT ROW MODAL (HIGHLIGHTS ROW ONLY WHILE EDITING)
   ============================================================ */

function showEditRowModal() {
  if (state.selectedIndex === null) return;
  const route = state.routes[state.selectedIndex];
  if (!route) return;

  state.editingIndex = state.selectedIndex;
  renderTable();

  const bodyHTML =
    '<div class="edit-identity-card">' +
      '<div class="edit-identity-seq">Editing Sequence #' + route.sequence + ' · ' + escapeHtml(state.dueDate) + ' Route</div>' +
      '<div class="edit-identity-name">' + escapeHtml(route.fullName || 'Member') + '</div>' +
      '<div class="edit-identity-meta num">Account #' + escapeHtml(route.accountNo) + ' · ' + escapeHtml(route.membershipLevel || 'Standard') + '</div>' +
    '</div>' +
    '<div class="form-group">' +
      '<label for="editMemberInput">Account Number</label>' +
      '<div class="search-wrapper">' +
        '<input type="text" id="editMemberInput" value="' + escapeHtml(route.accountNo) + '" autocomplete="off">' +
        '<div class="search-dropdown" id="editSearchDropdown"></div>' +
      '</div>' +
    '</div>' +
    '<div class="form-group">' +
      '<label for="editRemarks">Remarks</label>' +
      '<input type="text" id="editRemarks" value="' + escapeHtml(route.remarks || '') + '" placeholder="Enter remarks…">' +
    '</div>';

  const footerHTML =
    '<button type="button" class="btn btn-secondary" id="btnCancelEdit">Cancel</button>' +
    '<button type="button" class="btn btn-primary" id="btnConfirmEdit">Save Changes</button>';

  openModal('Edit Member — #' + route.sequence, bodyHTML, footerHTML, () => {
    state.editingIndex = null;
    renderTable();
  });

  $('#btnCancelEdit').addEventListener('click', closeModal);

  let selectedAccount = route.accountNo;
  let pickedMember = null;
  const input = $('#editMemberInput');
  const dropdown = $('#editSearchDropdown');

  input.addEventListener('input', () => {
    selectedAccount = input.value.trim();
    pickedMember = null;
    const query = input.value.trim();
    if (query.length < 2) {
      dropdown.classList.remove('visible');
      dropdown.innerHTML = '';
      return;
    }

    const matches = searchMembersLocal(query);
    if (matches.length > 0) {
      dropdown.innerHTML = matches.map((m) =>
        '<div class="dropdown-item" data-acct="' + escapeHtml(m.accountNo) + '">' +
          '<div class="dropdown-item-details">' +
            '<strong>' + escapeHtml(m.accountNo) + '</strong>' +
            '<span>' + escapeHtml(m.fullName) + '</span>' +
          '</div>' +
        '</div>'
      ).join('');
      dropdown.classList.add('visible');

      dropdown.querySelectorAll('.dropdown-item').forEach((el) => {
        el.addEventListener('click', () => {
          pickedMember = matches.find((x) => x.accountNo === el.dataset.acct) || null;
          selectedAccount = el.dataset.acct;
          input.value = el.dataset.acct;
          dropdown.classList.remove('visible');
        });
      });
    } else {
      dropdown.innerHTML = '<div class="dropdown-empty">No results found</div>';
      dropdown.classList.add('visible');
    }
  });

  $('#btnConfirmEdit').addEventListener('click', async () => {
    const newAcct = selectedAccount || input.value.trim();
    const newRemarks = ($('#editRemarks') || {}).value || '';
    const origAcct = route.accountNo;

    // Optimistic update
    route.accountNo = newAcct;
    route.remarks = newRemarks;
    if (pickedMember) {
      route.fullName = pickedMember.fullName;
      route.membershipLevel = pickedMember.membershipLevel;
    }
    $('#infoAccountNo').textContent = route.accountNo || '—';
    $('#infoMemberName').textContent = route.fullName || '(No Name)';
    $('#infoRemarks').textContent = route.remarks || '—';

    closeModal();
    renderTable();
    setLiveStatus('busy', 'Saving changes…');

    try {
      const res = await api.mutateGas('updateRoute', {
        rowIndex: route.rowIndex,
        origAccountNo: origAcct,
        accountNo: newAcct,
        dueDate: state.dueDate,
        remarks: newRemarks
      });
      if (res?.error) throw new Error(res.error);
      showToast('Route updated', 'success');
      await syncRoute({ quiet: true, force: true });
    } catch (err) {
      showToast('Update failed: ' + err.message, 'error');
      await syncRoute({ quiet: true, force: true });
    }
  });
}


/* ============================================================
   DELETE ROW & CLEAR ALL (OPTIMISTIC + CUSTOM CONFIRM MODAL)
   ============================================================ */

function showDeleteConfirm() {
  if (state.selectedIndex === null) return;
  const route = state.routes[state.selectedIndex];
  if (!route) return;

  const bodyHTML =
    '<p style="margin-bottom:10px;color:var(--text-sec);">Remove this member from the <strong>' + escapeHtml(state.dueDate) + '</strong> route?</p>' +
    '<div class="edit-identity-card" style="margin-bottom:0;">' +
      '<div class="edit-identity-seq">Sequence #' + route.sequence + '</div>' +
      '<div class="edit-identity-name">' + escapeHtml(route.fullName || '—') + '</div>' +
      '<div class="edit-identity-meta num">Account #' + escapeHtml(route.accountNo) + '</div>' +
    '</div>';

  const footerHTML =
    '<button type="button" class="btn btn-secondary" onclick="closeModal()">Cancel</button>' +
    '<button type="button" class="btn btn-danger" id="btnConfirmDelete">Delete</button>';

  openModal('Confirm Delete', bodyHTML, footerHTML);

  $('#btnConfirmDelete').addEventListener('click', async () => {
    const removedIdx = state.selectedIndex;
    closeModal();

    // Optimistic delete
    state.routes.splice(removedIdx, 1);
    state.routes.forEach((r, i) => { r.sequence = i + 1; });
    deselectRow();
    renderTable();
    renderTotals();
    setLiveStatus('busy', 'Deleting row…');

    try {
      const res = await api.mutateGas('deleteRoute', {
        rowIndex: route.rowIndex,
        accountNo: route.accountNo,
        dueDate: state.dueDate
      });
      if (res?.error) throw new Error(res.error);
      showToast('Deleted from ' + state.dueDate, 'success');
      await syncRoute({ quiet: true, force: true });
    } catch (err) {
      showToast('Delete failed: ' + err.message, 'error');
      await syncRoute({ quiet: true, force: true });
    }
  });
}

function showClearAllConfirm() {
  if (state.routes.length === 0) {
    openModal(
      'Clear All',
      '<p style="color:var(--text-sec);">There are no routes to clear for <strong>' + escapeHtml(state.dueDate) + '</strong>.</p>',
      '<button type="button" class="btn btn-secondary" onclick="closeModal()">OK</button>'
    );
    return;
  }

  const bodyHTML =
    '<p style="color:var(--text-sec);">Remove <strong>all ' + state.routes.length + ' routes</strong> for <strong>' + escapeHtml(state.dueDate) + '</strong>?</p>' +
    '<p style="color:var(--red-bright);font-size:0.8rem;font-weight:600;margin-top:10px;">Only the ' + escapeHtml(state.dueDate) + ' route list will be cleared. Other due dates remain untouched.</p>';

  const footerHTML =
    '<button type="button" class="btn btn-secondary" onclick="closeModal()">Cancel</button>' +
    '<button type="button" class="btn btn-danger" id="btnConfirmClear">Clear All</button>';

  openModal('Clear All ' + escapeHtml(state.dueDate) + ' Routes', bodyHTML, footerHTML);

  $('#btnConfirmClear').addEventListener('click', async () => {
    closeModal();
    state.routes = [];
    deselectRow();
    renderTable();
    renderTotals();
    setLiveStatus('busy', 'Clearing routes…');

    try {
      const res = await api.mutateGas('clearRoutes', { dueDate: state.dueDate });
      if (res?.error) throw new Error(res.error);
      showToast('Cleared ' + state.dueDate + ' routes', 'success');
      await syncRoute({ quiet: true, force: true });
    } catch (err) {
      showToast('Clear failed: ' + err.message, 'error');
      await syncRoute({ quiet: true, force: true });
    }
  });
}


/* ============================================================
   OPTIMISTIC REORDER (0ms UI + BACKGROUND SAVE)
   ============================================================ */

async function moveRow(direction) {
  if (state.selectedIndex === null) return;
  const cur = state.selectedIndex;
  const next = direction === 'up' ? cur - 1 : cur + 1;
  if (next < 0 || next >= state.routes.length) return;

  const tmp = state.routes[cur];
  state.routes[cur] = state.routes[next];
  state.routes[next] = tmp;
  state.routes.forEach((r, i) => { r.sequence = i + 1; });

  state.selectedIndex = next;
  $('#btnMoveUp').disabled = (next === 0);
  $('#btnMoveDown').disabled = (next === state.routes.length - 1);
  renderTable();

  setLiveStatus('busy', 'Saving order…');
  try {
    await api.mutateGas('reorderRoutes', {
      dueDate: state.dueDate,
      routes: state.routes.map((r) => ({ accountNo: r.accountNo, remarks: r.remarks || '' }))
    });
    setLiveStatus('ok', `Live · ${formatTimestamp(new Date())}`);
    showToast('Sequence saved', 'success');
  } catch (err) {
    setLiveStatus('offline', 'Order save failed');
    showToast('Failed to save order', 'error');
  }
}


/* ============================================================
   FILTERS, EVENTS & INSTANT BOOT SEQUENCE
   ============================================================ */

function initFilters() {
  const monthSelect = $('#month');
  const yearSelect = $('#year');
  const now = new Date();

  monthSelect.innerHTML = '';
  MONTHS.forEach((m, i) => {
    const opt = document.createElement('option');
    opt.value = m;
    opt.textContent = m;
    if (i === now.getMonth()) opt.selected = true;
    monthSelect.appendChild(opt);
  });

  yearSelect.innerHTML = '';
  const cy = now.getFullYear();
  for (let y = cy - 2; y <= cy + 2; y++) {
    const opt = document.createElement('option');
    opt.value = String(y);
    opt.textContent = String(y);
    if (y === cy) opt.selected = true;
    yearSelect.appendChild(opt);
  }

  state.month = monthSelect.value;
  state.year = yearSelect.value;
}

async function switchFilterView() {
  deselectRow();
  state.lastHash = '';
  // Instant cache hydrate if this view was visited before
  const cached = await CACHE.get(routeCacheKey(state.dueDate, state.month, state.year));
  if (cached && Array.isArray(cached.routes)) {
    state.routes = cached.routes;
    state.lastHash = cached.hash || '';
    renderTable();
    renderTotals();
    syncRoute({ quiet: true });
  } else {
    syncRoute({ quiet: false, force: true });
  }
}

function initEventListeners() {
  $('#themeToggle').addEventListener('click', () => applyTheme(!state.isLight));
  $('#btnAddRow').addEventListener('click', showAddRowModal);
  $('#btnSync').addEventListener('click', () => syncRoute({ quiet: false, force: true }));
  $('#btnClearAll').addEventListener('click', showClearAllConfirm);

  $('#btnEditRow').addEventListener('click', showEditRowModal);
  $('#btnDeleteRow').addEventListener('click', showDeleteConfirm);
  $('#btnMoveUp').addEventListener('click', () => moveRow('up'));
  $('#btnMoveDown').addEventListener('click', () => moveRow('down'));
  $('#btnClosePanel').addEventListener('click', deselectRow);

  $('#modalClose').addEventListener('click', closeModal);
  $('#modalOverlay').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeModal();
  });

  $('#bootRetry').addEventListener('click', () => bootApp());
  $('#bootSkip').addEventListener('click', () => BOOT.hide());

  // Segmented Due Date control
  document.querySelectorAll('#dueSegment .due-opt').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextDue = btn.dataset.due;
      if (nextDue === state.dueDate) return;
      state.dueDate = nextDue;
      document.querySelectorAll('#dueSegment .due-opt').forEach((b) => {
        const on = b.dataset.due === nextDue;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      switchFilterView();
    });
  });

  $('#month').addEventListener('change', (e) => {
    state.month = e.target.value;
    switchFilterView();
  });

  $('#year').addEventListener('change', (e) => {
    state.year = e.target.value;
    switchFilterView();
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (isModalOpen()) closeModal();
      else if (state.selectedIndex !== null) deselectRow();
    }
  });

  // Auto-pulse heartbeat when collector returns to tab or reconnects
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && navigator.onLine) {
      syncRoute({ quiet: true, isHeartbeat: true });
    }
  });

  window.addEventListener('online', () => {
    syncRoute({ quiet: true, isHeartbeat: true });
  });

  window.addEventListener('offline', () => {
    setLiveStatus('offline', 'Offline');
  });
}

async function bootApp() {
  $('#bootErr').hidden = true;
  $('#bootScreen').classList.remove('boot-has-err', 'out');

  // 1. Instant IndexedDB cache check (< 300ms restore)
  const [cachedMembers, cachedRoute] = await Promise.all([
    CACHE.get('members_dir'),
    CACHE.get(routeCacheKey(state.dueDate, state.month, state.year))
  ]);

  if (cachedMembers && Array.isArray(cachedMembers.list)) {
    state.members = cachedMembers.list;
  }

  if (cachedRoute && Array.isArray(cachedRoute.routes) && cachedRoute.routes.length > 0) {
    state.routes = cachedRoute.routes;
    state.lastHash = cachedRoute.hash || '';
    renderTable();
    renderTotals();
    BOOT.setStep('members', 'done');
    BOOT.setStep('routes', 'done');
    BOOT.setStep('payments', 'done');
    BOOT.setProgress(100, 'Restoring workspace…');
    setTimeout(() => BOOT.hide(), 280);

    // Silent live refresh from Supabase
    Promise.all([loadMembersDirectory(), syncRoute({ quiet: true })]);
    startHeartbeat();
    return;
  }

  // 2. Cold boot from Supabase (parallel members + collectionRoute)
  BOOT.setStep('members', 'active');
  BOOT.setStep('routes', 'active');
  BOOT.setProgress(28, 'Loading members & routes from Supabase…');

  try {
    const [memOk] = await Promise.all([
      loadMembersDirectory().then((ok) => {
        BOOT.setStep('members', ok ? 'done' : 'error');
        BOOT.setProgress(62, 'Joining payments…');
        return ok;
      }),
      syncRoute({ quiet: true, force: true }).then(() => {
        BOOT.setStep('routes', 'done');
        BOOT.setStep('payments', 'done');
      })
    ]);

    BOOT.setProgress(100, 'Workspace ready');
    setTimeout(() => BOOT.hide(), 240);
    startHeartbeat();
  } catch (err) {
    BOOT.showError('Failed to connect: ' + err.message);
  }
}

function init() {
  initTheme();
  initFilters();
  initEventListeners();
  renderTable();
  renderTotals();
  bootApp();
}

document.addEventListener('DOMContentLoaded', init);
