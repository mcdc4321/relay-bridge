/**
 * Decodes Apple's NSAttributedString `typedstream` binary blob stored in
 * macOS Messages' `message.attributedBody` column (macOS Ventura 13+).
 *
 * Apple's typedstream encodes the underlying NSString payload after the
 * `NSString` / `NSMutableString` class marker and the `+` (0x2b) type tag,
 * followed by a length prefix:
 *   - 0x00..0x7f: 1-byte signed int8 length
 *   - 0x81: 2-byte signed int16 little-endian length
 *   - 0x82: 4-byte signed int32 little-endian length
 *   - 0x83: 8-byte signed int64 little-endian length
 */

const NSSTRING_MARKER = Buffer.from('NSString', 'ascii');
const PLUS_TAG = 0x2b; // '+'

/**
 * Strips Apple's inline attachment placeholder (U+FFFC) while preserving
 * all real text, whitespace, and emoji characters.
 */
export function cleanMessageText(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.replace(/\uFFFC/g, '').trim();
}

export function parseAttributedBody(blob: Uint8Array | Buffer | null | undefined): string {
  if (!blob || blob.length === 0) return '';
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);

  // Locate NSString marker inside the typedstream payload
  const nsIdx = buf.indexOf(NSSTRING_MARKER);
  if (nsIdx === -1) {
    return fallbackExtractUtf8(buf);
  }

  // Scan forward from NSString for the '+' (0x2b) string indicator byte
  // Typically appears within 4..20 bytes after "NSString" (e.g. 0x01 0x94 0x84 0x01 0x2b)
  const searchLimit = Math.min(buf.length, nsIdx + 64);
  let plusIdx = -1;
  for (let i = nsIdx + NSSTRING_MARKER.length; i < searchLimit; i++) {
    if (buf[i] === PLUS_TAG) {
      plusIdx = i;
      break;
    }
  }

  if (plusIdx === -1 || plusIdx + 1 >= buf.length) {
    return fallbackExtractUtf8(buf);
  }

  const lenOffset = plusIdx + 1;
  const tag = buf[lenOffset];
  let byteLength = -1;
  let dataStart = -1;

  if (tag < 0x80) {
    // Bare signed int8 length (0..127)
    byteLength = tag;
    dataStart = lenOffset + 1;
  } else if (tag === 0x81) {
    // Signed int16 little-endian
    if (lenOffset + 3 <= buf.length) {
      byteLength = buf.readInt16LE(lenOffset + 1);
      dataStart = lenOffset + 3;
    }
  } else if (tag === 0x82) {
    // Signed int32 little-endian
    if (lenOffset + 5 <= buf.length) {
      byteLength = buf.readInt32LE(lenOffset + 1);
      dataStart = lenOffset + 5;
    }
  } else if (tag === 0x83) {
    // Signed int64 little-endian
    if (lenOffset + 9 <= buf.length) {
      const bigLen = buf.readBigInt64LE(lenOffset + 1);
      if (bigLen >= 0n && bigLen <= BigInt(buf.length)) {
        byteLength = Number(bigLen);
        dataStart = lenOffset + 9;
      }
    }
  }

  if (
    byteLength >= 0 &&
    dataStart >= 0 &&
    dataStart + byteLength <= buf.length
  ) {
    const decoded = buf.subarray(dataStart, dataStart + byteLength).toString('utf8');
    return cleanMessageText(decoded);
  }

  return fallbackExtractUtf8(buf);
}

function fallbackExtractUtf8(buf: Buffer): string {
  // Best-effort fallback if Apple ever introduces a variant marker
  const marker = Buffer.from([0x01, 0x2b]);
  const idx = buf.indexOf(marker);
  if (idx !== -1 && idx + 3 < buf.length) {
    const len = buf[idx + 2];
    if (len < 0x80 && idx + 3 + len <= buf.length) {
      return cleanMessageText(buf.subarray(idx + 3, idx + 3 + len).toString('utf8'));
    }
  }
  return '';
}

/**
 * Generates a realistic Apple typedstream `attributedBody` blob for testing
 * and demo mode (supports short <128B, medium 128..32767B via 0x81, and >32767B via 0x82).
 */
export function encodeAttributedBodyForTest(text: string): Uint8Array {
  const payload = Buffer.from(text, 'utf8');
  const header = Buffer.concat([
    Buffer.from([0x04, 0x0b]),
    Buffer.from('streamtyped', 'ascii'),
    Buffer.from([0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84, 0x12]),
    Buffer.from('NSAttributedString', 'ascii'),
    Buffer.from([0x00, 0x84, 0x84, 0x08]),
    Buffer.from('NSObject', 'ascii'),
    Buffer.from([0x00, 0x85, 0x92, 0x84, 0x84, 0x84, 0x08]),
    Buffer.from('NSString', 'ascii'),
    Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b]),
  ]);

  let lengthPrefix: Buffer;
  if (payload.length < 0x80) {
    lengthPrefix = Buffer.from([payload.length]);
  } else if (payload.length <= 0x7fff) {
    lengthPrefix = Buffer.alloc(3);
    lengthPrefix[0] = 0x81;
    lengthPrefix.writeInt16LE(payload.length, 1);
  } else {
    lengthPrefix = Buffer.alloc(5);
    lengthPrefix[0] = 0x82;
    lengthPrefix.writeInt32LE(payload.length, 1);
  }

  const trailer = Buffer.from([
    0x86, 0x84, 0x02, 0x69, 0x49, 0x01, 0x10, 0x92, 0x84, 0x84, 0x84, 0x0c,
    ...Buffer.from('NSDictionary', 'ascii'),
    0x00, 0x94, 0x84, 0x01, 0x69, 0x01, 0x92, 0x84, 0x96, 0x96, 0x1d,
    ...Buffer.from('__kIMMessagePartAttributeName', 'ascii'),
    0x86, 0x86, 0x86,
  ]);

  return new Uint8Array(Buffer.concat([header, lengthPrefix, payload, trailer]));
}
