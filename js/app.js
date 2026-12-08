import { computePlan, formatM, calcBoxes } from './calc.js';
import { resizeImageToBase64, parseOrderImageWithGemini } from './gemini.js';
import { loadState, saveState, loadSecrets, saveSecrets, pushToGist, pullFromGist, getDefaultState } from './storage.js';

let state = loadState();
let secrets = loadSecrets();
let currentTab = 'work';
let scanResult = null;
let scanPreview = '';
let scanLoading = false;
let scanError = '';

const mainEl = document.getElementById('mainContent');
const toastEl = document.getElementById('toast');
const updatedBadgeEl = document.getElementById('lastUpdatedBadge');
const printModalEl = document.getElementById('printModal');
const actionModalEl = document.getElementById('actionModal');
const printSheetEl = document.getElementById('printSheet');

let printOptions = {
  mode: 'ship_only', // 'ship_only' | 'prod_only' | 'ship_first'
  showNote: false,
};

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  setTimeout(() => toastEl.classList.remove('show'), 2400);
}

function updateBadge() {
  if (!state.updatedAt) return;
  const d = new Date(state.updatedAt);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  updatedBadgeEl.textContent = `최근 반영 ${hh}:${mm}`;
}

function commit() {
  saveState(state);
  updateBadge();
  render();
}

function addProduction(spec, qty, note = '작업 완료') {
  const numSpec = Number(spec);
  const numQty = Number(qty);
  if (!numSpec || numQty <= 0) return;

  const item = state.items.find((i) => Number(i.spec) === numSpec);
  if (!item) return;

  if (!state.cuttingPending || typeof state.cuttingPending !== 'object') state.cuttingPending = {};
  item.currentStock = Number(item.currentStock || 0) + numQty;
  const curCut = Number(state.cuttingPending[numSpec] || 0);
  if (curCut > 0) {
    const nextCut = Math.max(0, curCut - numQty);
    if (nextCut === 0) delete state.cuttingPending[numSpec];
    else state.cuttingPending[numSpec] = nextCut;
  }
  state.logs.unshift({
    id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    type: 'produce',
    spec: numSpec,
    qty: numQty,
    note,
    at: new Date().toISOString(),
  });
  if (state.logs.length > 100) state.logs = state.logs.slice(0, 100);
  commit();
  showToast(`${numSpec}mm +${numQty.toLocaleString()}개 포장완료 (재고 반영)`);
}

function addCutting(spec, qty, note = '') {
  const numSpec = Number(spec);
  const numQty = Number(qty);
  if (!numQty || numQty <= 0) return showToast('수량을 확인해 주세요');
  if (!state.cuttingPending || typeof state.cuttingPending !== 'object') state.cuttingPending = {};
  state.cuttingPending[numSpec] = Number(state.cuttingPending[numSpec] || 0) + numQty;
  state.logs.unshift({
    id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    type: 'cut',
    spec: numSpec,
    qty: numQty,
    note,
    at: new Date().toISOString(),
  });
  if (state.logs.length > 100) state.logs = state.logs.slice(0, 100);
  commit();
  showToast(`${numSpec}mm ${numQty.toLocaleString()}개 커팅완료 (포장 대기)`);
}

function undoLog(logId) {
  const idx = state.logs.findIndex((l) => l.id === logId);
  if (idx === -1) return;
  const log = state.logs[idx];
  if (log.type === 'produce') {
    const item = state.items.find((i) => Number(i.spec) === Number(log.spec));
    if (item) {
      item.currentStock = Math.max(0, Number(item.currentStock || 0) - Number(log.qty));
    }
  } else if (log.type === 'cut') {
    if (state.cuttingPending && state.cuttingPending[log.spec]) {
      const nextCut = Math.max(0, Number(state.cuttingPending[log.spec]) - Number(log.qty));
      if (nextCut === 0) delete state.cuttingPending[log.spec];
      else state.cuttingPending[log.spec] = nextCut;
    }
  } else if (log.type === 'ship') {
    const order = state.orders.find((o) => o.id === log.orderId);
    if (order) order.shipped = false;
    for (const line of log.lines || []) {
      const item = state.items.find((i) => Number(i.spec) === Number(line.spec));
      if (item) item.currentStock = Number(item.currentStock || 0) + Number(line.qty);
    }
  }
  state.logs.splice(idx, 1);
  commit();
  showToast('방금 기록을 되돌렸어요');
}

function completeShipment(orderId) {
  const order = state.orders.find((o) => o.id === orderId);
  if (!order || order.shipped) return;
  if (!confirm(`${order.dueDate || '출하 예정'} 물량(${order.lines.reduce((s, l) => s + l.qty, 0).toLocaleString()}개)을 출하 완료 처리할까요? 현재고에서 차감됩니다.`)) {
    return;
  }
  for (const line of order.lines) {
    const item = state.items.find((i) => Number(i.spec) === Number(line.spec));
    if (item) {
      item.currentStock = Math.max(0, Number(item.currentStock || 0) - Number(line.qty));
    }
  }
  order.shipped = true;
  order.shippedAt = new Date().toISOString();
  state.logs.unshift({
    id: `log_${Date.now()}`,
    type: 'ship',
    orderId: order.id,
    lines: order.lines,
    note: `${order.dueDate || '출하'} 출하 완료`,
    at: new Date().toISOString(),
  });
  commit();
  showToast('출하 완료 처리 및 재고 차감됨');
}

function formatKorDate(iso) {
  if (!iso) return '-';
  const parts = iso.split('-');
  if (parts.length === 3) {
    return `${Number(parts[1])}월 ${String(Number(parts[2])).padStart(2, '0')}일`;
  }
  return iso;
}

