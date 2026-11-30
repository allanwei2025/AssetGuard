// 条码解码：一维码（Code 128/39/93、EAN、UPC、ITF、Codabar）+ QR，开启 TRY_HARDER
import {
  BarcodeFormat,
  BinaryBitmap,
  ChecksumException,
  DecodeHintType,
  FormatException,
  GlobalHistogramBinarizer,
  HybridBinarizer,
  MultiFormatReader,
  NotFoundException,
  RGBLuminanceSource,
} from '@zxing/library';
import { BrowserMultiFormatReader, type IScannerControls } from '@zxing/browser';

export const SCAN_FORMATS = [
  BarcodeFormat.CODE_128,
  BarcodeFormat.CODE_39,
  BarcodeFormat.CODE_93,
  BarcodeFormat.EAN_13,
  BarcodeFormat.EAN_8,
  BarcodeFormat.UPC_A,
  BarcodeFormat.UPC_E,
  BarcodeFormat.ITF,
  BarcodeFormat.CODABAR,
  BarcodeFormat.QR_CODE,
];

export function makeHints(): Map<DecodeHintType, any> {
  const hints = new Map();
  hints.set(DecodeHintType.POSSIBLE_FORMATS, SCAN_FORMATS);
  hints.set(DecodeHintType.TRY_HARDER, true);
  return hints;
}

/* ---------------- 错误分类 ---------------- */

/**
 * 「当前帧没扫到条码」是扫码过程中的常态，不是错误。
 * 注意：不能只靠 err.name 判断 —— ZXing 的异常类经 ts-custom-error 转译后，
 * 在 iPhone Safari 上 name 并不可靠（实测会漏掉 NotFoundException，
 * 导致界面误报「相机打开失败：No MultiFormat Readers were able to detect the code.」）。
 * 因此用 instanceof + kind + 消息文本三重判断。
 */
export function isScanMissError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof NotFoundException || err instanceof ChecksumException || err instanceof FormatException) {
    return true;
  }
  const kind = (err as { kind?: string })?.kind || (err as { constructor?: { kind?: string } })?.constructor?.kind || '';
  if (kind === 'NotFoundException' || kind === 'ChecksumException' || kind === 'FormatException') return true;
  const msg = (err as Error)?.message || '';
  return /able to detect the code|No MultiFormat Readers|NotFoundException/i.test(msg);
}

/** 真正致命的相机错误（权限 / 无设备 / 被占用 / 约束无法满足） */
const FATAL_CAMERA_ERROR_NAMES = new Set([
  'NotAllowedError', 'PermissionDeniedError', 'SecurityError',
  'NotFoundError', 'NotReadableError', 'TrackStartError',
  'OverconstrainedError', 'AbortError',
]);

export function isFatalCameraError(err: unknown): boolean {
  const name = (err as Error)?.name || '';
  return FATAL_CAMERA_ERROR_NAMES.has(name);
}

/* ---------------- 实时相机扫码 ---------------- */

/**
 * 实时相机扫码：只申请一次 getUserMedia 流，交给 ZXing 连续解码。
 * 必须在用户点击事件中调用（iOS 只在用户手势时才弹相机授权框）。
 *
 * 关键约定：连续解码回调里收到的异常绝大多数是「这一帧没扫到」
 * （NotFoundException 等），一律忽略 —— 不上报、不停相机、不显示错误。
 * 真正致命的错误（权限被拒等）只会让 decodeFromConstraints 的 Promise 失败，
 * 由本函数抛出，调用方再用 cameraErrorMessage 给出分类提示。
 */
export async function startLiveScan(
  video: HTMLVideoElement,
  onResult: (text: string) => void,
  onError: (err: unknown) => void,
): Promise<IScannerControls> {
  const reader = new BrowserMultiFormatReader(makeHints(), {
    delayBetweenScanAttempts: 120,
    delayBetweenScanSuccess: 120,
  });
  video.setAttribute('playsinline', 'true'); // iOS 内嵌播放，避免全屏
  video.muted = true;
  const constraints: MediaStreamConstraints = {
    audio: false,
    video: {
      facingMode: 'environment',
      width: { ideal: 1920 },
      height: { ideal: 1080 },
    },
  };
  // decodeFromConstraints 内部只调用一次 getUserMedia 并对该流连续解码
  const controls = await reader.decodeFromConstraints(constraints, video, (result, err) => {
    if (result) {
      onResult(result.getText());
      return;
    }
    if (err) {
      // 每帧未命中（NotFound / Checksum / Format）是常态：彻底忽略，继续扫。
      // 其余回调异常也不是权限类致命错误（那些会让上面的 Promise 失败），同样不停相机。
      if (!isScanMissError(err)) {
        console.debug('扫码帧解码异常（已忽略，继续扫描）', err);
      }
    }
  });
  // 尝试开启连续对焦（部分 Android 支持，iPhone 不支持时静默忽略）
  try {
    await controls.streamVideoConstraintsApply({
      advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet],
    });
  } catch { /* 设备不支持连续对焦约束，忽略 */ }
  return controls;
}

