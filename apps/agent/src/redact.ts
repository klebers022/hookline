// Hides credentials and personal data in text that leaves the cluster.
// Hookline does not log its keys; this is for the day something does.
const RULES: [RegExp, string][] = [
  [/\bhk_[\w-]+/g, 'hk_***'],
  [/\bwhsec_[\w+/=-]+/g, 'whsec_***'],
  [/\bsk-ant-[\w-]+/g, 'sk-ant-***'],
  [/\b(Bearer|Basic)\s+[\w.~+/=-]{16,}/gi, '$1 ***'],
  // The user and password of a URL, and its query string: customers put
  // tokens in the URLs of their endpoints.
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@"']+@/gi, '$1***@'],
  [/(\bhttps?:\/\/[^\s?"'<>\\]+)\?[^\s"'<>\\]*/gi, '$1?***'],
  [/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '***@***'],
];

export function redact(text: string): string {
  return RULES.reduce(
    (result, [pattern, replacement]) => result.replace(pattern, replacement),
    text,
  );
}

export function truncate(text: string, max: number): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}\n[cut: ${text.length - max} more characters]`;
}
