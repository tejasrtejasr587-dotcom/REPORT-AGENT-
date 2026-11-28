'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');

const WORKER_SCRIPT_PATH = path.join(__dirname, 'redactorWorker.js');

const BUILTIN_RULES = [
  {
    name: 'PRIVATE_KEY',
    regex: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/g,
    replace: () => '[REDACTED:PRIVATE_KEY]',
  },
  {
    name: 'JWT',
    regex: /\beyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g,
    replace: () => '[REDACTED:JWT]',
  },
  {
    name: 'BEARER_TOKEN',
    regex: /\bBearer[ \t]+[A-Za-z0-9\-._~+/]{8,}=*/gi,
    replace: () => 'Bearer [REDACTED:BEARER]',
  },
  {
    name: 'URL_CREDENTIAL',
    regex: /([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi,
    replace: (_m, prefix, _secret, suffix) => `${prefix}[REDACTED:CREDENTIAL]${suffix}`,
  },
  {
    name: 'API_KEY_OPENAI_STRIPE_ANTHROPIC',
    regex: /\b(?:sk-(?:proj-|ant-api\d+-|live-|test-)?[A-Za-z0-9_-]{16,}|rk_(?:live|test)_[A-Za-z0-9]{16,})\b/g,
    replace: () => '[REDACTED:API_KEY]',
  },
  {
    name: 'API_KEY_GITHUB',
    regex: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replace: () => '[REDACTED:API_KEY]',
  },
  {
    name: 'API_KEY_GOOGLE',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replace: () => '[REDACTED:API_KEY]',
  },
  {
    name: 'API_KEY_AWS',
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    replace: () => '[REDACTED:API_KEY]',
  },
  {
    name: 'API_KEY_SLACK',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    replace: () => '[REDACTED:API_KEY]',
  },
  {
    name: 'SECRET_ASSIGNMENT',
    regex: /((?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|private[_-]?key)\s*[:=]\s*["']?)([^\s"'`;,]{8,})(["']?)/gi,
    replace: (_m, lead, _secret, quote) => `${lead}[REDACTED:API_KEY]${quote}`,
  },
];

function applyBuiltInRedaction(input) {
  let text = input;
  const counts = {};
  let totalMatches = 0;

  for (const rule of BUILTIN_RULES) {
    rule.regex.lastIndex = 0;
    let ruleHits = 0;
    text = text.replace(rule.regex, (...args) => {
      ruleHits += 1;
      return rule.replace(...args);
    });
    if (ruleHits > 0) {
      counts[rule.name] = (counts[rule.name] || 0) + ruleHits;
      totalMatches += ruleHits;
    }
  }

  return { text, counts, totalMatches };
}

function maskPreview(secret) {
  if (!secret || secret.length <= 8) {
    return '[REDACTED]';
  }
  return `${secret.slice(0, 4)}...${secret.slice(-2)}`;
}

/**
 * Read-only secret scanner for legacy log.txt inspection.
 * Never modifies files or returns full raw secret strings.
 *
 * @param {string} text
 * @returns {{ hasFindings: boolean, findings: Array<{ type: string, line: number, preview: string }> }}
 */
function scanTextForSecrets(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { hasFindings: false, findings: [] };
  }

  const findings = [];
  const lines = text.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx];
    for (const rule of BUILTIN_RULES) {
      rule.regex.lastIndex = 0;
      let match;
      while ((match = rule.regex.exec(lineText)) !== null) {
        const captured = match[2] || match[0];
        findings.push({
          type: rule.name,
          line: idx + 1,
          preview: maskPreview(captured),
        });
        if (match[0].length === 0) {
          rule.regex.lastIndex += 1;
        }
      }
    }
  }

  // Also detect multi-line PEM private keys spanning multiple lines
  const multiPemRe =
    /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
  if (multiPemRe.test(text) && !findings.some((f) => f.type === 'PRIVATE_KEY')) {
    findings.push({
      type: 'PRIVATE_KEY',
      line: 1,
      preview: '-----BEGIN ... PRIVATE KEY-----',
    });
  }

  return {
    hasFindings: findings.length > 0,
    findings,
  };
}

function makeFailClosedError(message, cause) {
  const err = new Error(`Fail-closed redaction aborted write: ${message}`);
  err.code = 'VIBELOG_REDACTION_FAILED';
  if (cause) {
    err.cause = cause;
  }
  return err;
}

/**
 * Creates a fail-closed Redactor that runs built-in secret patterns plus custom
 * user regexes isolated in a single reusable `worker_threads` Worker with a
 * strict per-rule timeout (default 250ms).
 *
 * @param {{
 *   customPatterns?: string[],
 *   workerTimeoutMs?: number,
 *   workerScriptPath?: string,
 * }} [options]
 */
