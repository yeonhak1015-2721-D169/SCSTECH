/**
 * 반달박킹 재고·생산·원단 계산 엔진 (순수 함수)
 */

export function calcFabricMeters(specMm, qty, marginMm = 10) {
  if (!qty || qty <= 0) return 0;
  return Math.round(((specMm + marginMm) * qty / 1000) * 100) / 100;
}

export function formatM(val) {
  const rounded = Math.round(val * 10) / 10;
  return Number.isInteger(rounded) ? rounded.toLocaleString('ko-KR') : rounded.toLocaleString('ko-KR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

export function calcBoxes(meters, metersPerBox = 310) {
  if (!meters || meters <= 0) return 0;
  const perBox = Math.max(1, Number(metersPerBox || 310));
  return Math.ceil(meters / perBox);
}

/**
 * 전체 품목에 대해 현재고, 출하예정, 목표재고를 바탕으로
 * 1순위: 발주서 출하 부족분 (재고 < 출하예정) -> 최우선 출하 사이클
 * 2순위: 출하 후 남는 재고 기준 목표재고 보충 -> 1차, 2차... 사이클 (긴 규격 우선)
 */
export function computePlan(state) {
  const margin = Number(state.settings?.fabricMarginMm ?? 10);
  // 규격 내림차순 정렬 (긴 규격부터 작업)
  const items = [...(state.items || [])].sort((a, b) => b.spec - a.spec);

  // 출하 예정 합산 (규격별)
  const shipMap = new Map();
  for (const order of state.orders || []) {
    if (order.shipped) continue;
    for (const line of order.lines || []) {
      const prev = shipMap.get(line.spec) || 0;
      shipMap.set(line.spec, prev + Number(line.qty || 0));
    }
  }

  const rows = [];
  let totalCurrent = 0;
  let totalTarget = 0;
  let totalShip = 0;
  let totalNeedProd = 0;
  let totalFabricM = 0;

  // 최우선 출하 부족분 버킷 (단위별 분할)
  const urgentMainTasks = [];
  const urgentRemTasks = [];

  // 재고 보충 사이클 버킷
  const cycleBuckets = new Map();

  for (const item of items) {
    const spec = Number(item.spec);
    const cur = Math.max(0, Number(item.currentStock || 0));
    const target = Math.max(0, Number(item.targetStock || 0));
    const unit = Math.max(1, Number(item.cycleUnit || 1000));
    const ship = shipMap.get(spec) || 0;

    // 총 필요 수량 = 목표재고 + 출하예정
    const totalRequired = target + ship;
    const needProd = Math.max(0, totalRequired - cur);
    const fabricM = calcFabricMeters(spec, needProd, margin);

    // 출하 부족분 = max(0, 출하예정 - 현재고)
    const urgentNeed = Math.max(0, ship - cur);

    totalCurrent += cur;
    totalTarget += target;
    totalShip += ship;
    totalNeedProd += needProd;
    totalFabricM += fabricM;

    rows.push({
      spec,
      currentStock: cur,
      targetStock: target,
      cycleUnit: unit,
      shipQty: ship,
      urgentNeed,
      needProd,
      fabricM,
      shipReady: cur >= ship,
    });

    // 1순위: 최우선 출하 부족분 배정 (사이클 단위로 1차/잔량 분리)
    if (urgentNeed > 0) {
      let remUrgent = urgentNeed;
      let chunkIdx = 0;
      while (remUrgent > 0) {
        const chunk = Math.min(remUrgent, unit);
        const task = {
          spec,
          qty: chunk,
          fabricM: calcFabricMeters(spec, chunk, margin),
          isUrgent: true,
        };
        if (chunkIdx === 0) urgentMainTasks.push(task);
        else urgentRemTasks.push(task);
        remUrgent -= chunk;
        chunkIdx++;
      }
    }

    // 2순위: 출하 물량 확보(출하 차감) 후 남은 재고를 기준으로 목표재고까지 사이클 배정
    const stockAfterShip = Math.max(0, cur - ship);
    const stockNeed = Math.max(0, target - stockAfterShip);

    if (stockNeed > 0) {
      let remainingNeed = stockNeed;
      let virtualFilled = stockAfterShip;
      let cycleNo = 1;

      while (remainingNeed > 0) {
        const cycleCapEnd = cycleNo * unit;
        if (virtualFilled >= cycleCapEnd) {
          cycleNo++;
          continue;
        }
        const alreadyInThisCycle = Math.max(0, virtualFilled - (cycleNo - 1) * unit);
        const spaceInThisCycle = unit - alreadyInThisCycle;
        const qtyForThisCycle = Math.min(remainingNeed, spaceInThisCycle);

        if (qtyForThisCycle > 0) {
          if (!cycleBuckets.has(cycleNo)) cycleBuckets.set(cycleNo, []);
          cycleBuckets.get(cycleNo).push({
            spec,
            qty: qtyForThisCycle,
            fabricM: calcFabricMeters(spec, qtyForThisCycle, margin),
            isUrgent: false,
          });
          remainingNeed -= qtyForThisCycle;
          virtualFilled += qtyForThisCycle;
        }
        cycleNo++;
        if (cycleNo > 50) break;
      }
    }
  }

  const cycles = [];

  if (urgentMainTasks.length) {
    const qtySum = urgentMainTasks.reduce((s, t) => s + t.qty, 0);
    const mSum = Math.round(urgentMainTasks.reduce((s, t) => s + t.fabricM, 0) * 100) / 100;
    cycles.push({
      cycleNo: 0,
      isUrgent: true,
      label: '🔥 최우선 · 출하 부족분 (1차)',
      tasks: urgentMainTasks,
      totalQty: qtySum,
      totalFabricM: mSum,
    });
  }

  if (urgentRemTasks.length) {
    const qtySum = urgentRemTasks.reduce((s, t) => s + t.qty, 0);
    const mSum = Math.round(urgentRemTasks.reduce((s, t) => s + t.fabricM, 0) * 100) / 100;
    cycles.push({
      cycleNo: 0.5,
      isUrgent: true,
      label: '🔥 최우선 · 출하 부족분 (잔량)',
      tasks: urgentRemTasks,
      totalQty: qtySum,
      totalFabricM: mSum,
    });
  }

  for (const [cycleNo, tasks] of [...cycleBuckets.entries()].sort((a, b) => a[0] - b[0])) {
    const qtySum = tasks.reduce((s, t) => s + t.qty, 0);
    const mSum = Math.round(tasks.reduce((s, t) => s + t.fabricM, 0) * 100) / 100;
    cycles.push({
      cycleNo,
      isUrgent: false,
      label: `${cycleNo}차 재고 보충`,
      tasks,
      totalQty: qtySum,
      totalFabricM: mSum,
    });
  }

  // 진행률 계산: (총 필요 수량 중 현재고 비율)
  const grandTotalGoal = rows.reduce((s, r) => s + r.targetStock + r.shipQty, 0);
  const overallProgress = grandTotalGoal > 0
    ? Math.min(100, Math.round((totalCurrent / grandTotalGoal) * 1000) / 10)
    : 100;

  return {
    rows,
    cycles,
    summary: {
      totalCurrent,
      totalTarget,
      totalShip,
      totalNeedProd,
      totalFabricM: Math.round(totalFabricM * 100) / 100,
      overallProgress,
      allShipReady: rows.every((r) => r.shipReady),
    },
  };
}
