"use strict";

const fs = require("node:fs");
const net = require("node:net");
const tls = require("node:tls");
const dns = require("node:dns");

const violationFile = process.env.PI_TEST_NET_VIOLATIONS;
function record(entry) {
  if (!violationFile) return;
  try {
    fs.appendFileSync(violationFile, `${JSON.stringify(entry)}\n`);
  } catch {
    // Recording failures are reported by the test through the readiness record.
  }
}
record({ armed: true, pid: process.pid });

function hostAllowed(host) {
  if (host === undefined || host === null || host === "") return true;
  const value = String(host).replace(/^\[|\]$/g, "").toLowerCase();
  return value === "127.0.0.1" || value === "::1" || value === "localhost";
}

function violation(destination) {
  record({ violation: String(destination), pid: process.pid });
  const error = new Error(`Blocked by test guard: network connection outside loopback (${destination}) is forbidden.`);
  error.code = "PI_TEST_NETWORK_BLOCKED";
  throw error;
}

function checkAddress(kind, host, port) {
  if (!hostAllowed(host)) violation(`${kind} ${host ?? "default"}:${port ?? "?"}`);
}

function parseConnectArguments(args) {
  let list = args;
  if (Array.isArray(list[0])) list = list[0];
  const first = list[0];
  if (first && typeof first === "object") {
    return { host: first.host, port: first.port, path: first.path };
  }
  if (typeof first === "string" && !/^\d+$/.test(first)) {
    return { host: undefined, port: undefined, path: first };
  }
  return { host: typeof list[1] === "string" ? list[1] : undefined, port: first, path: undefined };
}

function wrapConnect(original, kind) {
  return function (...args) {
    const address = parseConnectArguments(args);
    if (address.path !== undefined && address.path !== null) violation(`${kind} unix:${address.path}`);
    checkAddress(kind, address.host, address.port);
    return original.apply(this, args);
  };
}

net.Socket.prototype.connect = wrapConnect(net.Socket.prototype.connect, "tcp");
net.connect = wrapConnect(net.connect, "net.connect");
net.createConnection = net.connect;
tls.connect = wrapConnect(tls.connect, "tls.connect");

function wrapDns(original, name) {
  return function (hostname, ...rest) {
    if (!hostAllowed(hostname)) violation(`dns ${name} ${hostname}`);
    return original.call(this, hostname, ...rest);
  };
}
dns.lookup = wrapDns(dns.lookup, "lookup");
if (dns.promises?.lookup) dns.promises.lookup = wrapDns(dns.promises.lookup, "lookup");
for (const key of ["resolve", "resolve4", "resolve6", "resolveAny", "resolveCname", "resolveMx", "resolveTxt", "resolveSrv", "resolveNaptr", "resolvePtr", "resolveSoa", "reverse"]) {
  if (typeof dns[key] === "function") dns[key] = wrapDns(dns[key], key);
  if (dns.promises && typeof dns.promises[key] === "function") dns.promises[key] = wrapDns(dns.promises[key], `promises.${key}`);
}

const originalFetch = globalThis.fetch;
if (typeof originalFetch === "function") {
  globalThis.fetch = function (input, init) {
    let url;
    try {
      if (input instanceof URL) url = input;
      else if (typeof input === "string") url = new URL(input);
      else if (input && typeof input === "object" && typeof input.url === "string") url = new URL(input.url);
    } catch {
      url = undefined;
    }
    if (url && !hostAllowed(url.hostname)) violation(`fetch ${url.origin}`);
    return originalFetch(input, init);
  };
}
