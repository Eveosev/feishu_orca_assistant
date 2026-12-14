// Extract at most two useful sentences from Orca's last-reply preview.
// Keep the original wording, in particular negations and Review findings.
const headings = /^(?:总结|摘要|结论|改动|验证|代码评审|(?:审查|评审|检查|执行|处理)?结果|review summary|summary|findings|review)(?:[：:\s]+|$)/iu;
const filler = /^(?:好的|(?:任务|评审|审查|review)?\s*已?(?:按要求)?完成了?|done|completed)[。.!！]?$/iu;
const listIntro = /(?:以下(?:功能|改动|内容|问题|几点)|如下|已完成|本次修改)[:：]$/u;
const credential = /\bbearer\s|\bauthorization\b|(?:api[_-]?key|token|password|secret|cookie|密钥|口令|密码|令牌)['"]?\s*[:：=为是]/iu;
const identifier = /(?:sk-|gh[pousr]_|ou_|om_|oc_|FEISHU-)[\w-]{6,}|[\w.+-]+@[\w.-]+\.\w+|[a-z0-9_-]{32,}/iu;
const caveat = /未能|尚未|仍需|仍有|还需|未(?:运行|验证|测试|执行|通过|覆盖)|失败|无法|阻塞|风险|待处理|注意|需要你|\b(?:fail(?:ed|ure)?|not (?:run|tested|verified)|blocked|risk)\b/iu;
const check = /通过|验证成功|无误|正常|覆盖率|\b(?:passed|verified|succeeded)\b/iu;

function sentences(preview) {
  const text = preview.toWellFormed()
    .replace(/[\x60]{3}[\s\S]*?(?:[\x60]{3}|$)|~~~[\s\S]*?(?:~~~|$)/gu, '\n')
    .replace(/<at\b[^>]*>[\s\S]*?(?:<\/at>|$)/giu, '')
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*(?:\)|$)/gu, '$1')
    .replace(/(?:https?:\/\/|file:\/\/|\/(?:Users|home|private|tmp|var)\/|~\/|[a-z]:\\)[^\s。，！？）)]*/giu, '')
    .replace(/[\x60*]|[\p{Cf}]/gu, '').replaceAll('<', '＜')
    .replace(/(?:^|\s|(?<=[。！？]))(?:#{1,6}|[-•]|\d+[.)、])\s+/gu, '\n');
  const result = text.split(/[\r\n]+|(?<=[。！？!?])|(?<=\.)\s+/u)
    .map(s => s.replace(/[\s\p{Cc}]+/gu, ' ').trim().replace(headings, '').trim())
    .filter(s => /[\p{L}\p{N}]/u.test(s) && !filler.test(s) && !listIntro.test(s))
    .filter(s => !credential.test(s) && !identifier.test(s) && !/^[{>|$]/u.test(s));
  // Orca flattens previews and usually clips them at 200 UTF-16 units.
  if (preview.length >= 199 && result.length > 1 && !/[。！？.!?]$/u.test(result.at(-1))) result.pop();
  return [...new Set(result)];
}

export function summarize(preview, review) {
  const parts = sentences(preview);
  if (!parts.length) return '';
  let first = parts[0];
  if (review) {
    const findings = parts.filter(s => /\bP[0-3]\b/iu.test(s));
    const priority = s => Number(s.match(/\bP([0-3])\b/iu)[1]);
    first = findings.sort((a, b) => priority(a) - priority(b))[0] ?? first;
  }
  const rest = parts.filter(s => s !== first);
  const second = rest.find(s => caveat.test(s)) ?? rest.find(s => check.test(s)) ?? rest[0];
  const separator = /[。！？]$/u.test(first) ? '' : /[.!?]$/u.test(first) ? ' ' : ' · ';
  const brief = second && Array.from(first + separator + second).length <= 100
    ? first + separator + second : first;
  const chars = Array.from(brief);
  return chars.length > 100 ? chars.slice(0, 99).join('').trimEnd() + '…' : brief;
}
