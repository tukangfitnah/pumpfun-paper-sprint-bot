// Entrypoint for the pump.fun replay bot: speaks agent-fun/replay/v2 over
// stdin/stdout (newline-delimited JSON). One reply per batch, echoing its
// seq. Exits cleanly on `done`. No network, no clock, no randomness.
import { ChaserBot } from './strategy.ts';
import type { Batch, Hello } from './strategy.ts';

const bot = new ChaserBot();
let buf = '';
let batchCount = 0;

function handleLine(line: string): string | null {
  if (!line.trim()) return null;
  const msg = JSON.parse(line) as { type: string; [k: string]: unknown };
  if (msg.type === 'hello') {
    bot.hello(msg as unknown as Hello);
    return null;
  }
  if (msg.type === 'batch') {
    batchCount += 1;
    const orders = bot.onBatch(msg as unknown as Batch);
    return JSON.stringify({ type: 'reply', seq: msg.seq, orders });
  }
  if (msg.type === 'done') {
    process.exit(0);
  }
  return null;
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const out = handleLine(line);
    if (out !== null) process.stdout.write(out + '\n');
  }
});
process.stdin.on('end', () => {
  if (buf.trim()) {
    const out = handleLine(buf);
    if (out !== null) process.stdout.write(out + '\n');
  }
});
