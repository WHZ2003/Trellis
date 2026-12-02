import { StringDecoder } from 'node:string_decoder';
import { existsSync } from 'node:fs';

/**
 * Splits a byte stream into lines, tolerating CRLF, multi-byte characters and lines split across chunks.
 * `end()` flushes any trailing partial line. Lines are delivered without their line terminator.
 */
export function createLineSplitter(onLine: (line: string) => void): { write(chunk: Buffer): void; end(): void } {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const emit = (raw: string) => onLine(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
  return {
    write(chunk: Buffer): void {
      buffer += decoder.write(chunk);
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        emit(line);
      }
    },
    end(): void {
      buffer += decoder.end();
      if (buffer.length > 0) {
        const rest = buffer;
        buffer = '';
        emit(rest);
      }
    },
  };
}

/** Human-readable text for a failed spawn: missing CLI, missing working directory, or anything else. */
export function spawnFailureText(file: string, cwd: string, err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') {
    return existsSync(cwd) ? `CLI not found: ${file}` : `working directory not found: ${cwd}`;
  }
  return `failed to start ${file}: ${(err as Error)?.message ?? String(err)}`;
}
