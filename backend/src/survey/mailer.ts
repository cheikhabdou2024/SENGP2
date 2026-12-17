import tls from 'tls';
import { log } from './log';

/**
 * Envoi d'e-mails (phase 5), sans dépendance externe (l'image Survey n'embarque ni nodemailer ni aws-sdk).
 *  - SURVEY_MAIL_TRANSPORT=smtp : SMTP sur TLS implicite (port 465), certificat vérifié, identifiants dans SURVEY_SMTP_URL (smtps://utilisateur:motdepasse@hôte:465), adresse d'expédition SURVEY_MAIL_FROM ;
 *  - SURVEY_MAIL_TRANSPORT=memory : boîte d'envoi en mémoire (tests) ;
 *  - absent ou « off » : aucun envoi (le lien doit alors être transmis autrement, ou la fonction reste désactivée).
 * Jamais d'adresse ni de contenu dans les journaux : seulement le résultat.
 */
export interface Mail { to: string; subject: string; text: string }
export interface MailResult { sent: boolean; transport: 'smtp' | 'memory' | 'off' }

export const memoryOutbox: Mail[] = [];
export const DEFAULT_FROM = 'no-reply@sengp.co';

export const mailTransport = (env: NodeJS.ProcessEnv = process.env): 'smtp' | 'memory' | 'off' => {
  const t = (env.SURVEY_MAIL_TRANSPORT || '').trim().toLowerCase();
  return t === 'smtp' || t === 'memory' ? t : 'off';
};

const ADDRESS = /^[^\s<>"\\,;:\r\n]{1,64}@[A-Za-z0-9.-]{1,190}$/;
export const isMailAddress = (a: string): boolean => typeof a === 'string' && a.length <= 254 && ADDRESS.test(a);

/** Message RFC 5322 : en-têtes contrôlés (aucun saut de ligne injecté), corps en UTF-8 encodé base64. */
export function buildMessage(from: string, m: Mail): string {
  if (!isMailAddress(from) || !isMailAddress(m.to) || /[\r\n]/.test(m.subject)) throw new Error('invalid mail header');
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
  return [
    `From: SEN GP Enquête <${from}>`, `To: <${m.to}>`, `Subject: =?UTF-8?B?${Buffer.from(m.subject, 'utf8').toString('base64')}?=`,
    `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(m.text),
  ].join('\r\n');
}

function smtpSend(urlRaw: string, from: string, m: Mail): Promise<void> {
  const u = new URL(urlRaw);
  if (u.protocol !== 'smtps:') throw new Error('SURVEY_SMTP_URL must use smtps://');
  const user = decodeURIComponent(u.username), pass = decodeURIComponent(u.password);
  const message = buildMessage(from, m);
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host: u.hostname, port: Number(u.port || 465), servername: u.hostname, rejectUnauthorized: true });
    sock.setTimeout(15000, () => { sock.destroy(); reject(new Error('smtp timeout')); });
    let buf = '';
    const waiters: Array<(code: number) => void> = [];
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      // Une réponse est complète quand sa dernière ligne est « NNN␠… ».
      for (;;) {
        const lines = buf.split('\r\n');
        const idx = lines.findIndex((l) => /^\d{3} /.test(l));
        if (idx < 0) break;
        const code = parseInt(lines[idx].slice(0, 3), 10);
        buf = lines.slice(idx + 1).join('\r\n');
        const w = waiters.shift();
        if (w) w(code);
      }
    });
    sock.on('error', reject);
    const expect = (ok: number[]) => new Promise<void>((res, rej) => { waiters.push((c) => (ok.includes(c) ? res() : rej(new Error(`smtp ${c}`)))); });
    const cmd = async (line: string, ok: number[]) => { const p = expect(ok); sock.write(line + '\r\n'); await p; };
    (async () => {
      await expect([220]);
      await cmd('EHLO survey.sengp.co', [250]);
      await cmd(`AUTH PLAIN ${Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64')}`, [235]);
      await cmd(`MAIL FROM:<${from}>`, [250]);
      await cmd(`RCPT TO:<${m.to}>`, [250, 251]);
      await cmd('DATA', [354]);
      const stuffed = message.replace(/^\./gm, '..');
      await cmd(`${stuffed}\r\n.`, [250]);
      await cmd('QUIT', [221]).catch(() => undefined);
      sock.end();
    })().then(resolve, reject);
  });
}

/** Ne lève jamais : un échec d'envoi ne doit pas bloquer l'action (le lien reste utilisable, l'administrateur peut renvoyer). */
export async function sendMail(m: Mail, env: NodeJS.ProcessEnv = process.env): Promise<MailResult> {
  const transport = mailTransport(env);
  if (transport === 'off') return { sent: false, transport };
  if (transport === 'memory') { memoryOutbox.push(m); return { sent: true, transport }; }
  try {
    const url = env.SURVEY_SMTP_URL;
    if (!url) throw new Error('SURVEY_SMTP_URL is not set');
    await smtpSend(url, env.SURVEY_MAIL_FROM || DEFAULT_FROM, m);
    log.info({ event: 'mail_sent' });
    return { sent: true, transport };
  } catch {
    log.error({ event: 'mail_failed', error_category: 'internal' });
    return { sent: false, transport };
  }
}
