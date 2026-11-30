# 回归测试素材（不打包进 dist）

来自用户 2026-11-30 在 iPhone 上拍摄的真实资产标签截图
（原图：workspace/user/media_library/image/20261130132502_1_15.jpg）。

- `label-preview-region.png`：截图中的相机预览区域
- `label.png`：标签本体裁剪（资产条码 11000004200700007 / 台式电脑 / 序列号 4CV0180XDT）
- `barcode-strip.png`：标签下半部的条码带裁剪

期望解码结果：三张图经客户端照片管线（src/barcode.ts 的
rgbaToGray + decodeGrayImage）都应解出 `11000004200700007`（Code 128）。

2026-11-30 离线验证结果（Node + esbuild 编译客户端源码后直接调用）：
- barcode-strip.png → 11000004200700007（约 1.0s）
- label.png → 11000004200700007（约 0.06s，阶段 1「中央80% + 对比度拉伸 + 放大」命中）
- label-preview-region.png → 11000004200700007（约 2.7s，阶段 2「中央竖带 + 对比度拉伸 + 锐化 + 放大」命中）

关键背景：旧版把 ImageData 的 RGBA 数据直接传给 RGBLuminanceSource，
而该类把 Uint8ClampedArray 当作每像素 1 字节的亮度数据，图像被交错打乱，
小条码几乎无法解码。修正亮度转换后，同一批离线变体共 42 次解码全部精确命中，
制胜组合为：条码带/中央裁剪 + 对比度拉伸 + 放大 2–4 倍（+ 锐化）。