/** 相机错误分类，给出中文可操作提示 */
export function cameraErrorMessage(err: unknown): string {
  if (isScanMissError(err)) {
    return '暂时没有识别到条码。请调整距离和角度、让条码占满取景框后再试，或改用「拍条码照片识别」。';
  }
  const name = (err as Error)?.name || '';
  const msg = (err as Error)?.message || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return '相机权限被拒绝。请在 iPhone 的「设置 → Safari → 相机」中设为允许，或点本页地址栏左侧图标 → 网站设置 → 相机 → 允许，然后刷新页面再试。也可以改用下方「拍条码照片识别」。';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return '相机被其他应用占用，无法打开。请关闭其他正在用相机的应用后重试，或改用「拍条码照片识别」。';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return '没有找到可用的摄像头。请改用「拍条码照片识别」或手动输入条码。';
  }
  if (typeof navigator === 'undefined' || !navigator.mediaDevices) {
    return '当前浏览器不支持直接调用相机（需要用 Safari 在 https 页面中打开）。请改用「拍条码照片识别」。';
  }
  return `相机打开失败${msg ? '：' + msg : ''}。请确认已允许相机权限，或改用「拍条码照片识别」。`;
}

/* ---------------- 灰度图处理（纯函数，可离线回归测试） ----------------
 * 重要：@zxing/library 的 RGBLuminanceSource 收到 Uint8ClampedArray 时，
 * 会把数组直接当作「每像素 1 字节」的亮度数据使用，并不会做 RGBA→灰度转换。
 * 因此必须先自己把照片转成灰度字节数组再喂给解码器 —— 旧版直接传
 * ImageData.data（RGBA，4 字节/像素），解码器看到的是被交错打乱的图像，
 * 这正是小条码照片识别屡屡失败的根本原因。
 */

export interface GrayImage {
  data: Uint8ClampedArray; // 每像素 1 字节亮度，长度 = width * height
  width: number;
  height: number;
}

/** RGBA → 灰度（与 ZXing 一致的 (r + 2g + b) / 4 近似） */
export function rgbaToGray(rgba: Uint8ClampedArray, width: number, height: number): GrayImage {
  const out = new Uint8ClampedArray(width * height);
  for (let i = 0, j = 0; i < out.length; i++, j += 4) {
    out[i] = (rgba[j] + (rgba[j + 1] << 1) + rgba[j + 2]) >> 2;
  }
  return { data: out, width, height };
}

export function cropGray(src: GrayImage, x: number, y: number, w: number, h: number): GrayImage {
  const x0 = Math.max(0, Math.floor(x)), y0 = Math.max(0, Math.floor(y));
  const cw = Math.max(1, Math.min(src.width - x0, Math.floor(w)));
  const ch = Math.max(1, Math.min(src.height - y0, Math.floor(h)));
  const out = new Uint8ClampedArray(cw * ch);
  for (let row = 0; row < ch; row++) {
    out.set(src.data.subarray((y0 + row) * src.width + x0, (y0 + row) * src.width + x0 + cw), row * cw);
  }
  return { data: out, width: cw, height: ch };
}

export function rotateGray(src: GrayImage, rotation: number): GrayImage {
  const rot = ((rotation % 360) + 360) % 360;
  if (rot === 0) return src;
  const { width: w, height: h, data } = src;
  if (rot === 180) {
    const out = new Uint8ClampedArray(data.length);
    for (let i = 0; i < data.length; i++) out[i] = data[data.length - 1 - i];
    return { data: out, width: w, height: h };
  }
  const out = new Uint8ClampedArray(data.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = data[y * w + x];
      if (rot === 90) out[x * h + (h - 1 - y)] = v;
      else out[(w - 1 - x) * h + y] = v; // 270
    }
  }
  return { data: out, width: h, height: w };
}

