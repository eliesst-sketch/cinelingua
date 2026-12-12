/**
 * Données de démonstration : crée 8 candidatures validées et des votes,
 * pour voir la page du votant vivante avant le vrai lancement.
 *   node backend/seed.mjs
 */
const BASE = 'http://127.0.0.1:3000';
const ADMIN = process.env.MODERATION_TOKEN || 'dev-token';
const people = [
  ['nour','Léa M.','fr',3.4],['nour','Amina K.','ar',3.2],['nour','Sofia R.','es',3.6],
  ['sami','Karim B.','ar',3.1],['sami','Tom V.','fr',3.7],
  ['idriss','Hugo P.','fr',3.9],['idriss','Elena D.','de',3.6],
  ['yaya','Yuki T.','ja',4.1],['yaya','Fatou S.','fr',4.0]
];
const audio = Buffer.alloc(14000, 3).toString('base64');
const post = (p, b, h = {}) => fetch(BASE + p, { method:'POST', headers:{'content-type':'application/json', ...h}, body: JSON.stringify(b) }).then(r => r.json());

const ids = [];
for (const [roleKey, displayName, lang, duration] of people) {
  const r = await post('/api/entry', { roleKey, displayName, lang, duration, consent: true, audio });
  if (r.id) { ids.push(r.id); await post('/api/admin/moderate', { entryId: r.id, action:'approve' }, { 'x-admin-token': ADMIN }); }
}
// quelques votes répartis (chaque appel = un appareil différent côté test)
for (const id of ids) {
  const n = 3 + Math.floor(Math.random() * 9);
  for (let i = 0; i < n; i++) {
    await fetch(BASE + '/api/vote', { method:'POST', headers:{'content-type':'application/json', 'x-forwarded-for': '10.0.0.' + i + '-' + id },
      body: JSON.stringify({ entryId: id }) });
  }
}
await post('/api/waitlist', { email: 'demo1@exemple.fr', source: 'voter' });
await post('/api/waitlist', { email: 'demo2@exemple.fr', source: 'casting' });
const s = await fetch(BASE + '/api/stats').then(r => r.json());
console.log('seed ok →', JSON.stringify(s));
