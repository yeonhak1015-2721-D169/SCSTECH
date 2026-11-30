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
 * 필요 생산 수량 및 1~N차 사이클 작업 목록 계산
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

  // 사이클 버킷: cycleIndex -> array of tasks
  // 기존 재고를 1차 사이클부터 채운 것으로 인정하고, 미완료된 수량만 사이클에 배정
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
      needProd,
      fabricM,
      shipReady: cur >= ship,
    });

    if (needProd > 0) {
      // 기존 재고가 몇 번째 사이클까지 채웠는지 계산
      // 예: unit=1000, cur=1000 -> 1차 완료, 2차부터 시작
      // 예: unit=500, cur=500 -> 1차 완료, 2차부터 시작
      let remainingNeed = needProd;
      let virtualFilled = cur;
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
            isShipReplenish: cycleNo * unit > target,
          });
          remainingNeed -= qtyForThisCycle;
          virtualFilled += qtyForThisCycle;
        }
        cycleNo++;
        if (cycleNo > 50) break; // safety guard
      }
    }
  }

  const cycles = [...cycleBuckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([cycleNo, tasks]) => {
      const qtySum = tasks.reduce((s, t) => s + t.qty, 0);
      const mSum = Math.round(tasks.reduce((s, t) => s + t.fabricM, 0) * 100) / 100;
      const allShip = tasks.every((t) => t.isShipReplenish);
      const someShip = tasks.some((t) => t.isShipReplenish);
      let label = `${cycleNo}차 사이클`;
      if (allShip && cycleNo >= 3) {
        label = cycleNo === 3 ? '3차 사이클 · 출하 보충' : `${cycleNo}차 사이클 · 출하 잔량`;
      } else if (someShip) {
        label = `${cycleNo}차 사이클`;
      }
      return {
        cycleNo,
        label,
        tasks,
        totalQty: qtySum,
        totalFabricM: mSum,
      };
    });

  // 진행률 계산: (총 필요 수량 중 현재고 비율, 단 출하+목표 기준)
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
