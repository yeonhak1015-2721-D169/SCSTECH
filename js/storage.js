/**
 * 로컬 저장소 및 선택적 비공개 GitHub Gist 동기화
 */

const STORAGE_KEY = 'bandal_inventory_state_v1';
const SECRETS_KEY = 'bandal_inventory_secrets_v1';
const GIST_FILENAME = 'bandal-inventory-data.json';

export function getDefaultState() {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    settings: {
      fabricMarginMm: 10,
      defaultCycleUnit: 1000,
      metersPerBox: 310,
    },
    items: [],
    orders: [],
    logs: [],
    cuttingPending: {},
  };
}

export function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return getDefaultState();
    const parsed = JSON.parse(raw);
    return {
      ...getDefaultState(),
      ...parsed,
      settings: {
        ...getDefaultState().settings,
        ...(parsed.settings || {}),
      },
      items: Array.isArray(parsed.items) ? parsed.items : [],
      orders: Array.isArray(parsed.orders) ? parsed.orders : [],
      logs: Array.isArray(parsed.logs) ? parsed.logs : [],
      cuttingPending: parsed.cuttingPending && typeof parsed.cuttingPending === 'object' ? parsed.cuttingPending : {},
    };
  } catch {
    return getDefaultState();
  }
}

export function saveState(state) {
  state.updatedAt = new Date().toISOString();
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

export function loadSecrets() {
  try {
    const raw = localStorage.getItem(SECRETS_KEY);
    return raw ? JSON.parse(raw) : { geminiApiKey: '', githubToken: '', gistId: '' };
  } catch {
    return { geminiApiKey: '', githubToken: '', gistId: '' };
  }
}

export function saveSecrets(secrets) {
  localStorage.setItem(SECRETS_KEY, JSON.stringify(secrets));
}

export async function pushToGist(state, secrets) {
  const token = secrets.githubToken?.trim();
  if (!token) throw new Error('GitHub 토큰이 입력되지 않았습니다.');

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
  };

  let gistId = secrets.gistId?.trim();
  if (!gistId) {
    // 기존 Gist 검색
    const listRes = await fetch('https://api.github.com/gists?per_page=30', { headers });
    if (listRes.ok) {
      const gists = await listRes.json();
      const found = gists.find((g) => g.files && g.files[GIST_FILENAME]);
      if (found) gistId = found.id;
    }
  }

  const body = JSON.stringify({
    description: 'Bandal Inventory Data (Private Sync)',
    public: false,
    files: {
      [GIST_FILENAME]: {
        content: JSON.stringify(state, null, 2),
      },
    },
  });

  const url = gistId ? `https://api.github.com/gists/${gistId}` : 'https://api.github.com/gists';
  const method = gistId ? 'PATCH' : 'POST';
  const res = await fetch(url, { method, headers, body });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || `Gist 저장 실패 (${res.status})`);

  return data.id;
}

export async function pullFromGist(secrets) {
  const token = secrets.githubToken?.trim();
  if (!token) throw new Error('GitHub 토큰이 입력되지 않았습니다.');

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
  };

  let gistId = secrets.gistId?.trim();
  if (!gistId) {
    const listRes = await fetch('https://api.github.com/gists?per_page=30', { headers });
    if (!listRes.ok) throw new Error(`Gist 목록 조회 실패 (${listRes.status})`);
    const gists = await listRes.json();
    const found = gists.find((g) => g.files && g.files[GIST_FILENAME]);
    if (!found) throw new Error('저장된 비공개 Gist를 찾지 못했습니다.');
    gistId = found.id;
  }

  const res = await fetch(`https://api.github.com/gists/${gistId}`, { headers });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || `Gist 불러오기 실패 (${res.status})`);

  const file = data.files?.[GIST_FILENAME];
  if (!file || !file.content) throw new Error('Gist 안에 데이터 파일이 없습니다.');

  return { state: JSON.parse(file.content), gistId };
}