function buildScheduleRows(plan) {
  const activeOrders = (state.orders || []).filter((o) => !o.shipped);
  const margin = Number(state.settings?.fabricMarginMm ?? 10);

  // 품목별 사이클 단위 및 현재고 맵
  const itemMap = new Map();
  for (const r of plan.rows) {
    itemMap.set(r.spec, { ...r });
  }

  // 1) 위쪽: 발주서 출하 물량 (전 품목 빠짐없이, 쪼개지 않고 총 수량 그대로 표기)
  const shipRows = [];
  const sortedOrders = [...activeOrders].sort((a, b) => (a.dueDate || '9999').localeCompare(b.dueDate || '9999'));
  const usedStockForShip = new Map();

  for (const o of sortedOrders) {
    const dateLabel = formatKorDate(o.dueDate);
    const lines = [...(o.lines || [])].sort((a, b) => b.spec - a.spec);
    for (const l of lines) {
      const spec = Number(l.spec);
      const qty = Number(l.qty || 0);
      if (qty <= 0) continue;
      const info = itemMap.get(spec);
      const curStock = info?.currentStock || 0;
      const alreadyUsed = usedStockForShip.get(spec) || 0;
      const availStock = Math.max(0, curStock - alreadyUsed);

      let cutMark = '';
      if (availStock >= qty) {
        cutMark = 'o';
        usedStockForShip.set(spec, alreadyUsed + qty);
      } else if (availStock > 0) {
        cutMark = `${availStock}`;
        usedStockForShip.set(spec, alreadyUsed + availStock);
      }

      const m = Math.round(((spec + margin) * qty / 1000) * 100) / 100;
      shipRows.push({
        spec,
        qty,
        due: dateLabel,
        cut: cutMark,
        note: printOptions.showNote ? `${formatM(m)}M (${getBoxStr(m)})` : '',
      });
    }
  }

  // 2) 아래쪽: 재고 보충 사이클 물량 (전부 출하예정 '-')
  const stockRows = [];
  if (printOptions.mode === 'cycle') {
    for (const c of plan.cycles) {
      if (c.isUrgent) continue; // 출하 부족분은 이미 위쪽 출하 목록에 포함됨
      for (const t of c.tasks) {
        stockRows.push({
          spec: t.spec,
          qty: t.qty,
          due: '-',
          cut: '',
          note: printOptions.showNote ? `${formatM(t.fabricM)}M (${getBoxStr(t.fabricM)})` : '',
        });
      }
      stockRows.push({ blank: true });
    }
  } else {
    // 1차 재고보충 -> 2차 재고보충 순 (단위별 깔끔하게 나열)
    for (const c of plan.cycles) {
      if (c.isUrgent) continue;
      for (const t of c.tasks) {
        stockRows.push({
          spec: t.spec,
          qty: t.qty,
          due: '-',
          cut: '',
          note: printOptions.showNote ? `${formatM(t.fabricM)}M (${getBoxStr(t.fabricM)})` : '',
        });
      }
    }
  }

  const result = [...shipRows];
  if (shipRows.length && stockRows.length) result.push({ blank: true });
  result.push(...stockRows);
  if (!result.length || !result[result.length - 1].blank) result.push({ blank: true });
  return result;
}

// 납기 빠른 순 발주서 품목별 현재고 배분 계산 (출하관리표 연동)
function computeOrderAllocations() {
  const activeOrders = (state.orders || [])
    .filter((o) => !o.shipped)
    .sort((a, b) => (a.dueDate || '9999').localeCompare(b.dueDate || '9999'));
  const stockMap = new Map((state.items || []).map((it) => [Number(it.spec), Number(it.currentStock || 0)]));
  const usedStock = new Map();
  const orderMap = new Map();

  for (const o of activeOrders) {
    const lines = [...(o.lines || [])].sort((a, b) => b.spec - a.spec);
    const allocLines = lines.map((l) => {
      const spec = Number(l.spec);
      const qty = Number(l.qty || 0);
      const curStock = stockMap.get(spec) ?? 0;
      const used = usedStock.get(spec) || 0;
      const avail = Math.max(0, curStock - used);
      const allocated = Math.min(qty, avail);
      usedStock.set(spec, used + allocated);
      return {
        spec,
        qty,
        allocated,
        shortage: Math.max(0, qty - allocated),
        done: allocated >= qty && qty > 0,
      };
    });
    const totalQty = allocLines.reduce((s, x) => s + x.qty, 0);
    const totalAlloc = allocLines.reduce((s, x) => s + x.allocated, 0);
    orderMap.set(o.id, { allocLines, totalQty, totalAlloc });
  }
  return { activeOrders, orderMap };
}

