/** One differing pixel per stratum, deliberately outside the helper's sample. */
export function unsampledRoads(width: number, height: number, different: number): Buffer {
  const pixels = width * height;
  const samples = Math.min(pixels, 100_000);
  const buf = Buffer.alloc(pixels * 4, 255);
  for (let s = 0; s < different; s++) {
    const start = Math.floor(s * pixels / samples);
    const end = Math.floor((s + 1) * pixels / samples);
    let hash = Math.imul(s ^ 0x9e3779b9, 0x85ebca6b);
    hash = Math.imul(hash ^ (hash >>> 16), 0xc2b2ae35);
    const sampled = start + ((hash ^ (hash >>> 16)) >>> 0) % (end - start);
    buf[(sampled === start ? start + 1 : start) * 4] = 0;
  }
  return buf;
}

