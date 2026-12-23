'use strict';
// Persistent "remember me" sessions. Credentials are encrypted with AES-256-GCM using
// SESSION_SECRET (or an auto-generated key in data/.secret) and stored in data/sessions.json.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DIR, 'sessions.json');
const SECRET_FILE = path.join(DIR, '.secret');
let secret = null; // both files are read once, then served from memory
let sessions = null;

function ensureDir() {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
}

function key() {
  if (secret) return secret;
  if (process.env.SESSION_SECRET) secret = crypto.createHash('sha256').update(process.env.SESSION_SECRET).digest();
  else {
    ensureDir();
    if (!fs.existsSync(SECRET_FILE)) fs.writeFileSync(SECRET_FILE, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    secret = Buffer.from(fs.readFileSync(SECRET_FILE, 'utf8').trim(), 'hex');
  }
  return secret;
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

function all() {
  if (sessions) return sessions;
  try {
    sessions = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {};
  } catch {
    sessions = {};
  }
  return sessions;
}

function write(next) {
  ensureDir();
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
  sessions = next;
}

function save(id, creds, ttlMs) {
  const now = Date.now();
  const next = Object.fromEntries(Object.entries(all()).filter(([, v]) => v.exp >= now));
  next[hashId(id)] = { exp: now + ttlMs, data: encrypt(creds) };
  write(next);
}

function load(id) {
  const e = all()[hashId(id)];
  if (!e || e.exp < Date.now()) return null;
  try {
    return decrypt(e.data);
  } catch {
    return null;
  }
}

function remove(id) {
  const { [hashId(id)]: gone, ...rest } = all();
  if (gone) write(rest);
}

function clear() {
  if (Object.keys(all()).length) write({});
}

module.exports = { key, save, load, remove, clear };