function buildSheetHTML(plan) {
  const margin = Number(state.settings?.fabricMarginMm ?? 10);
  const { activeOrders, orderMap } = computeOrderAllocations();

  if (printOptions.mode === 'ship_only') {
    const rows = [];
    for (const o of activeOrders) {
      const due = formatKorDate(o.dueDate);
      const alloc = orderMap.get(o.id);
      for (const l of alloc.allocLines) {
        const m = Math.round(((l.spec + margin) * l.qty / 1000) * 100) / 100;
        const statusStr = l.done ? '완료 (o)' : `${l.shortage} 부족`;
        rows.push({
          due,
          spec: l.spec,
          qty: l.qty,
          allocated: l.allocated,
          statusStr,
          note: printOptions.showNote ? `${formatM(m)}M (${getBoxStr(m)})` : '',
        });
      }
      rows.push({ blank: true });
    }
    return `
      <h1 class="sheet-title">출하 관리표</h1>
      <table class="sheet-table">
        <thead>
          <tr>
            <th style="width:17%;">출하예정</th>
            <th style="width:12%;">사이즈</th>
            <th style="width:14%;">발주</th>
            <th style="width:14%;">확보</th>
            <th style="width:20%;">상태</th>
            <th style="width:23%;">출하/비고</th>
          </tr>
        </thead>
        <tbody>
          ${rows
            .map((r) =>
              r.blank
                ? `<tr><td></td><td></td><td></td><td></td><td></td><td></td></tr>`
                : `<tr><td>${r.due}</td><td>${r.spec}</td><td>${r.qty}</td><td>${r.allocated}</td><td>${r.statusStr}</td><td>${r.note || ''}</td></tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
  }

  if (printOptions.mode === 'prod_only') {
    const rows = [];
    const cutPool = { ...(state.cuttingPending || {}) };
    for (const c of plan.cycles) {
      const tag = c.isUrgent ? '최우선' : c.label.replace(' 사이클', '').replace(' (재고 보충)', '');
      for (const t of c.tasks) {
        const availCut = Number(cutPool[t.spec] || 0);
        let cutMark = '';
        if (availCut >= t.qty) {
          cutMark = 'o';
          cutPool[t.spec] = availCut - t.qty;
        } else if (availCut > 0) {
          cutMark = `${availCut}`;
          cutPool[t.spec] = 0;
        }
        rows.push({
          spec: t.spec,
          qty: t.qty,
          tag,
          cut: cutMark,
          note: printOptions.showNote ? `${formatM(t.fabricM)}M (${getBoxStr(t.fabricM)})` : '',
        });
      }
      rows.push({ blank: true });
    }
    return `
      <h1 class="sheet-title">쫄대 생산 계획표</h1>
      <table class="sheet-table">
        <thead>
          <tr>
            <th style="width:16%;">사이즈</th>
            <th style="width:16%;">수량</th>
            <th style="width:18%;">구분</th>
            <th style="width:13%;">커팅</th>
            <th style="width:13%;">포장</th>
            <th style="width:24%;">비고</th>
          </tr>
        </thead>
        <tbody>
          ${rows
            .map((r) =>
              r.blank
                ? `<tr><td></td><td></td><td></td><td></td><td></td><td></td></tr>`
                : `<tr><td>${r.spec}</td><td>${r.qty}</td><td>${r.tag}</td><td>${r.cut || ''}</td><td></td><td>${r.note || ''}</td></tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
  }

  // ship_first: 통합 양식
  const shipRows = [];
  for (const o of activeOrders) {
    const due = formatKorDate(o.dueDate);
    const alloc = orderMap.get(o.id);
    for (const l of alloc.allocLines) {
      const m = Math.round(((l.spec + margin) * l.qty / 1000) * 100) / 100;
      const cutMark = l.done ? 'o' : (l.allocated > 0 ? `${l.allocated}` : '');
      shipRows.push({
        spec: l.spec,
        qty: l.qty,
        due,
        cut: cutMark,
        note: printOptions.showNote ? `${formatM(m)}M (${getBoxStr(m)})` : '',
      });
    }
  }
  const stockRows = [];
  for (const c of plan.cycles) {
    if (c.isUrgent) continue;
    for (const t of c.tasks) {
      stockRows.push({
        spec: t.spec,
        qty: t.qty,
        due: '-',
        cut: '',
        note: printOptions.showNote ? `${formatM(t.fabricM)}M (${getBoxStr(t.fabricM)})` : '',
      });
    }
  }
  const rows = [...shipRows];
  if (shipRows.length && stockRows.length) rows.push({ blank: true });
  rows.push(...stockRows);
  rows.push({ blank: true });

  return `
    <h1 class="sheet-title">쫄대 작업 일정</h1>
    <table class="sheet-table">
      <thead>
        <tr>
          <th style="width:16%;">사이즈</th>
          <th style="width:16%;">수량</th>
          <th style="width:22%;">출하예정</th>
          <th style="width:13%;">커팅</th>
          <th style="width:13%;">포장</th>
          <th style="width:20%;">비고</th>
        </tr>
      </thead>
      <tbody>
        ${rows
          .map((r) =>
            r.blank
              ? `<tr><td></td><td></td><td></td><td></td><td></td><td></td></tr>`
              : `<tr><td>${r.spec}</td><td>${r.qty}</td><td>${r.due}</td><td>${r.cut || ''}</td><td></td><td>${r.note || ''}</td></tr>`
          )
          .join('')}
      </tbody>
    </table>
  `;
}

function openPrintModal() {
  const plan = computePlan(state);
  const sheetHtml = buildSheetHTML(plan);
  printSheetEl.innerHTML = sheetHtml;

  printModalEl.innerHTML = `
    <div class="print-modal-box">
      <div class="card-header">
        <h2 class="card-title">🖨️ 작업·출하 일정표 출력</h2>
        <button id="closePrintModalBtn" class="btn btn-outline btn-sm">닫기</button>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;margin-bottom:8px;">
        <button class="btn btn-sm ${printOptions.mode === 'ship_only' ? 'btn-primary' : 'btn-outline'}" id="optShipOnly" style="padding:7px 4px;font-size:12px;">📦 출하관리표</button>
        <button class="btn btn-sm ${printOptions.mode === 'prod_only' ? 'btn-primary' : 'btn-outline'}" id="optProdOnly" style="padding:7px 4px;font-size:12px;">🏭 생산계획표</button>
        <button class="btn btn-sm ${printOptions.mode === 'ship_first' ? 'btn-primary' : 'btn-outline'}" id="optShipFirst" style="padding:7px 4px;font-size:12px;">📋 통합양식</button>
      </div>
      <label style="display:flex;align-items:center;gap:6px;font-size:13px;margin-bottom:6px;cursor:pointer;">
        <input type="checkbox" id="optShowNote" ${printOptions.showNote ? 'checked' : ''} />
        비고란에 필요 원단(M/box) 같이 표시하기
      </label>
      <div class="sheet-preview">${sheetHtml}</div>
      <div style="display:flex;gap:8px;margin-top:12px;">
        <button id="doPrintBtn" class="btn btn-green btn-full">🖨️ 인쇄 / PDF로 저장</button>
      </div>
    </div>
  `;
  printModalEl.classList.remove('hidden');

  document.getElementById('closePrintModalBtn').addEventListener('click', () => {
    printModalEl.classList.add('hidden');
  });
  document.getElementById('optShipOnly').addEventListener('click', () => {
    printOptions.mode = 'ship_only';
    openPrintModal();
  });
  document.getElementById('optProdOnly').addEventListener('click', () => {
    printOptions.mode = 'prod_only';
    openPrintModal();
  });
  document.getElementById('optShipFirst').addEventListener('click', () => {
    printOptions.mode = 'ship_first';
    openPrintModal();
  });
  document.getElementById('optShowNote').addEventListener('change', (e) => {
    printOptions.showNote = e.target.checked;
    openPrintModal();
  });
  document.getElementById('doPrintBtn').addEventListener('click', () => {
    window.print();
  });
}

