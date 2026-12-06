// Shared by the logging tests (#194) and the delegated-bearer audit test
// (#364): a pino destination that keeps every JSON line in memory.
import { Writable } from 'node:stream';

export function captureStream(): { stream: Writable; lines: () => unknown[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  return {
    stream,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l)),
  };
}
