// Sends due calendar reminders as web push notifications.
// Runs every 15 minutes from GitHub Actions. Needs one secret: FIREBASE_SERVICE_ACCOUNT (JSON key).
// On its first run it creates the push key pair and keeps it in Firestore at config/push,
// where the app reads the public half.
import admin from 'firebase-admin';
import webpush from 'web-push';

const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}');
if (!sa.project_id) { console.log('FIREBASE_SERVICE_ACCOUNT is not set; nothing to do.'); process.exit(0); }
admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
const pushRef = db.doc('config/push');
let pushKeys = await pushRef.get();
if (!pushKeys.exists) {
  const k = webpush.generateVAPIDKeys();
  await pushRef.create({ publicKey: k.publicKey, privateKey: k.privateKey, createdAt: Date.now() }).catch(() => {});
  pushKeys = await pushRef.get();
  console.log('Created push keys.');
}
webpush.setVapidDetails('mailto:calendar@example.invalid', pushKeys.get('publicKey'), pushKeys.get('privateKey'));

// GitHub runs the "every 15 minutes" schedule late, often 1.5–2.5 hours apart, so look back far enough
// not to miss anything that fell due between runs. sentAlerts keeps each alert from going out twice.
const WINDOW_MIN = 6 * 60;
const SHIFTS = { morning: ['08:30', '12:00', 'เวรเช้า'], afternoon: ['12:30', '16:00', 'เวรบ่าย'], evening: ['16:30', '19:30', 'เวรเย็น'] };

// ---- dates in Bangkok time (UTC+7, no daylight saving) ----
const pad = (n) => String(n).padStart(2, '0');
const parse = (s) => { const [y, m, d] = s.split('-').map(Number); return { y, m, d }; };
const dayNum = (s) => { const p = parse(s); return Math.round(Date.UTC(p.y, p.m - 1, p.d) / 86400000); };
const dim = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const dow = (s) => { const p = parse(s); return new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay(); };
const fromNum = (n) => { const d = new Date(n * 86400000); return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()); };
const bkkMs = (date, time) => { const p = parse(date); const [h, mi] = (time || '09:00').split(':').map(Number); return Date.UTC(p.y, p.m - 1, p.d, h - 7, mi); };
const nthOf = (s) => { const n = Math.ceil(parse(s).d / 7); return n >= 5 ? -1 : n; };

// ---- recurrence (same rules as the app) ----
function baseOccurs(ev, d) {
  if (!ev.date || d < ev.date) return false;
  const r = ev.repeat || { freq: 'none' };
  if (r.until && d > r.until) return false;
  const x = (ev.ex || {})[d]; if (x && x.skip) return false;
  return occIndex(ev, d) >= 0;
}
// repeat.n = every how many days/weeks/months; repeat.count = stop after this many times.
const intervalOf = (r) => Math.max(1, Math.round(Number(r.n)) || (r.freq === 'everyN' ? 5 : 1));
function occIndex(ev, d) {
  if (!ev.date || d < ev.date) return -1;
  const r = ev.repeat || { freq: 'none' }, iv = intervalOf(r);
  const diff = dayNum(d) - dayNum(ev.date), a = parse(ev.date), b = parse(d), md = (b.y - a.y) * 12 + b.m - a.m;
  let i;
  switch (r.freq) {
    case 'daily': case 'everyN': i = diff % iv ? -1 : diff / iv; break;
    case 'weekly': i = diff % (7 * iv) ? -1 : diff / (7 * iv); break;
    case 'course': { // dates are added one at a time; number by current date, leave out cancelled ones
      const ex = ev.ex || {};
      const list = [...new Set([ev.date].concat(r.dates || []))].filter(Boolean)
        .filter((k) => !(ex[k] && ex[k].skip && !ex[k].movedTo))
        .map((k) => [k, (ex[k] && ex[k].movedTo) || k]).sort((p, q) => (p[1] < q[1] ? -1 : p[1] > q[1] ? 1 : 0));
      i = list.findIndex((o) => o[0] === d); break;
    }
    case 'monthly': i = b.d === Math.min(a.d, dim(b.y, b.m)) && md % iv === 0 ? md / iv : -1; break;
    case 'nthWeekday': {
      if (dow(d) !== dow(ev.date) || md % iv) { i = -1; break; }
      const n = nthOf(ev.date); i = (n === -1 ? b.d + 7 > dim(b.y, b.m) : Math.ceil(b.d / 7) === n) ? md / iv : -1; break;
    }
    default: i = diff === 0 ? 0 : -1;
  }
  if (i >= 0 && r.count && i >= r.count) return -1;
  return i;
}
function occKey(ev, d) {
  const ex = ev.ex || {};
  for (const k in ex) { if (ex[k] && ex[k].movedTo === d) return k; }
  return baseOccurs(ev, d) ? d : false;
}
const ownerOf = (ev) => (ev.kind === 'photo' || ev.kind === 'assist') ? 'partner' : ev.kind === 'reminder' ? (ev.owner || 'me') : 'me';
const baht = (n) => (Number(n) || 0).toLocaleString('en-US');

