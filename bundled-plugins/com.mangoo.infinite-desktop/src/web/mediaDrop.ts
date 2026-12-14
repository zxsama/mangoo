import type { InfiniteDesktopBridge } from "./bridge.ts";
import type { LocalMedia, MediaItem } from "./media.ts";

export const libraryTransfer = "application/x-mangoo-media";

function measure(file: File, media: LocalMedia): Promise<void> {
  const url = URL.createObjectURL(file);
  const element = media.kind === "video" ? document.createElement("video") : new Image();
  return new Promise<void>(resolve => {
    const finish = () => {
      const width = element instanceof HTMLVideoElement ? element.videoWidth : element.naturalWidth;
      const height = element instanceof HTMLVideoElement ? element.videoHeight : element.naturalHeight;
      if (width && height) Object.assign(media, { width, height });
      resolve();
    };
    const timer = setTimeout(finish, 4000);
    const done = () => { clearTimeout(timer); finish(); };
    element.onerror = done;
    if (element instanceof HTMLVideoElement) {
      element.preload = "metadata";
      element.onloadedmetadata = done;
    } else element.onload = done;
    element.src = url;
  }).finally(() => {
    element.onerror = element.onload = null;
    if (element instanceof HTMLVideoElement) element.onloadedmetadata = null;
    element.removeAttribute("src");
    URL.revokeObjectURL(url);
  });
}

export async function localItems(files: File[], bridge: InfiniteDesktopBridge): Promise<MediaItem[]> {
  if (!files.length || !bridge.admitMedia) return [];
  if (files.length > 256) throw Error("请分批拖入，每次最多 256 个文件");
  const refs = await bridge.admitMedia(files);
  const items: MediaItem[] = [];
  for (let i = 0; i < refs.length; i += 4) {
    const batch = refs.slice(i, i + 4).flatMap((ref, j) => ref ? [{ file: files[i + j], media: { ...ref } }] : []);
    await Promise.all(batch.map(({ file, media }) => measure(file, media)));
    items.push(...batch.map(({ file, media }) => ({ name: file.name, media })));
  }
  return items;
}
