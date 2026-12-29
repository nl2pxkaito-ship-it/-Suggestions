export function normalizeText(value) {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('fr');
}

export function findMatchingKeywords(content, keywords) {
  const normalizedContent = normalizeText(content);
  return keywords.filter((keyword) => normalizedContent.includes(normalizeText(keyword)));
}

export function isImageAttachment(attachment) {
  return attachment.contentType?.toLowerCase().startsWith('image/') ||
    /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|heif)$/i.test(attachment.name ?? '');
}
