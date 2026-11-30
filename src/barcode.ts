// 条码解码：一维码（Code 128/39/93、EAN、UPC、ITF、Codabar）+ QR，开启 TRY_HARDER
import {
  BarcodeFormat,
  BinaryBitmap,
  DecodeHintType,
  HybridBinarizer,
  MultiFormatReader,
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

/**
 * 实时相机扫码：只申请一次 getUserMedia 流，直接交给 ZXing 解码器。
 * 必须在用户点击事件中调用（iOS 只在用户手势时才弹相机授权框）。
 */
export async function startLiveScan(
  video: HTMLVideoElement,
  onResult: (text: string) => void,
  onError: (err: unknown) => void,
): Promise<IScannerControls> {
  const reader = new BrowserMultiFormatReader(makeHints());
  video.setAttribute('playsinline', 'true'); // iOS 内嵌播放，避免全屏
  video.muted = true;
  const constraints: MediaStreamConstraints = {
    audio: false,
    video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } },
  };
  // decodeFromConstraints 内部只调用一次 getUserMedia 并直接解码该流
  return reader.decodeFromConstraints(constraints, video, (result, err) => {
    if (result) onResult(result.getText());
    else if (err && !(err instanceof Error && err.name === 'NotFoundException')) {
      // NotFoundException 是“当前帧没扫到”的常态，不上报
      const name = (err as Error)?.name || '';
      if (name !== 'NotFoundException' && name !== 'ChecksumException' && name !== 'FormatException') {
        onError(err);
      }
    }
  });
}

/** 相机错误分类，给出中文可操作提示 */
export function cameraErrorMessage(err: unknown): string {
  const name = (err as Error)?.name || '';
  const msg = (err as Error)?.message || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return '相机权限被拒绝。请在 iPhone 的「设置 → Safari → 相机」中设为允许，或点本页地址栏左侧图标 → 网站设置 → 相机 → 允许，然后刷新页面再试。也可以改用下方「拍条码照片识别」。';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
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

/* ---------------- 照片识别：多策略尝试 ---------------- */

function tryDecode(imageData: ImageData, reader: MultiFormatReader): string | null {
  try {
    const src = new RGBLuminanceSource(
      new Uint8ClampedArray(imageData.data),
      imageData.width,
      imageData.height,
    );
    const bitmap = new BinaryBitmap(new HybridBinarizer(src));
    const res = reader.decode(bitmap, makeHints());
    return res.getText();
  } catch {
    return null;
  }
}

interface Crop { x: number; y: number; w: number; h: number; label: string }

/** 生成裁剪区域：整图、中央、中央横带、四角、上下横带 */
function buildCrops(w: number, h: number): Crop[] {
  const crops: Crop[] = [{ x: 0, y: 0, w, h, label: '整图' }];
  const cx = (ww: number, hh: number) => ({ x: (w - ww) / 2, y: (h - hh) / 2, w: ww, h: hh });
  crops.push({ ...cx(w * 0.8, h * 0.8), label: '中央80%' });
  crops.push({ ...cx(w * 0.6, h * 0.6), label: '中央60%' });
  // 一维码通常呈横条：中央横带
  crops.push({ x: 0, y: h * 0.3, w, h: h * 0.4, label: '中央横带' });
  crops.push({ x: 0, y: h * 0.15, w, h: h * 0.35, label: '上方横带' });
  crops.push({ x: 0, y: h * 0.5, w, h: h * 0.35, label: '下方横带' });
  // 四角（条码偏在角落时）
  const qw = w * 0.55, qh = h * 0.55;
  crops.push({ x: 0, y: 0, w: qw, h: qh, label: '左上' });
  crops.push({ x: w - qw, y: 0, w: qw, h: qh, label: '右上' });
  crops.push({ x: 0, y: h - qh, w: qw, h: qh, label: '左下' });
  crops.push({ x: w - qw, y: h - qh, w: qw, h: qh, label: '右下' });
  // 中央竖带（竖着拍时旋转后命中）
  crops.push({ x: w * 0.3, y: 0, w: w * 0.4, h, label: '中央竖带' });
  return crops;
}

/**
 * 从照片中识别条码：轮试多个裁剪区域 × 4 个旋转方向，
 * 裁剪图放大到至少 1000px 宽，并额外尝试反色。
 */
export async function decodeBarcodeFromPhoto(file: Blob): Promise<string | null> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    const reader = new MultiFormatReader();
    reader.setHints(makeHints());
    const crops = buildCrops(img.naturalWidth, img.naturalHeight);
    const rotations = [0, 90, 180, 270];

    for (const crop of crops) {
      for (const rot of rotations) {
        const text = attempt(img, crop, rot, reader, false);
        if (text) return text;
      }
    }
    // 最后一轮：整图 + 中央区域反色尝试（白条黑底等反相条码）
    for (const crop of [crops[0], crops[1], crops[3]]) {
      for (const rot of rotations) {
        const text = attempt(img, crop, rot, reader, true);
        if (text) return text;
      }
    }
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function attempt(
  img: HTMLImageElement,
  crop: Crop,
  rotation: number,
  reader: MultiFormatReader,
  invert: boolean,
): string | null {
  const swap = rotation === 90 || rotation === 270;
  // 放大：裁剪宽度不足 1000 时等比放大
  const scale = Math.max(1, Math.min(3, 1000 / Math.max(1, crop.w)));
  const cw = Math.round((swap ? crop.h : crop.w) * scale);
  const ch = Math.round((swap ? crop.w : crop.h) * scale);
  if (cw < 40 || ch < 20 || cw > 4000 || ch > 4000) return null;
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.save();
  ctx.translate(cw / 2, ch / 2);
  ctx.rotate((rotation * Math.PI) / 180);
  ctx.scale(scale, scale);
  ctx.drawImage(img, crop.x, crop.y, crop.w, crop.h, -crop.w / 2, -crop.h / 2, crop.w, crop.h);
  ctx.restore();
  const data = ctx.getImageData(0, 0, cw, ch);
  if (invert) {
    const d = data.data;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = 255 - d[i]; d[i + 1] = 255 - d[i + 1]; d[i + 2] = 255 - d[i + 2];
    }
  }
  return tryDecode(data, reader);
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