// When to alert for one occurrence, and what to say.
function alertFor(ev, d, x, names) {
  const who = x.swapTo || ev.person || names.meName;
  if (ev.kind === 'shift') {
    const [st, en, label] = SHIFTS[ev.shift] || SHIFTS.morning;
    return { at: bkkMs(d, st) - 60 * 60000, title: label + ' ' + st.replace(':', '.') + '–' + en.replace(':', '.'), body: 'อีก 1 ชั่วโมง · ผู้อยู่เวร: ' + who + (x.swapTo ? ' (สลับเวร)' : '') };
  }
  if (ev.kind === 'oncall') {
    return { at: bkkMs(fromNum(dayNum(d) - 1), '20:00'), title: 'พรุ่งนี้มีเวรออนคอล', body: 'ผู้อยู่เวร: ' + who + (x.swapTo ? ' (สลับเวร)' : '') };
  }
  if (ev.kind === 'photo' || ev.kind === 'assist') {
    const t = ev.time || '09:00';
    return { at: bkkMs(d, t) - 60 * 60000, title: (ev.kind === 'photo' ? 'งานถ่ายภาพ: ' : 'งานผู้ช่วย: ') + (ev.title || ''), body: 'เริ่ม ' + t.replace(':', '.') + (ev.place ? ' · ' + ev.place : '') + ' · ฿' + baht(ev.price) + (ev.paid ? ' (โอนแล้ว)' : ' (รอโอน)') };
  }
  const t = ev.time || '09:00';
  return { at: bkkMs(d, t), title: ev.title || 'แจ้งเตือน', body: t.replace(':', '.') + (ev.note ? ' · ' + ev.note : '') };
}

// One-time move of the entries from the first version of the calendar.
const seedRef = db.doc('config/seed');
if (!(await seedRef.get()).exists) {
  const empty = (await db.collection('events').limit(1).get()).empty;
  if (empty) {
    await db.collection('events').doc('mx0zcz0lya23px').set({ kind: 'oncall', date: '2026-11-28', person: 'Tatoey:)', repeat: { freq: 'everyN', n: 5 }, ex: {}, note: '', createdAt: 1795904819013, updatedAt: 1795904819013 });
    console.log('Copied entries from the first version.');
  }
  await seedRef.set({ doneAt: Date.now() });
}

const now = Date.now();
const todayNum = dayNum(new Date(now + 7 * 3600000).toISOString().slice(0, 10));
const [evSnap, subSnap, setSnap] = await Promise.all([db.collection('events').get(), db.collection('pushSubs').get(), db.doc('settings/main').get()]);
const names = Object.assign({ meName: 'Tatoey:)', partnerName: 'Armkung' }, setSnap.exists ? setSnap.data() : {});
const subs = subSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
if (!subs.length) { console.log('No devices have turned on notifications.'); process.exit(0); }

let sent = 0;
for (const doc of evSnap.docs) {
  const ev = doc.data();
  for (let n = todayNum - 1; n <= todayNum + 1; n++) {
    const d = fromNum(n);
    const k = occKey(ev, d); if (k === false) continue;
    const x = (ev.ex || {})[k] || {};
    if (x.done) continue;
    const a = alertFor(ev, d, x, names);
    if (a.at > now || a.at < now - WINDOW_MIN * 60000) continue;
    if (now - a.at > 30 * 60000) a.body += ' (แจ้งช้ากว่ากำหนด)';
    const key = doc.id + '_' + d;
    const mark = db.collection('sentAlerts').doc(key);
    const created = await mark.create({ at: a.at, sentAt: now }).then(() => true, () => false); // false = already sent
    if (!created) continue;
    const owner = ownerOf(ev);
    const targets = subs.filter((s) => s.scope === 'all' || s.role === owner);
    for (const s of targets) {
      try {
        await webpush.sendNotification(s.sub, JSON.stringify({ title: a.title, body: a.body, tag: key, url: './' }), { TTL: 3600, urgency: 'high' });
        sent++;
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) { await db.collection('pushSubs').doc(s.id).delete(); console.log('Removed expired device', s.id); }
        else console.log('Push failed', s.id, err.statusCode || err.message);
      }
    }
  }
}
// Keep the sent log small: drop entries older than 3 days.
const old = await db.collection('sentAlerts').where('sentAt', '<', now - 3 * 86400000).get();
await Promise.all(old.docs.map((d) => d.ref.delete()));
console.log('Sent ' + sent + ' notification(s).');
