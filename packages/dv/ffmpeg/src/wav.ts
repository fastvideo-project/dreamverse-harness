/**
 * The duration of a PCM WAV clip read from its header, for clips that a backend returns as bytes, so that a provider
 * needs no ffprobe run and no temporary file.
 *
 * @module @dv/ffmpeg/wav
 */

/**
 * The duration of a PCM WAV file from its header: the size of its `data` chunk divided by the byte rate of its `fmt `
 * chunk. It walks the chunks by their sizes, with the pad byte of an odd size, so a chunk such as `LIST` before `data`
 * is skipped, and it stops at a chunk that the bytes do not hold in full.
 * @param wav - the bytes of the file.
 * @returns the seconds; null when the bytes are not RIFF/WAVE or hold no complete `data` chunk after a `fmt ` chunk of at
 *   least the 16 bytes of PCM.
 */
export function wavDurationSec(wav: Uint8Array): number | null {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
  const tag = (at: number): string => String.fromCharCode(...wav.subarray(at, at + 4))
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null
  let byteRate = 0
  for (let at = 12; at + 8 <= wav.byteLength;) {
    const size = view.getUint32(at + 4, true)
    if (at + 8 + size > wav.byteLength) return null
    if (tag(at) === 'fmt ') byteRate = size >= 16 ? view.getUint32(at + 16, true) : 0
    if (tag(at) === 'data') return byteRate > 0 ? size / byteRate : null
    at += 8 + size + size % 2
  }
  return null
}
