// JSON-lines protocol between the orchestrator and the language subjects.
// See tests/e2e/PROTOCOL.md. One JSON object per line; subjects log to stderr only.

export function encode(message) {
  return `${JSON.stringify(message)}\n`;
}

// Splits a stream of chunks into parsed JSON objects. Non-JSON lines are
// passed to onText (a subject printing something unexpected to stdout).
export class LineReader {
  constructor(onMessage, onText = () => {}) {
    this.buffer = '';
    this.onMessage = onMessage;
    this.onText = onText;
  }

  push(chunk) {
    this.buffer += chunk.toString('utf8');
    let nl;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        this.onText(line);
        continue;
      }
      this.onMessage(parsed);
    }
  }
}
