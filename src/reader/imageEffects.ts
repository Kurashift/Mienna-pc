export interface CropMargins {
  topPct: number;
  rightPct: number;
  bottomPct: number;
  leftPct: number;
}

export interface PageVisualAnalysis {
  edgeColorCss: string;
  crop: CropMargins;
}

const analysisCache = new Map<string, PageVisualAnalysis>();

function isUniformBorderPixel(
  r: number,
  g: number,
  b: number,
  refR: number,
  refG: number,
  refB: number,
): boolean {
  const isNearWhite = refR > 235 && refG > 235 && refB > 235;
  const isNearBlack = refR < 22 && refG < 22 && refB < 22;
  if (!isNearWhite && !isNearBlack) return false;
  return (
    Math.abs(r - refR) <= 18 &&
    Math.abs(g - refG) <= 18 &&
    Math.abs(b - refB) <= 18
  );
}

/**
 * 轻量 Canvas 采样（缩到 160px 以内毫秒级完成）：
 * 1. 计算图像边缘平均色，用于阅读器「边缘自适应背景」；
 * 2. 探测四周纯白/纯黑扫描留白比例（单侧最多裁 18% 防误裁正文）。
 */
export function analyzeImageElement(
  url: string,
  img: HTMLImageElement,
): PageVisualAnalysis | null {
  const cached = analysisCache.get(url);
  if (cached) return cached;

  if (!img.naturalWidth || !img.naturalHeight) return null;

  const sampleMax = 160;
  const scale = Math.min(1, sampleMax / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(8, Math.round(img.naturalWidth * scale));
  const h = Math.max(8, Math.round(img.naturalHeight * scale));

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  try {
    ctx.drawImage(img, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);

    // 1. 边缘采样取主色
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let count = 0;

    const addPixel = (x: number, y: number) => {
      const idx = (y * w + x) * 4;
      sumR += data[idx];
      sumG += data[idx + 1];
      sumB += data[idx + 2];
      count += 1;
    };

    for (let x = 0; x < w; x++) {
      addPixel(x, 0);
      addPixel(x, h - 1);
    }
    for (let y = 1; y < h - 1; y++) {
      addPixel(0, y);
      addPixel(w - 1, y);
    }

    const avgR = Math.round(sumR / Math.max(1, count));
    const avgG = Math.round(sumG / Math.max(1, count));
    const avgB = Math.round(sumB / Math.max(1, count));
    // 稍微压暗高亮度白边避免在暗室看漫画刺眼
    const dimmedR = Math.round(avgR * 0.45);
    const dimmedG = Math.round(avgG * 0.45);
    const dimmedB = Math.round(avgB * 0.45);
    const edgeColorCss = `rgb(${dimmedR}, ${dimmedG}, ${dimmedB})`;

    // 2. 自动白边/黑边探测
    const refR = data[0];
    const refG = data[1];
    const refB = data[2];

    const maxCropX = Math.floor(w * 0.18);
    const maxCropY = Math.floor(h * 0.18);

    const rowIsBorder = (y: number) => {
      let matched = 0;
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (isUniformBorderPixel(data[i], data[i + 1], data[i + 2], refR, refG, refB)) {
          matched += 1;
        }
      }
      return matched / w >= 0.96;
    };

    const colIsBorder = (x: number) => {
      let matched = 0;
      for (let y = 0; y < h; y++) {
        const i = (y * w + x) * 4;
        if (isUniformBorderPixel(data[i], data[i + 1], data[i + 2], refR, refG, refB)) {
          matched += 1;
        }
      }
      return matched / h >= 0.96;
    };

    let top = 0;
    while (top < maxCropY && rowIsBorder(top)) top += 1;
    let bottom = 0;
    while (bottom < maxCropY && rowIsBorder(h - 1 - bottom)) bottom += 1;
    let left = 0;
    while (left < maxCropX && colIsBorder(left)) left += 1;
    let right = 0;
    while (right < maxCropX && colIsBorder(w - 1 - right)) right += 1;

    const result: PageVisualAnalysis = {
      edgeColorCss,
      crop: {
        topPct: Number(((top / h) * 100).toFixed(2)),
        rightPct: Number(((right / w) * 100).toFixed(2)),
        bottomPct: Number(((bottom / h) * 100).toFixed(2)),
        leftPct: Number(((left / w) * 100).toFixed(2)),
      },
    };

    if (analysisCache.size > 300) {
      const firstKey = analysisCache.keys().next().value;
      if (firstKey) analysisCache.delete(firstKey);
    }
    analysisCache.set(url, result);
    return result;
  } catch {
    return null;
  }
}

/** 将指定 URL 图片以无损 PNG 格式复制到系统剪贴板。 */
export async function copyImageUrlToClipboard(url: string): Promise<void> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`加载图片失败 (HTTP ${response.status})`);
  }
  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    bitmap.close();
    throw new Error("无法创建画布上下文");
  }
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();

  const pngBlob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => {
      if (b) resolve(b);
      else reject(new Error("编码剪贴板图片失败"));
    }, "image/png");
  });

  await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
}