function openQtyModal({ type, spec, needQty, doneCutQty, label }) {
  const isCut = type === 'cut';
  const remCut = Math.max(0, needQty - doneCutQty);
  const defaultQty = isCut ? (remCut || needQty) : (doneCutQty > 0 ? Math.min(doneCutQty, needQty) : needQty);
  const title = isCut ? `✂️ ${spec}mm 커팅 수량 입력` : `📦 ${spec}mm 포장 완료 입력`;
  const subText = isCut
    ? `목표 ${needQty.toLocaleString()}개 중 현재 ${doneCutQty.toLocaleString()}개 커팅됨 (${remCut.toLocaleString()}개 남음)`
    : `목표 ${needQty.toLocaleString()}개 (현재 커팅 대기 ${doneCutQty.toLocaleString()}개)`;

  actionModalEl.innerHTML = `
    <div class="print-modal-box" style="max-width:360px;">
      <div class="card-header" style="margin-bottom:8px;">
        <h2 class="card-title">${title}</h2>
        <button id="closeActionModalBtn" class="btn btn-outline btn-sm">닫기</button>
      </div>
      <div style="font-size:12.5px;color:var(--muted);margin-bottom:10px;">${subText}</div>
      <div class="form-group">
        <label class="form-label">이번에 작업한 수량 (개)</label>
        <input id="modalQtyInput" type="number" class="input" value="${defaultQty}" min="1" step="50" style="font-size:18px;font-weight:700;text-align:center;" />
      </div>
      <div style="display:flex;gap:6px;margin-bottom:12px;">
        <button class="btn btn-outline btn-sm modal-preset" data-qty="500" style="flex:1;">500</button>
        <button class="btn btn-outline btn-sm modal-preset" data-qty="1000" style="flex:1;">1,000</button>
        <button class="btn btn-outline btn-sm modal-preset" data-qty="${defaultQty}" style="flex:1;">남은전체(${defaultQty})</button>
      </div>
      <button id="confirmActionModalBtn" class="btn ${isCut ? 'btn-primary' : 'btn-green'} btn-full">
        ${isCut ? '✂️ 커팅 수량 반영' : '📦 포장 완료 (재고 반영)'}
      </button>
    </div>
  `;
  actionModalEl.classList.remove('hidden');

  const inp = document.getElementById('modalQtyInput');
  setTimeout(() => { inp.focus(); inp.select(); }, 50);

  document.getElementById('closeActionModalBtn').addEventListener('click', () => {
    actionModalEl.classList.add('hidden');
  });
  actionModalEl.querySelectorAll('.modal-preset').forEach((b) => {
    b.addEventListener('click', () => {
      inp.value = b.dataset.qty;
    });
  });
  document.getElementById('confirmActionModalBtn').addEventListener('click', () => {
    const qty = Number(inp.value);
    if (!qty || qty <= 0) return showToast('수량을 입력해 주세요');
    actionModalEl.classList.add('hidden');
    if (isCut) addCutting(spec, qty, label);
    else addProduction(spec, qty, label);
  });
}

function getBoxStr(meters) {
  const perBox = Number(state.settings?.metersPerBox ?? 310);
  return `${calcBoxes(meters, perBox)}box`;
}

