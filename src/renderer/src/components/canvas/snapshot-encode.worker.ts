/**
 * Encodes a captured panel (raw BGRA from `capturePage().toBitmap()`) as
 * WebP off the main thread.
 */
interface EncodeRequest {
  id: number
  width: number
  height: number
  pixelFormat: 'bgra' | 'rgba'
  bitmap: Uint8Array
  quality: number
}

self.onmessage = async (event: MessageEvent<EncodeRequest>) => {
  const { id, width, height, pixelFormat, bitmap, quality } = event.data
  try {
    const px = new Uint8ClampedArray(width * height * 4)
    px.set(bitmap.subarray(0, px.length))
    if (pixelFormat === 'bgra') {
      for (let i = 0; i < px.length; i += 4) {
        const b = px[i]
        px[i] = px[i + 2]
        px[i + 2] = b
      }
    }
    const canvas = new OffscreenCanvas(width, height)
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('no 2d context')
    ctx.putImageData(new ImageData(px, width, height), 0, 0)
    const blob = await canvas.convertToBlob({ type: 'image/webp', quality })
    const bytes = await blob.arrayBuffer()
    ;(self as unknown as Worker).postMessage({ id, bytes, type: blob.type }, [bytes])
  } catch (err) {
    ;(self as unknown as Worker).postMessage({ id, error: String(err) })
  }
}
