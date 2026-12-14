// Local test patterns. No user library, filesystem, network or camera access.
function landscape(index, width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  const hue = [207, 145, 12, 179, 241, 25, 199][index];
  const sky = ctx.createLinearGradient(0, 0, 0, height);
  sky.addColorStop(0, `hsl(${hue} 38% 48%)`);
  sky.addColorStop(0.62, "bisque");
  sky.addColorStop(1, `hsl(${hue} 42% 32%)`);
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "lemonchiffon";
  ctx.beginPath();
  ctx.arc(width * (0.5 + 0.27 * Math.cos(index)), height * 0.31, height * 0.105, 0, Math.PI * 2);
  ctx.fill();
  for (let layer = 0; layer < 4; layer++) {
    ctx.fillStyle = `hsl(${hue} 35% ${58 - 12 * layer}%)`;
    ctx.beginPath();
    ctx.moveTo(0, height);
    for (let x = 0; x <= width; x += 2) {
      const t = 9 * x / width + layer * 2 + index * 4;
      ctx.lineTo(x, height * (0.52 + layer * 0.11 + 0.105 * Math.sin(t) + 0.025 * Math.sin(t * 5.2)));
    }
    ctx.lineTo(width, height);
    ctx.fill();
  }
  return canvas;
}

async function playback(id, signal) {
  const canvas = landscape(6, 720, 405);
  const ctx = canvas.getContext("2d");
  const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const stream = canvas.captureStream(24);
  const recorder = new MediaRecorder(stream, { mimeType: "video/webm" });
  const chunks = [];
  recorder.ondataavailable = e => chunks.push(e.data);
  const done = new Promise(resolve => { recorder.onstop = resolve; });
  recorder.start();
  for (let i = 0; i <= 40 && !signal.aborted; i++) {
    ctx.putImageData(frame, 0, 0);
    ctx.fillStyle = "white";
    ctx.fillRect(i * 18, 100, 12, 4);
    await new Promise(resolve => setTimeout(resolve, 42));
  }
  recorder.stop();
  await done;
  stream.getTracks().forEach(track => track.stop());
  signal.throwIfAborted();
  const src = URL.createObjectURL(new Blob(chunks, { type: recorder.mimeType }));
  const release = () => URL.revokeObjectURL(src);
  signal.addEventListener("abort", release, { once: true });
  return { session: { id, src }, release };
}

export function installMediaFixture() {
  const records = ["薄暮", "远山", "落日", "晨雾", "暮色", "秋日", "飞鸟"].map((name, index) => {
    const video = index === 6;
    const ext = video ? "webm" : "png";
    return { id: index + 1, kind: video ? "video" : "image", name: name + "." + ext, ext,
      mtime: 1, size: 2000, thumbnailState: "ready", width: [720, 480, 720, 720, 480, 600, 720][index], height: video ? 405 : 480 };
  });
  window.fetch = async url => {
    const { pathname, searchParams } = new URL(url, location.href);
    const match = pathname.match(/\/media\/(\d+)(.*)/);
    if (!match) {
      const items = records.filter(record => record.kind === searchParams.get("kind") && record.name.includes(searchParams.get("q") || ""));
      return Response.json({ items, nextCursor: null });
    }
    const index = Number(match[1]) - 1;
    const record = records[index];
    if (!match[2]) return Response.json(record);
    const blob = await new Promise(resolve => landscape(index, record.width, record.height).toBlob(resolve));
    return new Response(blob);
  };
  return { libraryUuid: "fixture-library", playback };
}