function renderWorkTab(plan) {
  const { summary, cycles, rows } = plan;
  const activeOrders = (state.orders || []).filter((o) => !o.shipped);
  const nextOrder = [...activeOrders].sort((a, b) => (a.dueDate || '9999').localeCompare(b.dueDate || '9999'))[0];

  if (!state.items.length) {
    return `
      <div class="card empty-state">
        <p style="font-size:15px;font-weight:700;color:var(--text);margin:0 0 8px;">등록된 품목이 아직 없어요</p>
        <p style="margin:0 0 14px;">[설정] 탭에서 초기 데이터를 불러오거나, [재고·원단] 탭에서 규격을 추가해 주세요.</p>
        <button class="btn btn-primary" data-goto="settings">설정에서 데이터 불러오기</button>
      </div>
    `;
  }

  let html = `
    <div class="card">
      <div class="card-header">
        <h2 class="card-title">📊 전체 생산 현황</h2>
        ${
          nextOrder
            ? `<span class="badge ${summary.allShipReady ? 'badge-green' : 'badge-orange'}">
                ${nextOrder.dueDate || '출하'} ${summary.allShipReady ? '출하 가능' : '생산 중'}
               </span>`
            : `<span class="badge badge-blue">출하 대기 없음</span>`
        }
      </div>
      <div class="kpi-grid">
        <div class="kpi-box">
          <div class="kpi-label">잔여 추가 생산</div>
          <div class="kpi-val">${summary.totalNeedProd.toLocaleString()}개</div>
          <div class="kpi-sub">현재고 ${summary.totalCurrent.toLocaleString()}개</div>
        </div>
        <div class="kpi-box">
          <div class="kpi-label">남은 필요 원단</div>
          <div class="kpi-val">${formatM(summary.totalFabricM)} M (${getBoxStr(summary.totalFabricM)})</div>
          <div class="kpi-sub">여유 +${state.settings?.fabricMarginMm ?? 10}mm · 1box=${state.settings?.metersPerBox ?? 310}M</div>
        </div>
      </div>
      <div class="progress-wrap">
        <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px;">
          <span style="color:var(--muted);">전체 진행률 (재고+출하 기준)</span>
          <strong>${summary.overallProgress}%</strong>
        </div>
        <div class="progress-bar-bg">
          <div class="progress-bar-fill" style="width:${summary.overallProgress}%"></div>
        </div>
      </div>
      <div style="margin-top:10px;">
        <button id="openPrintBtn" class="btn btn-outline btn-full">🖨️ 쫄대 작업 일정표 출력 / PDF 저장</button>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <h2 class="card-title">✏️ 오늘 작업 실적 입력</h2>
      </div>
      <div class="quick-input-grid" style="grid-template-columns: 1fr 86px;">
        <select id="quickSpec" class="input">
          ${rows.map((r) => `<option value="${r.spec}">${r.spec}mm (재고 ${r.currentStock.toLocaleString()} / 목표 ${r.targetStock.toLocaleString()})</option>`).join('')}
        </select>
        <input id="quickQty" type="number" class="input input-sm" value="500" step="100" min="1" />
      </div>
      <div style="display:flex;gap:6px;margin-top:8px;">
        <button class="btn btn-outline btn-sm quick-preset" data-qty="500" style="flex:1;">+500</button>
        <button class="btn btn-outline btn-sm quick-preset" data-qty="1000" style="flex:1;">+1,000</button>
        <button class="btn btn-outline btn-sm quick-preset" data-qty="1500" style="flex:1;">+1,500</button>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px;">
        <button id="quickCutBtn" class="btn btn-primary btn-sm">✂️ 커팅만 반영</button>
        <button id="quickAddBtn" class="btn btn-green btn-sm">📦 포장 완료 반영</button>
      </div>
    </div>
  `;

  if (!cycles.length) {
    html += `
      <div class="card empty-state">
        <p style="font-size:15px;font-weight:700;color:var(--green);margin:0;">🎉 목표 재고와 출하 물량이 모두 확보되었어요!</p>
      </div>
    `;
  } else {
    const cutPool = { ...(state.cuttingPending || {}) };
    for (const c of cycles) {
      html += `
      <div class="card" style="${c.isUrgent ? 'border:1.5px solid #f97316;background:#fffaf5;' : ''}">
          <div class="card-header">
            <h2 class="card-title">${c.label}</h2>
            <span class="badge ${c.isUrgent ? 'badge-orange' : 'badge-blue'}">${c.totalQty.toLocaleString()}개 · ${formatM(c.totalFabricM)} M (${getBoxStr(c.totalFabricM)})</span>
          </div>
          <div>
            ${c.tasks
              .map((t) => {
                const availCut = Number(cutPool[t.spec] || 0);
                let cutDone = false;
                let partialCut = 0;
                if (availCut >= t.qty) {
                  cutDone = true;
                  cutPool[t.spec] = availCut - t.qty;
                } else if (availCut > 0) {
                  partialCut = availCut;
                  cutPool[t.spec] = 0;
                }
                const cutBadge = cutDone
                  ? `<span class="badge badge-blue" style="margin-left:4px;">✂️ 커팅완료(포장대기)</span>`
                  : partialCut > 0
                  ? `<span class="badge badge-blue" style="margin-left:4px;">✂️ ${partialCut.toLocaleString()}/${t.qty.toLocaleString()} (${(t.qty - partialCut).toLocaleString()} 남음)</span>`
                  : '';
                return `
              <div class="task-row" style="gap:8px;">
                <div class="task-left" style="min-width:0;flex:1;">
                  <span class="task-spec" style="display:flex;flex-wrap:wrap;align-items:center;gap:4px;">${t.spec}mm ${cutBadge}</span>
                  <span class="task-meta">${t.qty.toLocaleString()}개 · 원단 ${formatM(t.fabricM)} M (${getBoxStr(t.fabricM)})</span>
                </div>
                <div class="task-right" style="display:flex;gap:4px;flex-shrink:0;">
                  ${cutDone ? '' : `<button class="btn btn-outline btn-sm cut-task-btn" data-spec="${t.spec}" data-qty="${t.qty}" data-done="${partialCut}" data-label="${c.label}" style="padding:5px 8px;">✂️ 커팅</button>`}
                  <button class="btn btn-green btn-sm complete-task-btn" data-spec="${t.spec}" data-qty="${t.qty}" data-done="${cutDone ? t.qty : partialCut}" data-label="${c.label}" style="padding:5px 8px;">📦 포장</button>
                </div>
              </div>`;
              })
              .join('')}
          </div>
        </div>
      `;
    }
  }

  if (state.logs.length) {
    html += `
      <div class="card">
        <div class="card-header">
          <h2 class="card-title">🕒 최근 작업 기록</h2>
        </div>
        <div>
          ${state.logs
            .slice(0, 8)
            .map((l) => {
              const dt = new Date(l.at);
              const tStr = `${dt.getMonth() + 1}/${dt.getDate()} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
              const desc =
                l.type === 'produce'
                  ? `📦 ${l.spec}mm +${Number(l.qty).toLocaleString()}개 포장완료 (${l.note || '생산'})`
                  : l.type === 'cut'
                  ? `✂️ ${l.spec}mm ${Number(l.qty).toLocaleString()}개 커팅완료 (${l.note || '커팅'})`
                  : l.note || '출하 완료';
              return `
                <div class="task-row">
                  <div class="task-left">
                    <span style="font-size:13px;font-weight:600;">${desc}</span>
                    <span class="task-meta">${tStr}</span>
                  </div>
                  <button class="btn btn-outline btn-sm undo-log-btn" data-id="${l.id}">되돌리기</button>
                </div>`;
            })
            .join('')}
        </div>
      </div>
    `;
  }

  return html;
}

function renderStockTab(plan) {
  const { rows, summary } = plan;
  return `
    <div class="card">
      <div class="card-header">
        <h2 class="card-title">📋 규격별 재고·필요 원단</h2>
        <span class="badge badge-blue">총 ${formatM(summary.totalFabricM)} M (${getBoxStr(summary.totalFabricM)})</span>
      </div>
      ${
        rows.length
          ? `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>규격</th>
                <th>현재고</th>
                <th>출하</th>
                <th>목표</th>
                <th>생산필요</th>
                <th>원단(M)</th>
              </tr>
            </thead>
            <tbody>
              ${rows
                .map(
                  (r) => `
                <tr>
                  <td>${r.spec}</td>
                  <td>
                    <input type="number" class="input input-sm stock-edit-input" data-spec="${r.spec}" value="${r.currentStock}" min="0" step="100" style="width:68px;padding:4px 6px;" />
                  </td>
                  <td>${r.shipQty ? r.shipQty.toLocaleString() : '-'}</td>
                  <td>${r.targetStock.toLocaleString()}</td>
                  <td style="font-weight:700;color:${r.needProd > 0 ? 'var(--accent)' : 'var(--green)'};">${r.needProd.toLocaleString()}</td>
                  <td>${formatM(r.fabricM)}</td>
                </tr>`
                )
                .join('')}
              <tr style="font-weight:800;background:#f8fafc;">
                <td>합계</td>
                <td>${summary.totalCurrent.toLocaleString()}</td>
                <td>${summary.totalShip.toLocaleString()}</td>
                <td>${summary.totalTarget.toLocaleString()}</td>
                <td>${summary.totalNeedProd.toLocaleString()}</td>
                <td>${formatM(summary.totalFabricM)}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p style="font-size:11px;color:var(--muted);margin:8px 0 0;">* 현재고 숫자를 직접 고치면 자동으로 반영·저장됩니다.</p>
      `
          : `<div class="empty-state">등록된 규격이 없습니다.</div>`
      }
    </div>

    <div class="card">
      <div class="card-header">
        <h2 class="card-title">➕ 규격 추가 / 기준 수정</h2>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
        <div class="form-group">
          <label class="form-label">규격 (mm)</label>
          <input id="itemSpec" type="number" class="input" placeholder="예: 1200" />
        </div>
        <div class="form-group">
          <label class="form-label">현재고 (개)</label>
          <input id="itemCur" type="number" class="input" value="0" />
        </div>
        <div class="form-group">
          <label class="form-label">목표재고 (개)</label>
          <input id="itemTarget" type="number" class="input" value="2000" />
        </div>
        <div class="form-group">
          <label class="form-label">사이클 단위 (개)</label>
          <input id="itemUnit" type="number" class="input" value="1000" />
        </div>
      </div>
      <button id="saveItemBtn" class="btn btn-primary btn-full">규격 저장 / 업데이트</button>
    </div>
  `;
}

function renderOrdersTab() {
  const activeOrders = (state.orders || []).filter((o) => !o.shipped);
  const doneOrders = (state.orders || []).filter((o) => o.shipped);

  return `
    <div class="card">
      <div class="card-header">
        <h2 class="card-title">📷 발주서 사진 자동 인식</h2>
        <span class="badge badge-blue">Gemini AI</span>
      </div>
      <label class="upload-zone" for="orderImageInput">
        <input id="orderImageInput" type="file" accept="image/*" />
        <div style="font-size:14px;font-weight:700;color:var(--primary);margin-bottom:4px;">
          ${scanLoading ? '⏳ 발주서 읽는 중...' : '📸 발주서 사진 선택 또는 촬영'}
        </div>
        <div style="font-size:12px;color:var(--muted);">
          규격·수량·입고일을 자동으로 읽어 추가생산과 원단 M수를 계산합니다
        </div>
      </label>
      ${scanPreview ? `<div style="text-align:center;"><img src="${scanPreview}" class="preview-img" alt="발주서 미리보기" /></div>` : ''}
      ${
        scanError
          ? `
        <div style="margin-top:10px;padding:10px 12px;border-radius:10px;background:var(--red-bg);color:var(--red);font-size:13px;line-height:1.45;">
          <div style="font-weight:700;margin-bottom:4px;">⚠️ 발주서 인식에 실패했어요</div>
          <div>${scanError}</div>
          ${
            scanError.includes('API 키')
              ? `<button id="goSettingsForKeyBtn" class="btn btn-outline btn-sm" style="margin-top:8px;background:#fff;">⚙️ 설정에서 API 키 입력하기</button>`
              : ''
          }
        </div>`
          : ''
      }
      ${
        scanResult
          ? `
        <div style="margin-top:12px;border-top:1px solid var(--line);padding-top:12px;">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px;">
            <div class="form-group" style="margin:0;">
              <label class="form-label">발주번호</label>
              <input id="scanOrderNo" class="input" value="${scanResult.orderNo || ''}" placeholder="예: DS26-ST1105" />
            </div>
            <div class="form-group" style="margin:0;">
              <label class="form-label">출하(입고) 예정일</label>
              <input id="scanDueDate" type="date" class="input" value="${scanResult.dueDate || ''}" />
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>규격 (mm)</th>
                  <th>수량 (개)</th>
                  <th>삭제</th>
                </tr>
              </thead>
              <tbody id="scanLinesBody">
                ${scanResult.lines
                  .map(
                    (l, i) => `
                  <tr>
                    <td><input type="number" class="input input-sm scan-spec" data-idx="${i}" value="${l.spec}" /></td>
                    <td><input type="number" class="input input-sm scan-qty" data-idx="${i}" value="${l.qty}" /></td>
                    <td><button class="btn btn-outline btn-sm remove-scan-line" data-idx="${i}">✕</button></td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
          <div style="display:flex;gap:8px;margin-top:10px;">
            <button id="cancelScanBtn" class="btn btn-outline" style="flex:1;">취소</button>
            <button id="applyScanBtn" class="btn btn-green" style="flex:2;">출하 목록에 반영하기</button>
          </div>
        </div>
      `
          : ''
      }
    </div>

    <div class="card">
      <div class="card-header">
        <h2 class="card-title">🚚 출하 예정 목록 (생산 자동 연동)</h2>
        <span class="badge badge-orange">${activeOrders.length}건 대기</span>
      </div>
      ${
        activeOrders.length
          ? (() => {
              const { orderMap } = computeOrderAllocations();
              return activeOrders
                .map((o) => {
                  const totalQ = (o.lines || []).reduce((s, l) => s + Number(l.qty || 0), 0);
                  const alloc = orderMap.get(o.id);
                  return `
                    <div style="border:1px solid var(--line);border-radius:10px;padding:12px;margin-bottom:10px;">
                      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
                        <div>
                          <strong style="font-size:14px;">${o.dueDate || '출하일 미정'}</strong>
                          ${o.orderNo ? `<span style="font-size:12px;color:var(--muted);margin-left:6px;">(${o.orderNo})</span>` : ''}
                        </div>
                        <span class="badge ${alloc && alloc.totalAlloc >= totalQ ? 'badge-green' : 'badge-blue'}">확보 ${alloc ? alloc.totalAlloc.toLocaleString() : 0} / ${totalQ.toLocaleString()}개</span>
                      </div>
                      <div class="order-lines-grid">
                        ${(alloc ? alloc.allocLines : []).map((l) => {
                          const pct = l.qty > 0 ? Math.min(100, Math.round((l.allocated / l.qty) * 100)) : 0;
                          return `
                            <div class="order-line-item">
                              <div class="order-line-top">
                                <strong>${l.spec}mm · ${l.qty.toLocaleString()}개</strong>
                                <span class="${l.done ? 'order-badge-ok' : 'order-badge-short'}">
                                  ${l.done ? '확보 완료' : `${l.allocated.toLocaleString()} / ${l.qty.toLocaleString()} (${l.shortage.toLocaleString()} 부족)`}
                                </span>
                              </div>
                              <div class="order-line-bar"><div class="order-line-fill ${l.done ? 'done' : ''}" style="width:${pct}%"></div></div>
                            </div>
                          `;
                        }).join('')}
                      </div>
                      <div style="display:flex;gap:8px;">
                        <button class="btn btn-green btn-sm ship-order-btn" data-id="${o.id}" style="flex:1;">출하 완료 (재고 차감)</button>
                        <button class="btn btn-outline btn-sm delete-order-btn" data-id="${o.id}">삭제</button>
                      </div>
                    </div>
                  `;
                })
                .join('');
            })()
          : `<div class="empty-state">대기 중인 출하 발주가 없습니다.</div>`
      }
    </div>

    ${
      doneOrders.length
        ? `
      <div class="card">
        <div class="card-header">
          <h2 class="card-title">✅ 완료된 출하</h2>
        </div>
        ${doneOrders
          .slice(0, 5)
          .map(
            (o) => `
          <div class="task-row">
            <div class="task-left">
              <span style="font-size:13px;font-weight:700;">${o.dueDate || '출하 완료'} ${o.orderNo ? `(${o.orderNo})` : ''}</span>
              <span class="task-meta">총 ${(o.lines || []).reduce((s, l) => s + Number(l.qty || 0), 0).toLocaleString()}개</span>
            </div>
            <span class="badge badge-green">완료</span>
          </div>`
          )
          .join('')}
      </div>
    `
        : ''
    }
  `;
}

