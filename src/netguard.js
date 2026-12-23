'use strict';
// SSRF guard for Exness hosts typed into the login form: https on port 443 only, a host name (no IP literal),
// and the name must resolve to a public address. The address is checked by the `lookup` hook at connect time,
// so REST and WebSocket are covered alike and a DNS answer that changes later cannot slip through.
const dns = require('dns');
const net = require('net');

const internal = new net.BlockList();
for (const [addr, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) internal.addSubnet(addr, bits, 'ipv4');
for (const [addr, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) internal.addSubnet(addr, bits, 'ipv6');
// 198.18.0.0/15 is left out on purpose: fake-IP DNS proxies (Clash, Surge) answer every name with it.

const isInternal = (address) => internal.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');

/** Same contract as dns.lookup, but fails when any answer is an internal address. */
function publicLookup(hostname, options, cb) {
  dns.lookup(hostname, { ...options, all: true }, (err, list) => {
    if (err) return cb(err);
    const bad = list.find((a) => isInternal(a.address));
    if (bad) return cb(Object.assign(new Error(`${hostname} trỏ về địa chỉ nội bộ ${bad.address}`), { code: 'EINTERNAL' }));
    if (options && options.all) return cb(null, list);
    return cb(null, list[0].address, list[0].family);
  });
}

/** Throws unless `origin` (an https origin) is a plain host name on port 443, optionally under one of `suffixes`. */
function assertPublicHost(origin, label, suffixes = []) {
  const u = new URL(origin);
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (u.port) throw new Error(`${label} chỉ được dùng cổng 443`);
  if (net.isIP(host)) throw new Error(`${label} phải là tên miền, không nhận địa chỉ IP`);
  if (suffixes.length && !suffixes.some((s) => host === s || host.endsWith(`.${s}`))) {
    throw new Error(`${label} phải thuộc: ${suffixes.join(', ')}`);
  }
}

module.exports = { publicLookup, assertPublicHost, isInternal };
