'use strict';
// Persistent "remember me" sessions. Credentials are encrypted with AES-256-GCM using
// SESSION_SECRET (or an auto-generated key in data/.secret) and stored in data/sessions.json.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = path.join(__dirname, '..', 'data');
const FILE = path.join(DIR, 'sessions.json');
const SECRET_FILE = path.join(DIR, '.secret');

function ensureDir() {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
}

function key() {
  if (process.env.SESSION_SECRET) return crypto.createHash('sha256').update(process.env.SESSION_SECRET).digest();
  ensureDir();
  if (!fs.existsSync(SECRET_FILE)) fs.writeFileSync(SECRET_FILE, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return Buffer.from(fs.readFileSync(SECRET_FILE, 'utf8').trim(), 'hex');
}

function encrypt(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
}

function decrypt(s) {
  const [iv, tag, data] = s.split('.').map((x) => Buffer.from(x, 'base64url'));
  const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(data), d.final()]).toString('utf8'));
}

// session ids are stored hashed so the file alone can't be used as a cookie
const hashId = (id) => crypto.createHash('sha256').update(id).digest('base64url');

function readAll() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeAll(all) {
  ensureDir();
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}

function save(id, creds, ttlMs) {
  const all = readAll();
  const now = Date.now();
  for (const [k, v] of Object.entries(all)) if (v.exp < now) delete all[k];
  all[hashId(id)] = { exp: now + ttlMs, data: encrypt(creds) };
  writeAll(all);
}

function load(id) {
  const all = readAll();
  const e = all[hashId(id)];
  if (!e || e.exp < Date.now()) return null;
  try {
    return decrypt(e.data);
  } catch {
    return null;
  }
}

function remove(id) {
  const all = readAll();
  if (all[hashId(id)]) {
    delete all[hashId(id)];
    writeAll(all);
  }
}

module.exports = { save, load, remove };
