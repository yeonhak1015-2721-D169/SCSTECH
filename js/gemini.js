/**
 * 발주서 이미지 -> Gemini Vision API 연동
 */

const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-2.5-flash'];

export function resizeImageToBase64(file, maxDim = 1600, quality = 0.88) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('이미지 파일을 읽지 못했습니다.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('이미지를 불러오지 못했습니다.'));
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          if (width >= height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        const base64 = dataUrl.split(',')[1];
        resolve({ base64, mimeType: 'image/jpeg', previewUrl: dataUrl });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

export async function parseOrderImageWithGemini(apiKey, base64, mimeType) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('설정 탭에서 Gemini API 키를 먼저 입력해 주세요.');
  }

  const prompt = `당신은 제조업 발주서 OCR 파서입니다.
첨부된 발주서 이미지에서 아래 정보만 정확히 추출해 순수 JSON만 반환하세요. 마크다운 코드블록(\`\`\`) 없이 JSON 객체만 출력하세요.

규칙:
1. 수량(qty)이 비어 있거나 0인 행은 lines에 포함하지 마세요.
2. 규격(spec)은 mm 단위 숫자(정수, 쉼표 제거)로 추출하세요. 예: "1,128" -> 1128
3. 수량(qty)은 개수 숫자(정수, 쉼표 제거)로 추출하세요. 예: "1,500" -> 1500
4. 같은 규격이 여러 줄에 있으면 각각 넣거나 합산해도 됩니다.
5. 납기일/입고일(dueDate)은 비고란이나 납기일란을 참고해 "YYYY-MM-DD" 형식으로 적고, 연도가 생략된 "12월 7일" 등은 현재 기준 가장 가까운 미래 날짜(예: "2026-12-07")로 적으세요. 확인이 안 되면 빈 문자열 ""로 두세요.
6. 발주번호(orderNo)가 보이면 문자열로 적고, 없으면 ""로 두세요.

출력 JSON 형식:
{
  "orderNo": "",
  "dueDate": "2026-12-07",
  "lines": [
    { "spec": 1128, "qty": 1000 }
  ]
}`;

  let lastErr = null;

  for (const model of GEMINI_MODELS) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey.trim())}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mimeType, data: base64 } },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: 'application/json',
          },
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error?.message || `HTTP ${res.status}`);
      }

      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const cleaned = rawText.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
      const parsed = JSON.parse(cleaned);

      // 동일 규격 합산 정규화
      const merged = new Map();
      for (const line of parsed.lines || []) {
        const spec = parseInt(String(line.spec).replace(/[^0-9]/g, ''), 10);
        const qty = parseInt(String(line.qty).replace(/[^0-9]/g, ''), 10);
        if (spec > 0 && qty > 0) {
          merged.set(spec, (merged.get(spec) || 0) + qty);
        }
      }

      const lines = [...merged.entries()]
        .map(([spec, qty]) => ({ spec, qty }))
        .sort((a, b) => b.spec - a.spec);

      if (!lines.length) {
        throw new Error('발주서에서 수량이 있는 품목(규격·수량)을 찾지 못했어요. 글자가 더 선명하게 보이도록 가까이 찍어 올려 주세요.');
      }

      return {
        orderNo: parsed.orderNo || '',
        dueDate: parsed.dueDate || '',
        lines,
        modelUsed: model,
      };
    } catch (err) {
      lastErr = err;
    }
  }

  throw new Error(`발주서 인식 실패: ${lastErr?.message || '알 수 없는 오류'}`);
}
