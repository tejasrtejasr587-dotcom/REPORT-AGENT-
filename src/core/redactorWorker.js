'use strict';

const { parentPort } = require('node:worker_threads');

if (!parentPort) {
  throw new Error('redactorWorker must be run as a Node worker_threads Worker');
}

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') {
    return;
  }

  const { id, text, pattern, replacement } = msg;

  try {
    if (typeof text !== 'string' || typeof pattern !== 'string') {
      throw new TypeError('Invalid worker redaction message payload');
    }

    const regex = new RegExp(pattern, 'g');
    let matches = 0;
    const redacted = text.replace(regex, () => {
      matches += 1;
      return typeof replacement === 'string' ? replacement : '[REDACTED:CUSTOM]';
    });

    parentPort.postMessage({
      id,
      ok: true,
      text: redacted,
      matches,
    });
  } catch (err) {
    parentPort.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
