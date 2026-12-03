/**
 * `wavDurationSec`: the duration of a PCM WAV clip read from its header bytes, without ffprobe.
 */
import { describe, expect, it } from 'vitest'
import { wavDurationSec } from '../src/index.ts'

/** One RIFF chunk: its four-character tag, its size field, and its body with the pad byte of an odd size. */
function chunk(tag: string, body: Buffer, size = body.length): Buffer {
  const header = Buffer.alloc(8)
  header.write(tag, 0, 'latin1')
  header.writeUInt32LE(size, 4)
  return Buffer.concat([header, body, body.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0)])
}

/** A `fmt ` chunk body of 16-bit PCM with the given byte rate. */
function fmt(byteRate: number, size = 16): Buffer {
  const body = Buffer.alloc(size)
  if (size >= 16) {
    body.writeUInt16LE(1, 0)
    body.writeUInt16LE(2, 2)
    body.writeUInt32LE(44_100, 4)
    body.writeUInt32LE(byteRate, 8)
    body.writeUInt16LE(4, 12)
    body.writeUInt16LE(16, 14)
  }
  return body
}

/** A RIFF/WAVE file of the given chunks. */
function wave(...chunks: Buffer[]): Uint8Array {
  const body = Buffer.concat([Buffer.from('WAVE', 'latin1'), ...chunks])
  return new Uint8Array(chunk('RIFF', body))
}

describe('wavDurationSec', () => {
  it('divides the data chunk size by the byte rate, after skipping other chunks and their pad bytes', () => {
    expect(wavDurationSec(wave(chunk('fmt ', fmt(176_400)), chunk('data', Buffer.alloc(88_200))))).toBe(0.5)
    expect(wavDurationSec(wave(chunk('fmt ', fmt(8)), chunk('LIST', Buffer.alloc(5)), chunk('data', Buffer.alloc(16))))).toBe(2)
    expect(wavDurationSec(wave(chunk('fmt ', fmt(176_400)), chunk('data', Buffer.alloc(0))))).toBe(0)
  })

  it('returns null for bytes that are not RIFF/WAVE or hold no readable data chunk', () => {
    expect(wavDurationSec(new Uint8Array(Buffer.from('ID3\u0004')))).toBeNull()
    expect(wavDurationSec(new Uint8Array(chunk('RIFF', Buffer.from('AVI ', 'latin1'))))).toBeNull()
    // A data chunk before any fmt chunk, or after a fmt chunk shorter than the 16 bytes of PCM, has no byte rate.
    expect(wavDurationSec(wave(chunk('data', Buffer.alloc(4))))).toBeNull()
    expect(wavDurationSec(wave(chunk('fmt ', fmt(0, 14)), chunk('data', Buffer.alloc(4))))).toBeNull()
    // A data chunk whose size field runs past the end of the bytes.
    expect(wavDurationSec(wave(chunk('fmt ', fmt(176_400)), chunk('data', Buffer.alloc(4), 1000)))).toBeNull()
    expect(wavDurationSec(wave(chunk('fmt ', fmt(176_400))))).toBeNull()
  })
})