/** 双线性缩放 */
export function scaleGray(src: GrayImage, scale: number): GrayImage {
  if (Math.abs(scale - 1) < 0.01) return src;
  const w = Math.max(1, Math.round(src.width * scale));
  const h = Math.max(1, Math.round(src.height * scale));
  const out = new Uint8ClampedArray(w * h);
  const inv = 1 / scale;
  for (let y = 0; y < h; y++) {
    const sy = Math.min(src.height - 1, y * inv);
    const y0 = Math.floor(sy), y1 = Math.min(src.height - 1, y0 + 1), fy = sy - y0;
    for (let x = 0; x < w; x++) {
      const sx = Math.min(src.width - 1, x * inv);
      const x0 = Math.floor(sx), x1 = Math.min(src.width - 1, x0 + 1), fx = sx - x0;
      const top = src.data[y0 * src.width + x0] * (1 - fx) + src.data[y0 * src.width + x1] * fx;
      const bot = src.data[y1 * src.width + x0] * (1 - fx) + src.data[y1 * src.width + x1] * fx;
      out[y * w + x] = top * (1 - fy) + bot * fy;
    }
  }
  return { data: out, width: w, height: h };
}

/** 对比度拉伸：按 1% / 99% 百分位把灰度铺满 0–255（离线实测对真实标签最有效的一步） */
export function contrastStretchGray(src: GrayImage): GrayImage {
  const hist = new Uint32Array(256);
  for (let i = 0; i < src.data.length; i++) hist[src.data[i]]++;
  const total = src.data.length;
  const loCount = total * 0.01, hiCount = total * 0.99;
  let acc = 0, lo = 0, hi = 255;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= loCount) { lo = v; break; } }
  acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= hiCount) { hi = v; break; } }
  if (hi <= lo) return src;
  const out = new Uint8ClampedArray(src.data.length);
  const k = 255 / (hi - lo);
  for (let i = 0; i < src.data.length; i++) {
    const v = (src.data[i] - lo) * k;
    out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  return { data: out, width: src.width, height: src.height };
}

/** 3×3 锐化 */
export function sharpenGray(src: GrayImage): GrayImage {
  const { width: w, height: h, data } = src;
  const out = new Uint8ClampedArray(data);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const v = data[i] * 5 - data[i - 1] - data[i + 1] - data[i - w] - data[i + w];
      out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
  }
  return { data: out, width: w, height: h };
}

/** Otsu 全局二值化 */
export function otsuBinarizeGray(src: GrayImage): GrayImage {
  const hist = new Uint32Array(256);
  for (let i = 0; i < src.data.length; i++) hist[src.data[i]]++;
  const total = src.data.length;
  let sum = 0;
  for (let v = 0; v < 256; v++) sum += v * hist[v];
  let sumB = 0, wB = 0, best = -1, threshold = 127;
  for (let v = 0; v < 256; v++) {
    wB += hist[v];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += v * hist[v];
    const mF = (sum - sumB) / wF;
    const mB = sumB / wB;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; threshold = v; }
  }
  const out = new Uint8ClampedArray(src.data.length);
  for (let i = 0; i < src.data.length; i++) out[i] = src.data[i] > threshold ? 255 : 0;
  return { data: out, width: src.width, height: src.height };
}

export function invertGray(src: GrayImage): GrayImage {
  const out = new Uint8ClampedArray(src.data.length);
  for (let i = 0; i < src.data.length; i++) out[i] = 255 - src.data[i];
  return { data: out, width: src.width, height: src.height };
}

/** 对一张灰度图尝试解码：Hybrid 与 Global 两种二值化器各试一次 */
export function tryDecodeGray(gray: GrayImage, reader: MultiFormatReader): string | null {
  for (const Binarizer of [HybridBinarizer, GlobalHistogramBinarizer]) {
    try {
      const src = new RGBLuminanceSource(gray.data, gray.width, gray.height);
      const res = reader.decode(new BinaryBitmap(new Binarizer(src)), makeHints());
      return res.getText();
    } catch {
      try { reader.reset(); } catch { /* ignore */ }
    }
  }
  return null;
}

/* ---------------- 照片识别：多策略管线 ----------------
 * 尝试顺序来自真实资产标签（条码 11000004200700007）的离线回归：
 * 条码横带裁剪 + 对比度拉伸 + 放大 2–4 倍 是最先命中的组合；
 * 二值化与反色没有额外收益，放在后面兜底。
 */

interface CropFrac { x: number; y: number; w: number; h: number; label: string }

function buildPhotoCrops(): CropFrac[] {
  return [
    { x: 0, y: 0.5, w: 1, h: 0.38, label: '下方横带' },
    { x: 0, y: 0.32, w: 1, h: 0.38, label: '中央横带' },
    { x: 0, y: 0.12, w: 1, h: 0.38, label: '上方横带' },
    { x: 0.2, y: 0.2, w: 0.6, h: 0.6, label: '中央60%' },
    { x: 0.1, y: 0.1, w: 0.8, h: 0.8, label: '中央80%' },
    { x: 0, y: 0, w: 1, h: 1, label: '整图' },
    { x: 0, y: 0, w: 0.55, h: 0.55, label: '左上' },
    { x: 0.45, y: 0, w: 0.55, h: 0.55, label: '右上' },
    { x: 0, y: 0.45, w: 0.55, h: 0.55, label: '左下' },
    { x: 0.45, y: 0.45, w: 0.55, h: 0.55, label: '右下' },
    { x: 0.3, y: 0, w: 0.4, h: 1, label: '中央竖带' },
  ];
}

