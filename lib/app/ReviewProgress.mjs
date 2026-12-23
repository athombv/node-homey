import Log from '../Log.js';

const FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';

export class ReviewProgress {
  #output;
  #timer;
  #startedAt;

  constructor(output = process.stdout) {
    this.#output = output;
  }

  get elapsedSeconds() {
    return (performance.now() - this.#startedAt) / 1000;
  }

  get elapsed() {
    const seconds = Math.floor(this.elapsedSeconds);
    if (seconds < 60) return `${seconds}s`;

    const remaining = String(seconds % 60).padStart(2, '0');
    return `${Math.floor(seconds / 60)}m ${remaining}s`;
  }

  start(message) {
    this.stop();
    this.#startedAt ??= performance.now();

    if (!this.#output.isTTY || process.env.TERM === 'dumb' || process.env.CI) {
      Log.info(`→ ${message}…`);
      return;
    }

    let frame = 0;
    const draw = () => {
      const spinner = FRAMES[frame++ % FRAMES.length];
      const time = ` (${this.elapsed})`;
      // Keep redraws on one line even when the terminal is resized.
      const width = Math.max(1, (this.#output.columns || 80) - 1);
      const available = Math.max(0, width - time.length - 3);
      const label = message.slice(0, available);
      const line = `${spinner} ${label}…${time}`;
      this.#output.write(`\r\x1b[2K${line.slice(0, width)}`);
    };

    draw();
    this.#timer = setInterval(draw, 100);
    this.#timer.unref();
  }

  stop() {
    if (!this.#timer) return;

    clearInterval(this.#timer);
    this.#timer = undefined;
    this.#output.write('\r\x1b[2K');
  }
}
