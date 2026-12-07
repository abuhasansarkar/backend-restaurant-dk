import { SMS_MAX_CHARS, type NotificationChannel } from '../config/notifications.js';
import type { TemplateDef, TemplateText } from '../views/notifications/templates.js';

/*
 * Template rendering (F18 §6): plain `{{variable}}` substitution, nothing else: no helpers, no
 * code. Email HTML escapes every value. A template may only use the variables it declares.
 */

const VARIABLE = /\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g;

export function templateVariables(text: string): string[] {
  return [...new Set([...text.matchAll(VARIABLE)].map((m) => m[1]!))];
}

export function renderText(text: string, vars: Readonly<Record<string, string>>): string {
  return text.replace(VARIABLE, (_, name: string) => vars[name] ?? '');
}

export function renderTemplate(t: TemplateText, vars: Readonly<Record<string, string>>) {
  return {
    subject: t.subject !== undefined ? renderText(t.subject, vars) : undefined,
    body: renderText(t.body, vars),
  };
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The plain-text email with the legal footer (company, CVR, address: F18 checklist). */
export function emailText(body: string, footer: readonly string[]): string {
  return `${body}\n\n—\n${footer.join('\n')}`;
}

/** A simple, accessible HTML version: escaped text, clickable https links, the legal footer. */
export function emailHtml(subject: string, body: string, footer: readonly string[]): string {
  const paragraphs = body
    .split(/\n{2,}/)
    .map((p) =>
      escapeHtml(p)
        .replace(/https:\/\/[^\s<]+/g, (url) => `<a href="${url}">${url}</a>`)
        .replace(/\n/g, '<br>'),
    )
    .map((p) => `<p style="margin:0 0 16px">${p}</p>`)
    .join('\n');
  return `<!doctype html>
<html lang="da"><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1a1a1a;line-height:1.5;max-width:560px;margin:0 auto;padding:24px">
${paragraphs}
<hr style="border:none;border-top:1px solid #ddd;margin:24px 0">
<p style="font-size:12px;color:#666;margin:0">${footer.map(escapeHtml).join('<br>')}</p>
</body></html>`;
}

// ---------- SMS length (GSM-7: æøå are single characters; €[]{}|^~\ count twice) ----------

const GSM7_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM7_EXTENDED = '^{}\\[~]|€';

/** Characters as the network counts them; `unicode` = not GSM-7 (70 per segment instead). */
export function smsLength(text: string): { chars: number; unicode: boolean } {
  let chars = 0;
  for (const ch of text) {
    if (GSM7_BASIC.includes(ch)) chars += 1;
    else if (GSM7_EXTENDED.includes(ch)) chars += 2;
    else return { chars: [...text].length, unicode: true };
  }
  return { chars, unicode: false };
}

/**
 * Save-time checks for an admin edit: only declared variables; a title where the channel shows
 * one; SMS length with the sample values (a warning above one segment, an error above three).
 */
export function validateTemplateText(
  def: TemplateDef,
  channel: NotificationChannel,
  text: TemplateText,
): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const declared = new Set(def.variables);
  const used = templateVariables(`${text.subject ?? ''}\n${text.body}`);
  const unknown = used.filter((v) => !declared.has(v));
  if (unknown.length) errors.push(`Unknown variables: ${unknown.join(', ')}`);
  if (!text.body.trim()) errors.push('The text is empty');
  if (channel !== 'sms' && !text.subject?.trim()) errors.push('A subject (title) is required');
  if (channel === 'sms') {
    if (text.subject) errors.push('SMS has no subject');
    const { chars, unicode } = smsLength(renderText(text.body, def.sample));
    const segment = unicode ? 70 : SMS_MAX_CHARS;
    if (unicode)
      warnings.push('Characters outside GSM-7: the SMS is sent as Unicode (70 per part)');
    if (chars > segment * 3) errors.push(`Too long: ${chars} characters with the sample values`);
    else if (chars > segment) warnings.push(`${chars} characters: sent as more than one SMS`);
  }
  return { errors, warnings };
}