/** 把裁剪图放大到目标宽度（小图放大 2–4 倍，大图不缩得太狠） */
function scaleToWidth(gray: GrayImage, targetWidth: number): GrayImage {
  const scale = targetWidth / gray.width;
  const clamped = Math.max(0.5, Math.min(4, scale));
  return scaleGray(gray, clamped);
}

/**
 * 在整张照片的灰度图上执行全部解码策略。
 * 与浏览器无关的纯逻辑：decodeBarcodeFromPhoto 和离线回归测试共用这一份实现。
 */
export function decodeGrayImage(full: GrayImage): string | null {
  const reader = new MultiFormatReader();
  reader.setHints(makeHints());
  const crops = buildPhotoCrops().map(c => ({
    label: c.label,
    img: cropGray(full, c.x * full.width, c.y * full.height, c.w * full.width, c.h * full.height),
  }));
  const byLabel = (label: string) => crops.find(c => c.label === label)!;

  // 阶段 1（离线实测最先命中）：中央/横带/竖带裁剪 × 对比度拉伸 × 放大到 ~1400px 宽
  const phase1 = ['中央80%', '中央60%', '下方横带', '中央横带', '上方横带', '中央竖带'].map(byLabel);
  for (const crop of phase1) {
    const text = tryDecodeGray(scaleToWidth(contrastStretchGray(crop.img), 1400), reader);
    if (text) return text;
  }
  // 阶段 1b：同样的裁剪，不做对比度拉伸直接放大
  for (const crop of phase1.slice(0, 3)) {
    const text = tryDecodeGray(scaleToWidth(crop.img, 1400), reader);
    if (text) return text;
  }
  // 阶段 2：对比度+锐化（对模糊的小条码最有效）→ 更大放大 → 二值化，覆盖全部裁剪区域
  const phase2Order = ['中央竖带', '中央80%', '中央60%', '下方横带', '中央横带', '上方横带', '整图', '左上', '右上', '左下', '右下'].map(byLabel);
  for (const crop of phase2Order) {
    const preps: Array<(g: GrayImage) => GrayImage> = [
      g => scaleToWidth(sharpenGray(contrastStretchGray(g)), 1800),
      g => scaleToWidth(contrastStretchGray(g), 2200),
      g => scaleToWidth(otsuBinarizeGray(g), 1400),
    ];
    for (const prep of preps) {
      const text = tryDecodeGray(prep(crop.img), reader);
      if (text) return text;
    }
  }
  // 阶段 3：旋转 90/180/270（横竖拍反、倒置标签）
  for (const rot of [90, 180, 270]) {
    for (const crop of [byLabel('中央横带'), byLabel('中央60%'), byLabel('整图')]) {
      const text = tryDecodeGray(scaleToWidth(contrastStretchGray(rotateGray(crop.img, rot)), 1400), reader);
      if (text) return text;
    }
  }
  // 阶段 4：反色兜底（浅色条码印在深色底上等情况）
  for (const crop of [byLabel('整图'), byLabel('中央60%')]) {
    const text = tryDecodeGray(scaleToWidth(invertGray(contrastStretchGray(crop.img)), 1400), reader);
    if (text) return text;
  }
  return null;
}

/** 从照片文件中识别条码：先转灰度，再跑多策略管线 */
export async function decodeBarcodeFromPhoto(file: Blob): Promise<string | null> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    // 控制处理尺寸：最长边 2400，兼顾小条码细节与手机性能
    const maxSide = 2400;
    const downscale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.round(img.naturalWidth * downscale);
    const h = Math.round(img.naturalHeight * downscale);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    const imageData = ctx.getImageData(0, 0, w, h);
    const gray = rgbaToGray(new Uint8ClampedArray(imageData.data), w, h);
    return decodeGrayImage(gray);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 压缩照片：最长边 1600px，输出 JPEG 0.8 */
export async function compressPhoto(file: Blob): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    const max = 1600;
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve) => {
      canvas.toBlob(b => resolve(b || file), 'image/jpeg', 0.8);
    });
  } catch {
    return file;
  } finally {
    URL.revokeObjectURL(url);
  }
}
