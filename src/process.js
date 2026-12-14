import { execFile } from 'node:child_process';

// Don't log argv, stderr or stdout. They can contain private messages and OAuth links.
export function runJson(bin, args, { input, timeout = 25_000, signal, acceptExitCodes = [0] } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, {
      shell: false, timeout, signal, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8',
    }, (err, stdout, stderr) => {
      let result;
      try {
        result = JSON.parse(stdout || stderr);
      } catch {
        // The code below handles empty output, invalid JSON and command failures.
      }
      const accepted = !err || (!err.killed && Number.isInteger(err.code) && acceptExitCodes.includes(err.code));
      if (!accepted || !result || typeof result !== 'object' || result.ok === false) {
        const code = result?.error?.subtype ?? result?.error?.code ?? err?.code;
        const reason = err?.killed ? 'timeout'
          : typeof code === 'string' && /^[a-zA-Z0-9_]{1,60}$/.test(code) ? code : 'cli_failed';
        reject(Object.assign(new Error('CLI 调用失败 (' + reason + ')'), { code: reason }));
        return;
      }
      resolve(result);
    });
    child.stdin.on('error', () => {}); // A failed CLI can exit before reading stdin.
    child.stdin.end(input);
  });
}
