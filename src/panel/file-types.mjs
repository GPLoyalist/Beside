// File attachments the conversation can deliver as real content. Shared by the
// panel (early checks, picker filter) and the service (authoritative byte checks).
// Aside accepts images, PDFs, Office files and text/code; Office files have no
// reader here yet, so they are refused instead of being attached as names.
export const FILE_LIMITS = Object.freeze({
  files: 5,
  totalBytes: 25 * 1024 * 1024,
  image: 5 * 1024 * 1024,
  text: 1024 * 1024,
  pdf: 20 * 1024 * 1024,
  // Characters of text (or extracted PDF text) one file contributes to the model.
  chars: 100000,
});
export const IMAGE_TYPES = Object.freeze({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' });
export const TEXT_TYPES = Object.freeze({
  txt: 'text/plain', text: 'text/plain', log: 'text/plain', md: 'text/markdown', markdown: 'text/markdown',
  csv: 'text/csv', tsv: 'text/tab-separated-values', json: 'application/json', jsonl: 'application/x-ndjson',
  xml: 'text/xml', yaml: 'application/yaml', yml: 'application/yaml', toml: 'application/toml', ini: 'text/plain',
  html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript',
  ts: 'text/typescript', tsx: 'text/tsx', jsx: 'text/jsx', py: 'text/x-python', rb: 'text/x-ruby', go: 'text/x-go',
  rs: 'text/x-rust', java: 'text/x-java', kt: 'text/x-kotlin', swift: 'text/x-swift', c: 'text/x-c', h: 'text/x-c',
  cpp: 'text/x-c++', hpp: 'text/x-c++', cs: 'text/x-csharp', php: 'text/x-php', sh: 'text/x-shellscript',
  sql: 'application/sql', srt: 'text/plain', vtt: 'text/vtt',
});
export const SUPPORTED_FILES = '이미지(PNG·JPEG·GIF·WebP, 5MB), PDF(20MB), 텍스트·코드 파일(1MB)';
// The picker filter; the service still checks every file's bytes.
export const FILE_ACCEPT = [...Object.keys(IMAGE_TYPES), 'pdf', ...Object.keys(TEXT_TYPES)].map(ext => '.' + ext).join(',');

export const FILE_ERRORS = Object.freeze({
  unsupported: '지원하지 않는 파일 형식이에요. ' + SUPPORTED_FILES + '를 첨부할 수 있어요.',
  folder: '폴더는 첨부할 수 없어요. 파일을 골라 주세요.',
  empty: '빈 파일이에요.',
  too_large: '파일이 너무 커요. ' + SUPPORTED_FILES + '까지 첨부할 수 있어요.',
  too_many: '파일은 한 메시지에 ' + FILE_LIMITS.files + '개까지 첨부할 수 있어요.',
  total_too_large: '첨부한 파일의 합계가 25MB를 넘어요.',
  mismatch: '파일 내용이 확장자와 달라요. 손상됐거나 다른 형식의 파일이에요.',
  not_utf8: 'UTF-8 텍스트로 읽을 수 없는 파일이에요.',
  image_unreadable: '이미지를 열지 못했어요. 손상된 파일일 수 있어요.',
  pdf_unreadable: 'PDF를 열지 못했어요. 암호가 걸렸거나 손상된 파일일 수 있어요.',
  pdf_no_text: 'PDF에서 텍스트를 찾지 못했어요. 스캔한 문서는 아직 읽을 수 없어요.',
  pdf_unavailable: '이 창에서 PDF를 읽을 수 없어요. Beside 창에서 다시 첨부해 주세요.',
  busy: '첨부 대기 중인 파일이 너무 많아요. 보내거나 일부를 빼 주세요.',
  upload_failed: '파일을 올리지 못했어요. 다시 첨부해 주세요.',
  file_unavailable: '첨부한 파일을 찾지 못했어요. 다시 첨부해 주세요.',
  images_unsupported: '선택한 모델은 이미지를 읽지 못해요. 이미지를 빼거나 모델 메뉴에서 이미지를 지원하는 모델로 바꿔 주세요.',
});

const extension = name => { const match = /\.([a-z0-9]{1,10})$/i.exec(name); return match ? match[1].toLowerCase() : ''; };

// A display name only: the last path segment, no control characters, bounded.
export function fileName(value, fallback = 'file') {
  const base = String(value || '').split(/[/\\]/).pop().replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, '').trim();
  return (base || fallback).slice(-120);
}

// Kind from the name, or from the MIME type for pasted images without one.
export function fileKind(name, declaredType = '') {
  const ext = extension(name);
  if (IMAGE_TYPES[ext]) return { kind: 'image', mimeType: IMAGE_TYPES[ext], limit: FILE_LIMITS.image };
  if (ext === 'pdf') return { kind: 'pdf', mimeType: 'application/pdf', limit: FILE_LIMITS.pdf };
  if (TEXT_TYPES[ext]) return { kind: 'text', mimeType: TEXT_TYPES[ext], limit: FILE_LIMITS.text };
  if (!ext) {
    const image = Object.values(IMAGE_TYPES).find(type => type === declaredType);
    if (image) return { kind: 'image', mimeType: image, limit: FILE_LIMITS.image };
    if (declaredType === 'text/plain') return { kind: 'text', mimeType: 'text/plain', limit: FILE_LIMITS.text };
  }
  return null;
}

// Signature of the bytes themselves; extensions are only a claim.
export function sniffType(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const starts = (...values) => values.every((value, index) => b[index] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x47, 0x49, 0x46, 0x38) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return 'image/gif';
  if (starts(0x52, 0x49, 0x46, 0x46) && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  // PDF readers accept a header within the first kilobyte.
  const head = String.fromCharCode(...b.subarray(0, 1024));
  if (head.includes('%PDF-')) return 'application/pdf';
  return null;
}

// Strict UTF-8 text with no NUL bytes; the model gets at most FILE_LIMITS.chars.
export function decodeText(bytes) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return { error: 'not_utf8' }; }
  if (text.includes('\u0000')) return { error: 'not_utf8' };
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!text.trim()) return { error: 'empty' };
  return limitText(text);
}

export function limitText(value) {
  // Lone surrogates and controls other than tab/newline never reach the model.
  const text = String(value).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '�');
  return { text: text.slice(0, FILE_LIMITS.chars), chars: text.length, truncated: text.length > FILE_LIMITS.chars };
}

// Authoritative check of one upload: name, declared type and actual bytes agree.
export function checkFile({ name, declaredType = '', size }) {
  const display = fileName(name);
  const type = fileKind(display, declaredType);
  if (!type) return { error: 'unsupported' };
  if (!size) return { error: 'empty' };
  if (size > type.limit) return { error: 'too_large' };
  return { name: display, ...type };
}