function createRedactor(options = {}) {
  let customPatterns = Array.isArray(options.customPatterns) ? [...options.customPatterns] : [];
  let workerTimeoutMs =
    typeof options.workerTimeoutMs === 'number' && options.workerTimeoutMs > 0
      ? options.workerTimeoutMs
      : 250;
  const workerScriptPath = options.workerScriptPath || WORKER_SCRIPT_PATH;

  let worker = null;
  let nextMessageId = 1;
  let pendingRequest = null;
  let queue = Promise.resolve();
  let disposed = false;
  let respawnCount = 0;

  function spawnWorker() {
    if (disposed) {
      throw makeFailClosedError('Redactor has been disposed');
    }
    const w = new Worker(workerScriptPath);
    // Do not block process exit when idle
    w.unref();
    w.on('error', (err) => {
      if (pendingRequest && worker === w) {
        const current = pendingRequest;
        pendingRequest = null;
        clearTimeout(current.timer);
        current.reject(makeFailClosedError(`Worker error: ${err.message}`, err));
      }
      if (worker === w) {
        worker = null;
      }
    });
    w.on('exit', (code) => {
      if (pendingRequest && worker === w) {
        const current = pendingRequest;
        pendingRequest = null;
        clearTimeout(current.timer);
        current.reject(
          makeFailClosedError(`Worker exited unexpectedly with code ${code}`)
        );
      }
      if (worker === w) {
        worker = null;
      }
    });
    worker = w;
    return w;
  }

  function ensureWorker() {
    if (worker) {
      return worker;
    }
    return spawnWorker();
  }

  async function terminateAndRespawn() {
    const old = worker;
    worker = null;
    if (old) {
      await old.terminate().catch(() => {});
    }
    if (!disposed) {
      respawnCount += 1;
      spawnWorker();
    }
  }

  function runSingleCustomRule(text, pattern) {
    return new Promise((resolve, reject) => {
      let activeWorker;
      try {
        activeWorker = ensureWorker();
      } catch (err) {
        reject(makeFailClosedError(err.message, err));
        return;
      }

      const id = nextMessageId++;
      let settled = false;

      const onMessage = (msg) => {
        if (!msg || msg.id !== id || settled) {
          return;
        }
        settled = true;
        cleanup();
        if (msg.ok) {
          resolve({ text: msg.text, matches: msg.matches || 0 });
        } else {
          reject(makeFailClosedError(`Custom rule error: ${msg.error}`));
        }
      };

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        terminateAndRespawn().finally(() => {
          reject(
            makeFailClosedError(
              `Custom regex timed out after ${workerTimeoutMs}ms (${pattern.slice(0, 40)})`
            )
          );
        });
      }, workerTimeoutMs);

      function cleanup() {
        clearTimeout(timer);
        if (pendingRequest && pendingRequest.id === id) {
          pendingRequest = null;
        }
        activeWorker.off('message', onMessage);
      }

      pendingRequest = {
        id,
        timer,
        reject: (err) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          terminateAndRespawn().finally(() => reject(err));
        },
      };

      activeWorker.on('message', onMessage);
      try {
        activeWorker.postMessage({
          id,
          text,
          pattern,
          replacement: '[REDACTED:CUSTOM]',
        });
      } catch (err) {
        settled = true;
        cleanup();
        terminateAndRespawn().finally(() =>
          reject(makeFailClosedError(`Failed posting to worker: ${err.message}`, err))
        );
      }
    });
  }

  function enqueue(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  }

  async function redactText(input) {
    if (input === null || input === undefined) {
      return { text: input, totalMatches: 0, counts: {} };
    }
    if (typeof input !== 'string') {
      throw makeFailClosedError(`Expected string input, got ${typeof input}`);
    }
    if (disposed) {
      throw makeFailClosedError('Redactor has been disposed');
    }

    return enqueue(async () => {
      let result;
      try {
        result = applyBuiltInRedaction(input);
      } catch (err) {
        throw makeFailClosedError(`Built-in redactor failure: ${err.message}`, err);
      }

      let currentText = result.text;
      const counts = { ...result.counts };
      let totalMatches = result.totalMatches;

      for (let i = 0; i < customPatterns.length; i += 1) {
        const pattern = customPatterns[i];
        const customRes = await runSingleCustomRule(currentText, pattern);
        currentText = customRes.text;
        if (customRes.matches > 0) {
          counts[`CUSTOM_${i}`] = customRes.matches;
          totalMatches += customRes.matches;
        }
      }

      return {
        text: currentText,
        totalMatches,
        counts,
      };
    });
  }

  function updateConfig({ customPatterns: nextPatterns, workerTimeoutMs: nextTimeout } = {}) {
    if (Array.isArray(nextPatterns)) {
      customPatterns = [...nextPatterns];
    }
    if (typeof nextTimeout === 'number' && nextTimeout > 0) {
      workerTimeoutMs = nextTimeout;
    }
  }

  async function dispose() {
    disposed = true;
    const old = worker;
    worker = null;
    if (pendingRequest) {
      clearTimeout(pendingRequest.timer);
      pendingRequest.reject(makeFailClosedError('Redactor disposed during active call'));
      pendingRequest = null;
    }
    if (old) {
      await old.terminate().catch(() => {});
    }
  }

  function getStats() {
    return {
      hasActiveWorker: Boolean(worker),
      respawnCount,
      customPatternCount: customPatterns.length,
      workerTimeoutMs,
    };
  }

  /**
   * Test helper hook to simulate an abrupt worker crash and confirm fail-closed
   * termination + respawn behavior.
   */
  async function _terminateWorkerForTest() {
    if (worker) {
      await worker.terminate();
    }
  }

  return {
    redactText,
    updateConfig,
    dispose,
    getStats,
    _terminateWorkerForTest,
  };
}

module.exports = {
  BUILTIN_RULES,
  applyBuiltInRedaction,
  createRedactor,
  scanTextForSecrets,
};