function renderSettingsTab() {
  return `
    <div class="card">
      <div class="card-header">
        <h2 class="card-title">🔑 발주서 사진 인식 (Gemini API)</h2>
      </div>
      <div class="form-group">
        <label class="form-label">Gemini API Key (내레이션 스튜디오 키와 동일)</label>
        <input id="geminiKeyInput" type="password" class="input" value="${secrets.geminiApiKey || ''}" placeholder="AIza..." />
      </div>
      <div class="form-group">
        <label class="form-label">원단 여유 치수 (mm)</label>
        <input id="marginInput" type="number" class="input" value="${state.settings?.fabricMarginMm ?? 10}" />
      </div>
      <div class="form-group">
        <label class="form-label">1박스당 원단 길이 (M)</label>
        <input id="boxMetersInput" type="number" class="input" value="${state.settings?.metersPerBox ?? 310}" />
      </div>
      <button id="saveSettingsBtn" class="btn btn-primary btn-full">설정 저장</button>
    </div>

    <div class="card">
      <div class="card-header">
        <h2 class="card-title">☁️ 비공개 GitHub Gist 동기화 (선택)</h2>
      </div>
      <div class="form-group">
        <label class="form-label">GitHub Personal Access Token (gist 권한)</label>
        <input id="ghTokenInput" type="password" class="input" value="${secrets.githubToken || ''}" placeholder="ghp_..." />
      </div>
      <div class="form-group">
        <label class="form-label">Gist ID (비워두면 자동 검색)</label>
        <input id="gistIdInput" class="input" value="${secrets.gistId || ''}" placeholder="자동 생성됨" />
      </div>
      <div style="display:flex;gap:8px;">
        <button id="gistPullBtn" class="btn btn-outline" style="flex:1;">불러오기</button>
        <button id="gistPushBtn" class="btn btn-accent" style="flex:1;">클라우드 저장</button>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <h2 class="card-title">💾 데이터 백업 / 초기 세팅 불러오기</h2>
      </div>
      <div style="display:flex;gap:8px;margin-bottom:10px;">
        <button id="copyJsonBtn" class="btn btn-outline" style="flex:1;">현재 데이터 복사</button>
        <button id="resetDataBtn" class="btn btn-red" style="flex:1;">초기화</button>
      </div>
      <div class="form-group">
        <label class="form-label">JSON 데이터 붙여넣기 (초기 세팅 / 복원)</label>
        <textarea id="importJsonArea" rows="4" class="input" placeholder='{"items":[...], "orders":[...]}'></textarea>
      </div>
      <button id="importJsonBtn" class="btn btn-primary btn-full">붙여넣은 JSON 불러오기</button>
    </div>
  `;
}

