// Reading a child process's output a line at a time.
import { StringDecoder } from 'node:string_decoder';

/**
 * Splits a byte stream into lines. A chunk can end anywhere, including in the
 * middle of a multi-byte character, so bytes are decoded across chunks rather
 * than one chunk at a time (which would turn the two halves of an em dash or a
 * CJK character into replacement characters). Each chunk is scanned once, however
 * long the line it belongs to turns out to be.
 */
export class LineReader {
  private decoder = new StringDecoder('utf8');
  /** Pieces of the line still waiting for its newline. */
  private pending: string[] = [];

  /** The complete lines this chunk finished, without their newline. */
  push(chunk: Buffer): string[] {
    const text = this.decoder.write(chunk);
    const lines: string[] = [];
    let from = 0;
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', from)) {
      const piece = text.slice(from, i);
      lines.push(this.pending.length ? this.pending.join('') + piece : piece);
      this.pending.length = 0;
      from = i + 1;
    }
    if (from < text.length) this.pending.push(from ? text.slice(from) : text);
    return lines;
  }
}
