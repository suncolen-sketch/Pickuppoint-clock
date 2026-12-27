const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { LINES, lineTitle } = require("./lines");
const persist = require("./persist");

const SESSION_MS = 12 * 60 * 60 * 1000;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

/**
 * One login per physical shop among lines that already accept clock-in (group === "active").
 * Assumption: W32 士多 and W32 自提 are the same place (慈雲山毓華里), so one shop phone
 * gets one login that can clock both W32 lines. They stay separate lines.
 * Paused lines and lines with unknown hours do not accept clock-in, so they get no login.
 */
function shopAccounts() {
  const active = LINES.filter((line) => line.group === "active");
  const accounts = [];
  let w32 = null;
  for (const line of active) {
    if (line.id === "w32-store" || line.id === "w32-pickup") {
      if (!w32) {
        w32 = {
          id: "w32",
          username: "shop-w32",
          label: "W32 慈雲山毓華里（士多＋自提）",
          lineIds: [],
          assumption: "假設同一間舖、同一部舖頭電話，一個登入可以打 W32 士多同 W32 自提兩條線。",
        };
        accounts.push(w32);
      }
      w32.lineIds.push(line.id);
      continue;
    }
    accounts.push({
      id: line.id,
      username: `shop-${line.id}`,
      label: lineTitle(line),
      lineIds: [line.id],
    });
  }
  return accounts;
}

function skippedLines() {
  return LINES.filter((line) => line.group !== "active").map((line) => ({
    id: line.id,
    title: lineTitle(line),
    group: line.group,
    reason: line.group === "paused" ? "暫停跟，試用版唔收打卡，所以冇舖頭登入" : "時間未知，監察關閉，試用版唔當打卡線，所以冇舖頭登入",
  }));
}

function randomText(length) {
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i += 1) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(String(password), salt, 32).toString("hex");
  return { salt, hash };
}

