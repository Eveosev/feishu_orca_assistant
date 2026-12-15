import { Lexer } from 'marked';
import { completionTime } from './state.js';

const hidden = '〔已脱敏〕';
const unavailable = '无法核对本轮完整终答，请在 Orca 原会话查看。';
const tooLong = '本轮终答超过飞书单条消息容量，请在 Orca 原会话查看完整内容。';
const assignment = /(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|authorization|token|password|passwd|secret|cookie|密钥|口令|密码|令牌)[\x60*"'\s]*(?:[:：=为是]|\bis\b)/iu;
const needsValue = new RegExp(assignment.source + '\\s*(?:(?:Bearer|Basic)\\s*)?$', 'iu');
const credential = /\bbearer\s|\bauthorization\b|(?:--(?:token|password|api-key|secret)|\bBasic)\s+\S|[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/?#]+@/iu;
const querySecret = /[?&#;](?:key|auth|sig(?:n|nature)?|code|access[_-]?key|x-(?:amz|goog)-[^=&#;]+)=/iu;
const identifier = /(?:sk-|gh[pousr]_|github_pat_|ou_|om_|oc_|FEISHU-)[\w-]{6,}|[\w.+-]{1,128}@[\w.-]+\.\w+|[a-z0-9_-]{32,}/giu;
const localPath = /(?:file:\/\/|\/(?:Users|home|private|tmp|var)\/|~\/|[a-z]:\\)[^\s。，！？）)\x60"']*/giu;

function clean(value) {
  return value.toWellFormed().replace(/\r\n?|\u2028|\u2029/gu, '\n')
    .replace(/[\p{Cc}\p{Cf}]/gu, c => ['\t', '\n', '\u200d'].includes(c) ? c : '')
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/giu, hidden)
    .replace(/<at\b[^>]*>.*?<\/at\s*>|<at\b[^\n]*|<img\b[^>]*>/giu, hidden)
    .replace(/@(?=all\b|所有人|_user_\d+)/giu, '＠');
}

function redact(text) {
  return assignment.test(text) || credential.test(text) || querySecret.test(text)
    ? hidden : text.replace(identifier, hidden).replace(localPath, hidden);
}

function label(value) {
  return redact(clean(String(value ?? '')).replace(/\s+/gu, ' ').trim());
}

export function safeHref(href) {
  if (!/^https?:\/\//iu.test(href) || /[\s\\<>"\p{Cc}\p{Cf}]/u.test(href)) return false;
  try {
    const url = new URL(href);
    let decoded = decodeURIComponent(href);
    if (/%[\da-f]{2}/iu.test(decoded)) decoded = decodeURIComponent(decoded);
    if (/%[\da-f]{2}/iu.test(decoded)) return false;
    // Long hyphenated section headings are common document fragments.
    const checked = decoded.replace(/#(?!sk-|FEISHU-)[a-z]{1,20}(?:-[a-z0-9]{1,20}){2,}$/iu, '');
    return !url.username && !url.password && checked === redact(checked)
      && !/[\p{Cc}\p{Cf}]/u.test(decoded);
  } catch {
    return false;
  }
}

// Use literal nodes only. Lark's Markdown shortcut can resolve images and mentions.
const textNode = text => ({ tag: 'text', text });
const styles = { strong: 'bold', em: 'italic', del: 'lineThrough' };
function inline(tokens, style = []) {
  const nodes = [];
  for (const token of tokens) {
    if (Object.hasOwn(styles, token.type)) {
      nodes.push(...inline(token.tokens, [...style, styles[token.type]]));
      continue;
    }
    let node;
    if (token.type === 'image') {
      node = textNode('〔图片已省略〕');
    } else if (token.type === 'link') {
      const href = token.autolink ? token.href.split(/[。，！？；、）]/u, 1)[0] : token.href;
      const suffix = token.href.slice(href.length);
      const caption = token.autolink ? href : inline(token.tokens).map(n => n.text).join('');
      node = safeHref(href)
        ? { tag: 'a', text: caption || href, href }
        : textNode(caption && !token.autolink && caption !== href ? redact(caption) : hidden);
      if (suffix) {
        nodes.push(node, textNode(redact(suffix)));
        continue;
      }
    } else {
      node = textNode(redact(token.type === 'escape' ? token.text : token.raw));
    }
    if (style.length) node.style = style;
    nodes.push(node);
  }
  return nodes;
}

function paragraphs(answer) {
  // Check assignments before Markdown splits labels and values into different nodes.
  // An empty credential field can put its value in the next paragraph or code block.
  let maskNext = false;
  const lines = clean(answer).split('\n').map(line => {
    if (!line.trim() || /^ {0,3}(?:\x60{3,}|~{3,})/u.test(line)) return line;
    const flat = line.replace(/https?:\/\/[^\s)]+/giu, 'URL').replace(/[*_~\x60\\]/gu, '');
    const mask = maskNext || assignment.test(flat) || credential.test(flat);
    maskNext = needsValue.test(flat) || /^\s*(?:Bearer|Basic|--(?:token|password|api-key|secret))\s*$/iu.test(flat);
    return mask ? hidden : line;
  });
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence) {
      const close = new RegExp('^ {0,3}' + fence[0] + '{' + fence.length + ',}\\s*$');
      const code = [];
      while (++i < lines.length && !close.test(lines[i])) code.push(redact(lines[i]));
      rows.push([{ tag: 'code_block', text: code.join('\n') || ' ' }]);
      continue;
    }
    if (!line.trim()) {
      rows.push([textNode(' ')]);
      continue;
    }
    const heading = /^ {0,3}#{1,6}\s+/u.exec(line);
    const content = line.slice(heading?.[0].length ?? 0).replace(/^(\s*)[-*+]\s+/u, '$1• ');
    const nodes = inline(Lexer.lexInline(content), heading ? ['bold'] : []);
    rows.push(nodes.length ? nodes : [textNode(' ')]);
  }
  return rows;
}

export function noticePost(meta, reply) {
  const title = meta.review ? 'Orca · Review 已完成' : 'Orca · 任务已完成';
  const project = [...new Set([meta.repo, meta.displayName, meta.branch?.replace(/^refs\/heads\//, '')]
    .map(label).filter(Boolean))].join(' · ') || '本机工作区';
  const footer = (label(meta.agent) || 'Agent') + ' · ' + completionTime(meta.endedAt);
  let body;
  try {
    body = reply?.trim() ? paragraphs(reply) : [[textNode(unavailable)]];
  } catch {
    body = [[textNode(unavailable)]];
  }
  return { zh_cn: { title, content: [[textNode(project)], [textNode(' ')], ...body, [textNode(' ')], [textNode(footer)]] } };
}

// Include the escaped inner JSON, outer request, and room for service-side markup.
export function requestSize(request) {
  return Buffer.byteLength(JSON.stringify(request).replace(/[<>&\u2028\u2029]/gu, '000000'));
}

export function noticeBody(meta, reply, ownerId) {
  const post = noticePost(meta, Buffer.byteLength(reply ?? '') > 150_000 ? tooLong : reply);
  const fits = (msg_type, content, limit) =>
    requestSize({ receive_id: ownerId, uuid: '0'.repeat(40), msg_type, content }) <= limit;
  const json = JSON.stringify(post);
  if (fits('post', json, 29_000)) return 'post:v1:' + json;
  const { title, content } = post.zh_cn;
  const plain = [title, ...content.map(row => row.map(n =>
    n.tag === 'a' && n.text !== n.href ? '[' + n.text + '](' + n.href + ')' : n.text
  ).join('').trimEnd())].join('\n');
  if (fits('text', JSON.stringify({ text: plain }), 149_000)) return plain;
  return 'post:v1:' + JSON.stringify(noticePost(meta, tooLong));
}
