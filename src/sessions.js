'use strict';
// Browser sessions: held in memory, optionally remembered on disk (encrypted, see store.js) so that a server
// restart does not log every device out.
const crypto = require('crypto');
const { ApiError } = require('./exness');
const { Hub } = require('./hub');
const store = require('./store');

const refused = (e) => e instanceof ApiError && (e.status === 401 || e.status === 403);

class Session {
  constructor(client, account, instruments, id) {
    this.id = id || crypto.randomBytes(32).toString('base64url');
    this.client = client;
    this.account = account;
    this.lastSeen = Date.now();
    /** @type {Set<import('ws').WebSocket>} this session's browser sockets */
    this.sockets = new Set();
    this.hub = Hub.for(client, instruments);
    this.hub.sessions.add(this);
  }

  /** @returns {Set<string>} */
  get instruments() {
    return this.hub.instruments;
  }

  touch() {
    this.lastSeen = Date.now();
  }

  close() {
    for (const c of this.sockets) {
      this.hub.dropClient(c);
      c.close(4001, 'logged out');
    }
    this.sockets.clear();
    this.hub.release(this);
  }
}

class Sessions {
  /**
   * @param {object} o
   * @param {(creds: object) => object} o.makeClient
   * @param {object|null} o.envCreds  credentials from .env; sessions using them store only { useEnv: true }
   * @param {string} o.epoch          mark of the current password (auth.sessionEpoch)
   * @param {number} o.idleMs         forget an in-memory session without open pages after this long
   * @param {number} o.rememberMs
   */
  constructor({ makeClient, envCreds, epoch, idleMs, rememberMs }) {
    Object.assign(this, { makeClient, envCreds, epoch, rememberMs });
    /** @type {Map<string, Session>} */
    this.live = new Map();
    /** @type {Map<string, Promise<Session|null>>} */
    this.restoring = new Map();
    setInterval(() => {
      for (const s of this.live.values()) if (!s.sockets.size && Date.now() - s.lastSeen > idleMs) this.end(s);
    }, 60e3).unref();
  }

  async open(creds, id) {
    const client = this.makeClient(creds.useEnv ? this.envCreds : creds);
    try {
      await client.discover();
      // account() proves these credentials before the session may join the account's shared Hub
      const [account, list] = await Promise.all([client.account(), client.instruments(true), client.loadLimits()]);
      const s = new Session(client, account, (list && list.instruments) || [], id);
      this.live.set(s.id, s);
      return s;
    } catch (e) {
      if (!(e instanceof ApiError)) client.forgetAccessPoint();
      throw e;
    }
  }

  remember(s, creds) {
    store.save(s.id, { ...creds, epoch: this.epoch }, this.rememberMs);
  }

  /**
   * The session for a cookie value; null when it has to log in again. Restores a remembered one after a restart
   * or idle eviction, and throws (status 503) when only Exness being unreachable stands in the way.
   */
  async get(id) {
    if (!id) return null;
    const live = this.live.get(id);
    if (live) return live;
    if (!this.restoring.has(id)) this.restoring.set(id, this.restore(id).finally(() => this.restoring.delete(id)));
    return this.restoring.get(id);
  }

  async restore(id) {
    const saved = store.load(id);
    if (!saved) return null;
    const { epoch, ...creds } = saved;
    if (epoch !== this.epoch || (creds.useEnv && !this.envCreds)) {
      store.remove(id);
      return null;
    }
    try {
      const s = await this.open(creds, id);
      if (store.load(id)) return s;
      this.end(s); // logged out everywhere in the meantime
      return null;
    } catch (e) {
      console.error('restore session failed:', e.message);
      if (refused(e)) {
        store.remove(id);
        return null;
      }
      throw Object.assign(new Error(`Chưa kết nối được Exness: ${e.message}`), { status: 503 });
    }
  }

  /** @param {boolean} [forget] also drop it from disk */
  end(s, forget = false) {
    this.live.delete(s.id);
    s.close();
    if (forget) store.remove(s.id);
  }

  endAll() {
    store.clear();
    for (const s of [...this.live.values()]) this.end(s);
  }
}

module.exports = { Sessions, refused };