function verifyPassword(password, record) {
  if (!record || !record.salt || !record.hash) return false;
  const actual = crypto.scryptSync(String(password || ""), record.salt, 32);
  const expected = Buffer.from(record.hash, "hex");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function credentialsPath(dataDir, override) {
  if (override) return override;
  if (process.env.CREDENTIALS_FILE) return process.env.CREDENTIALS_FILE;
  const parent = path.resolve(dataDir, "..");
  if (path.basename(parent) === "self-pick-clock") {
    return path.resolve(parent, "..", "..", "login-credentials.txt");
  }
  return path.join(dataDir, "login-credentials.txt");
}

function writeCredentialsFile(file, plain) {
  const lines = [];
  lines.push("自提點打卡試用版 · 登入資料（只供 Sun 自己睇）");
  lines.push("唔好將呢個檔傳俾舖頭或者同事。未批准之前唔好公開連結。");
  lines.push("呢個檔唔喺程式 git 入面。");
  lines.push("");
  lines.push("舖頭登入：打開本機網址 / ，用下面帳號同密碼。");
  lines.push("每個舖頭登入只可以為自己嗰間舖打卡：上班影相、正式落班、提早交接、盤庫。");
  lines.push("");
  for (const shop of plain.shops) {
    lines.push(`${shop.label}`);
    lines.push(`  帳號：${shop.username}`);
    lines.push(`  密碼：${shop.password}`);
    lines.push(`  可打卡線：${shop.lineIds.join("、")}`);
    if (shop.assumption) lines.push(`  假設：${shop.assumption}`);
    lines.push("");
  }
  lines.push("老闆管理連結（只俾 Sun）：");
  lines.push(`  路徑：/manage/${plain.owner.pathSecret}`);
  lines.push("  本機例子：http://127.0.0.1:3780/manage/" + plain.owner.pathSecret);
  lines.push(`  老闆帳號：${plain.owner.username}`);
  lines.push(`  老闆密碼：${plain.owner.password}`);
  lines.push("  要同時有呢條路徑同老闆帳號密碼，先入到看板同設定。舖頭密碼入唔到。");
  lines.push("");
  lines.push("冇舖頭登入嘅線：");
  for (const row of plain.skipped) {
    lines.push(`  ${row.title}（${row.id}）：${row.reason}`);
  }
  lines.push("");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join("\n"), { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // best effort
  }
}

function publishedHost(options = {}) {
  if (options.authRequired) return true;
  return (process.env.CURSOR_APP_ID || "").trim() !== "" || process.env.AUTH_REQUIRED === "1";
}

function authJsonFrom(options = {}) {
  if (options.authJson) return String(options.authJson).trim();
  return (process.env.AUTH_JSON || "").trim();
}

function paktinPasswordFrom(options = {}) {
  if (options.paktinPassword) return String(options.paktinPassword).trim();
  if (options.baitianPassword) return String(options.baitianPassword).trim();
  return (process.env.SHOP_PAKTIN_PASSWORD || process.env.SHOP_BAITIAN_PASSWORD || "").trim();
}

function extraPaktinShop(options = {}) {
  const password = paktinPasswordFrom(options);
  if (!password) return null;
  const account = shopAccounts().find((row) => row.id === "paktin");
  if (!account) return null;
  return {
    id: account.id,
    username: account.username,
    label: account.label,
    lineIds: account.lineIds.slice(),
    assumption: account.assumption || null,
    ...hashPassword(password),
  };
}

function withExtraShops(stored, options = {}) {
  if (!stored || stored.locked) return stored;
  const extra = extraPaktinShop(options);
  if (!extra) return stored;
  const shops = Array.isArray(stored.shops) ? stored.shops.slice() : [];
  if (shops.some((shop) => shop.username === extra.username || shop.id === extra.id || shop.username === "shop-baitian" || shop.id === "baitian")) {
    return stored;
  }
  shops.push(extra);
  return { ...stored, shops };
}

function parseAuthJson(raw) {
  const parsed = JSON.parse(raw);
  if (!parsed || !Array.isArray(parsed.shops) || !parsed.owner) {
    throw new Error("AUTH_JSON is missing shop or owner logins");
  }
  return parsed;
}

function createAuth(dataDir, options = {}) {
  const file = path.join(dataDir, "auth.json");
  const credFile = credentialsPath(dataDir, options.credentialsFile);
  fs.mkdirSync(dataDir, { recursive: true });

  function generate() {
    if (publishedHost(options) || authJsonFrom(options)) {
      throw new Error("Refusing to generate replacement logins");
    }
    const shopsPlain = [];
    const shops = shopAccounts().map((account) => {
      const password = randomText(10);
      shopsPlain.push({ ...account, password });
      return {
        id: account.id,
        username: account.username,
        label: account.label,
        lineIds: account.lineIds,
        assumption: account.assumption || null,
        ...hashPassword(password),
      };
    });
    const ownerPassword = randomText(12);
    const pathSecret = randomText(24);
    const owner = {
      username: "sun-owner",
      pathSecret,
      ...hashPassword(ownerPassword),
    };
    const stored = { version: 1, shops, owner };
    fs.writeFileSync(file, JSON.stringify(stored, null, 2), { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // best effort
    }
    writeCredentialsFile(credFile, {
      shops: shopsPlain,
      owner: { username: owner.username, password: ownerPassword, pathSecret },
      skipped: skippedLines(),
    });
    return stored;
  }

  function load() {
    const fromEnv = authJsonFrom(options);
    if (fromEnv) return parseAuthJson(fromEnv);
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
    if (publishedHost(options)) {
      return { version: 1, shops: [], owner: { username: "", pathSecret: "", salt: "", hash: "" }, locked: true };
    }
    return generate();
  }

  let data = withExtraShops(load(), options);
  const loadedFromSecret = authJsonFrom(options) !== "";
  if (!loadedFromSecret && !publishedHost(options) && !fs.existsSync(credFile)) {
    // Hashes cannot be reversed. If the local review file is missing, rotate so Sun still has a readable copy.
    data = withExtraShops(generate(), options);
  }

  const sessions = new Map();

  function findShop(username) {
    const name = String(username || "").trim();
    return data.shops.find((shop) => shop.username === name) || null;
  }

  async function loginShop(username, password) {
    if (data.locked) return null;
    const shop = findShop(username);
    if (!shop || !verifyPassword(password, shop)) return null;
    return issue({
      role: "shop",
      accountId: shop.id,
      username: shop.username,
      label: shop.label,
      lineIds: shop.lineIds.slice(),
    });
  }

  async function loginOwner(username, password, pathSecret) {
    if (data.locked) return null;
    if (!safeEqual(pathSecret, data.owner.pathSecret)) return null;
    if (String(username || "").trim() !== data.owner.username) return null;
    if (!verifyPassword(password, data.owner)) return null;
    return issue({
      role: "owner",
      username: data.owner.username,
      label: "老闆",
      lineIds: null,
    });
  }

  function ownerPathOk(secret) {
    if (data.locked) return false;
    return safeEqual(secret, data.owner.pathSecret);
  }

  async function issue(session) {
    const token = crypto.randomBytes(24).toString("hex");
    const stored = { ...session, expires: Date.now() + SESSION_MS };
    sessions.set(token, stored);
    await persist.saveSession(token, stored, stored.expires);
    return token;
  }

  async function readSession(token) {
    if (!token) return null;
    let session = sessions.get(token);
    if (!session && persist.enabled()) {
      const row = await persist.loadSession(token);
      if (row) {
        session = row.payload;
        sessions.set(token, session);
      }
    }
    if (!session) return null;
    if (session.expires < Date.now()) {
      sessions.delete(token);
      await persist.deleteSession(token);
      return null;
    }
    return session;
  }

  async function logout(token) {
    if (!token) return;
    sessions.delete(token);
    await persist.deleteSession(token);
  }

  function publicSession(session) {
    if (!session) return { role: null };
    if (session.role === "owner") {
      return { role: "owner", username: session.username, label: session.label };
    }
    return {
      role: "shop",
      username: session.username,
      label: session.label,
      lineIds: (session.lineIds || []).slice(),
    };
  }

  return {
    file,
    credentialsFile: credFile,
    loginShop,
    loginOwner,
    ownerPathOk,
    readSession,
    logout,
    publicSession,
    shopCount: () => data.shops.length,
  };
}

function parseCookies(header) {
  const out = {};
  String(header || "")
    .split(";")
    .forEach((part) => {
      const index = part.indexOf("=");
      if (index < 0) return;
      const key = part.slice(0, index).trim();
      const value = part.slice(index + 1).trim();
      if (key) out[key] = decodeURIComponent(value);
    });
  return out;
}

module.exports = { createAuth, parseCookies, shopAccounts, skippedLines };
