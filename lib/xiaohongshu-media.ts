// lib/xiaohongshu-media.ts
// 小红书头像与主页封面本地图片压缩 + IndexedDB 持久化资产辅助模块

import { saveChatImageToIndexedDB } from "./chat-asset-storage";

export type CompressedXhsMediaResult = {
  assetId: string;
  previewUrl: string;
  width: number;
  height: number;
};

/** 将本地上传的头像或封面图按比例压缩后存入 IndexedDB，返回 assetId 与即时预览 URL */
export function compressAndSaveXhsImage(
  file: File,
  options: { maxWidth?: number; maxHeight?: number; quality?: number } = {},
): Promise<CompressedXhsMediaResult> {
  const maxWidth = options.maxWidth ?? 400;
  const maxHeight = options.maxHeight ?? 400;
  const quality = options.quality ?? 0.84;

  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(maxWidth / img.width, maxHeight / img.height, 1);
        const width = Math.max(1, Math.round(img.width * scale));
        const height = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          URL.revokeObjectURL(objectUrl);
          reject(new Error("图片处理上下文创建失败"));
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        canvas.toBlob(
          (blob) => {
            URL.revokeObjectURL(objectUrl);
            if (!blob) {
              reject(new Error("图片压缩失败"));
              return;
            }
            saveChatImageToIndexedDB(blob)
              .then((assetId) => {
                const previewUrl = URL.createObjectURL(blob);
                resolve({ assetId, previewUrl, width, height });
              })
              .catch(() => reject(new Error("图片保存失败，请重试")));
          },
          "image/jpeg",
          quality,
        );
      } catch {
        URL.revokeObjectURL(objectUrl);
        reject(new Error("图片处理异常"));
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error("图片读取失败，请选择有效的照片文件"));
    };
    img.src = objectUrl;
  });
}