function bindEvents() {
  document.querySelectorAll('[data-goto]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.goto));
  });

  // Work tab
  const openPrintBtn = document.getElementById('openPrintBtn');
  if (openPrintBtn) {
    openPrintBtn.addEventListener('click', openPrintModal);
  }
  const quickCutBtn = document.getElementById('quickCutBtn');
  if (quickCutBtn) {
    quickCutBtn.addEventListener('click', () => {
      const spec = document.getElementById('quickSpec').value;
      const qty = Number(document.getElementById('quickQty').value);
      addCutting(spec, qty, '일일 커팅');
    });
  }
  const quickAddBtn = document.getElementById('quickAddBtn');
  if (quickAddBtn) {
    quickAddBtn.addEventListener('click', () => {
      const spec = document.getElementById('quickSpec').value;
      const qty = Number(document.getElementById('quickQty').value);
      addProduction(spec, qty, '일일 포장완료');
    });
  }
  document.querySelectorAll('.quick-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      const el = document.getElementById('quickQty');
      if (el) el.value = btn.dataset.qty;
    });
  });
  document.querySelectorAll('.cut-task-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      openQtyModal({
        type: 'cut',
        spec: Number(btn.dataset.spec),
        needQty: Number(btn.dataset.qty),
        doneCutQty: Number(btn.dataset.done || 0),
        label: btn.dataset.label,
      });
    });
  });
  document.querySelectorAll('.complete-task-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      openQtyModal({
        type: 'pack',
        spec: Number(btn.dataset.spec),
        needQty: Number(btn.dataset.qty),
        doneCutQty: Number(btn.dataset.done || 0),
        label: btn.dataset.label,
      });
    });
  });
  document.querySelectorAll('.undo-log-btn').forEach((btn) => {
    btn.addEventListener('click', () => undoLog(btn.dataset.id));
  });

  // Stock tab
  document.querySelectorAll('.stock-edit-input').forEach((inp) => {
    inp.addEventListener('change', () => {
      const spec = Number(inp.dataset.spec);
      const val = Math.max(0, Number(inp.value || 0));
      const item = state.items.find((i) => Number(i.spec) === spec);
      if (item) {
        item.currentStock = val;
        commit();
        showToast(`${spec}mm 현재고 ${val.toLocaleString()}개로 수정됨`);
      }
    });
  });

  const saveItemBtn = document.getElementById('saveItemBtn');
  if (saveItemBtn) {
    saveItemBtn.addEventListener('click', () => {
      const spec = Number(document.getElementById('itemSpec').value);
      const cur = Math.max(0, Number(document.getElementById('itemCur').value || 0));
      const target = Math.max(0, Number(document.getElementById('itemTarget').value || 0));
      const unit = Math.max(1, Number(document.getElementById('itemUnit').value || 1000));
      if (!spec) return showToast('규격(mm)을 입력해 주세요');

      const existing = state.items.find((i) => Number(i.spec) === spec);
      if (existing) {
        existing.currentStock = cur;
        existing.targetStock = target;
        existing.cycleUnit = unit;
      } else {
        state.items.push({ spec, currentStock: cur, targetStock: target, cycleUnit: unit });
      }
      commit();
      showToast(`${spec}mm 저장됨`);
    });
  }

  // Orders tab
  const orderImageInput = document.getElementById('orderImageInput');
  if (orderImageInput) {
    orderImageInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        scanLoading = true;
        scanError = '';
        scanResult = null;
        render();
        const { base64, mimeType, previewUrl } = await resizeImageToBase64(file);
        scanPreview = previewUrl;
        render();
        scanResult = await parseOrderImageWithGemini(secrets.geminiApiKey, base64, mimeType);
        showToast(`발주서 인식 완료 (${scanResult.lines.length}개 품목)`);
      } catch (err) {
        scanError = err.message || '알 수 없는 오류가 발생했습니다.';
        showToast(scanError);
      } finally {
        scanLoading = false;
        e.target.value = '';
        render();
      }
    });
  }

  const goSettingsForKeyBtn = document.getElementById('goSettingsForKeyBtn');
  if (goSettingsForKeyBtn) {
    goSettingsForKeyBtn.addEventListener('click', () => {
      currentTab = 'settings';
      render();
    });
  }

  document.querySelectorAll('.remove-scan-line').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.idx);
      scanResult.lines.splice(idx, 1);
      render();
    });
  });

  const cancelScanBtn = document.getElementById('cancelScanBtn');
  if (cancelScanBtn) {
    cancelScanBtn.addEventListener('click', () => {
      scanResult = null;
      scanPreview = '';
      scanError = '';
      render();
    });
  }

  const applyScanBtn = document.getElementById('applyScanBtn');
  if (applyScanBtn) {
    applyScanBtn.addEventListener('click', () => {
      const orderNo = document.getElementById('scanOrderNo').value.trim();
      const dueDate = document.getElementById('scanDueDate').value;
      const specInputs = [...document.querySelectorAll('.scan-spec')];
      const qtyInputs = [...document.querySelectorAll('.scan-qty')];
      const lines = [];
      for (let i = 0; i < specInputs.length; i++) {
        const spec = Number(specInputs[i].value);
        const qty = Number(qtyInputs[i].value);
        if (spec > 0 && qty > 0) {
          lines.push({ spec, qty });
          if (!state.items.some((it) => Number(it.spec) === spec)) {
            state.items.push({ spec, currentStock: 0, targetStock: 2000, cycleUnit: 1000 });
          }
        }
      }
      if (!lines.length) return showToast('반영할 수량이 없습니다');
      state.orders.unshift({
        id: `ord_${Date.now()}`,
        orderNo,
        dueDate,
        shipped: false,
        lines,
        createdAt: new Date().toISOString(),
      });
      scanResult = null;
      scanPreview = '';
      commit();
      showToast('발주 출하 목록에 반영되었어요!');
    });
  }

  document.querySelectorAll('.ship-order-btn').forEach((btn) => {
    btn.addEventListener('click', () => completeShipment(btn.dataset.id));
  });
  document.querySelectorAll('.delete-order-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!confirm('이 출하 예정을 삭제할까요?')) return;
      state.orders = state.orders.filter((o) => o.id !== btn.dataset.id);
      commit();
      showToast('삭제되었어요');
    });
  });

  // Settings tab
  const saveSettingsBtn = document.getElementById('saveSettingsBtn');
  if (saveSettingsBtn) {
    saveSettingsBtn.addEventListener('click', () => {
      secrets.geminiApiKey = document.getElementById('geminiKeyInput').value.trim();
      saveSecrets(secrets);
      state.settings.fabricMarginMm = Number(document.getElementById('marginInput').value || 10);
      state.settings.metersPerBox = Number(document.getElementById('boxMetersInput').value || 310);
      commit();
      showToast('설정이 저장되었어요');
    });
  }

  const gistPushBtn = document.getElementById('gistPushBtn');
  if (gistPushBtn) {
    gistPushBtn.addEventListener('click', async () => {
      try {
        secrets.githubToken = document.getElementById('ghTokenInput').value.trim();
        secrets.gistId = document.getElementById('gistIdInput').value.trim();
        saveSecrets(secrets);
        const id = await pushToGist(state, secrets);
        secrets.gistId = id;
        saveSecrets(secrets);
        render();
        showToast('비공개 Gist에 저장되었어요!');
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  const gistPullBtn = document.getElementById('gistPullBtn');
  if (gistPullBtn) {
    gistPullBtn.addEventListener('click', async () => {
      try {
        secrets.githubToken = document.getElementById('ghTokenInput').value.trim();
        secrets.gistId = document.getElementById('gistIdInput').value.trim();
        saveSecrets(secrets);
        const res = await pullFromGist(secrets);
        state = res.state;
        secrets.gistId = res.gistId;
        saveSecrets(secrets);
        commit();
        showToast('클라우드에서 불러왔어요!');
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  const copyJsonBtn = document.getElementById('copyJsonBtn');
  if (copyJsonBtn) {
    copyJsonBtn.addEventListener('click', async () => {
      await navigator.clipboard.writeText(JSON.stringify(state, null, 2));
      showToast('JSON이 클립보드에 복사되었어요');
    });
  }

  const importJsonBtn = document.getElementById('importJsonBtn');
  if (importJsonBtn) {
    importJsonBtn.addEventListener('click', () => {
      try {
        const parsed = JSON.parse(document.getElementById('importJsonArea').value);
        state = { ...getDefaultState(), ...parsed };
        commit();
        showToast('데이터를 불러왔어요!');
      } catch {
        showToast('올바른 JSON 형식이 아니에요');
      }
    });
  }

  const resetDataBtn = document.getElementById('resetDataBtn');
  if (resetDataBtn) {
    resetDataBtn.addEventListener('click', () => {
      if (!confirm('모든 재고와 발주 데이터를 초기화할까요?')) return;
      state = getDefaultState();
      commit();
      showToast('초기화되었어요');
    });
  }
}

function render() {
  const plan = computePlan(state);
  if (currentTab === 'work') mainEl.innerHTML = renderWorkTab(plan);
  else if (currentTab === 'stock') mainEl.innerHTML = renderStockTab(plan);
  else if (currentTab === 'orders') mainEl.innerHTML = renderOrdersTab();
  else if (currentTab === 'settings') mainEl.innerHTML = renderSettingsTab();
  bindEvents();
}

function switchTab(tab) {
  currentTab = tab;
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  render();
}

document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

document.getElementById('quickSyncBtn').addEventListener('click', async () => {
  if (!secrets.githubToken) {
    switchTab('settings');
    showToast('설정에서 GitHub 토큰을 입력하면 동기화돼요');
    return;
  }
  try {
    const id = await pushToGist(state, secrets);
    secrets.gistId = id;
    saveSecrets(secrets);
    showToast('클라우드 동기화 완료!');
  } catch (err) {
    showToast(err.message);
  }
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then((reg) => {
    reg.update().catch(() => {});
  }).catch(() => {});
}

updateBadge();
render();
