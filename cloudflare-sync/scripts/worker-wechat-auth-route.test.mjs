// 真实 Worker 构建产物验证两条微信身份链：
// 小程序 openid 升级 unionid；移动 App 登录/关联只认 unionid，绝不静默合并冲突账号。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const outdir = mkdtempSync(join(tmpdir(), "shushugo-worker-wechat-auth-"));
const wrangler = join(root, "node_modules", ".bin", "wrangler");
const built = spawnSync(wrangler, ["deploy", "--dry-run", "--outdir", outdir], { cwd: root, encoding: "utf8" });
if (built.status !== 0) throw new Error(`${built.stdout}\n${built.stderr}`);

const futureDate = "2099-01-01T00:00:00.000Z";
const tokenHash = (token) => createHash("sha256").update(token).digest("base64url");

class FakeStatement {
  constructor(db, sql) { this.db = db; this.sql = sql.replace(/\s+/g, " ").trim(); this.params = []; }
  bind(...params) { this.params = params; return this; }

  async first() {
    if (this.sql.startsWith("INSERT INTO auth_rate_limits")) return { request_count: 1 };
    if (this.sql.includes("FROM sessions")) {
      const userId = this.db.sessions.get(this.params[0]);
      return userId ? { user_id: userId, expires_at: futureDate } : null;
    }
    if (this.sql.includes("FROM entitlements")) return null;
    if (this.sql.includes("FROM users WHERE id = ?")) return this.db.users.get(this.params[0]) ?? null;
    if (this.sql.includes("FROM users WHERE email = ?")) return [...this.db.users.values()].find(user => user.email === this.params[0]) ?? null;
    if (this.sql.includes("FROM auth_email_tokens")) return this.db.emailTokens.get(this.params[0]) ?? null;
    if (this.sql.includes("FROM auth_identities") && this.sql.includes("provider = 'apple'")) return this.db.identities.get(`apple:${this.params[0]}`) ?? null;
    return null;
  }

  async all() {
    if (this.sql.includes("FROM auth_identities") && this.sql.includes("provider_subject IN")) {
      const identities = this.params.map((subject) => this.db.identities.get(subject)).filter(Boolean);
      if (!this.sql.includes("LEFT JOIN users u")) return { results: identities };
      return { results: identities.map((identity) => {
        const user = this.db.users.get(identity.user_id);
        return {
          ...identity,
          account_id: user?.id ?? null,
          account_email: user?.email ?? null,
          account_password_hash: user?.password_hash ?? null,
          account_password_salt: user?.password_salt ?? null,
          account_display_name: user?.display_name ?? null,
          account_email_verified_at: user?.email_verified_at ?? null
        };
      }) };
    }
    if (this.sql.startsWith("SELECT DISTINCT provider FROM auth_identities")) {
      const providers = new Set([...this.db.identities.values()]
        .filter((identity) => identity.user_id === this.params[0])
        .map((identity) => identity.provider));
      return { results: [...providers].sort().map((provider) => ({ provider })) };
    }
    if (this.sql.includes("FROM entitlements")) return { results: [] };
    return { results: [] };
  }

  async execute() {
    if (/^SELECT\b/i.test(this.sql)) return { success: true, ...(await this.all()) };
    return this.run();
  }

  async run() {
    if (this.sql.startsWith("INSERT INTO users")) {
      const columns = this.sql.match(/^INSERT INTO users \((.*?)\)/)[1].split(",").map(column => column.trim());
      const user = Object.fromEntries(columns.map((column, index) => [column, this.params[index]]));
      this.db.users.set(user.id, user);
    } else if (this.sql.startsWith("UPDATE users SET last_login") && this.sql.includes("privacy_version = ?")) {
      const [last_login, email_verified_at, terms_version, privacy_version, consented_at, id] = this.params;
      Object.assign(this.db.users.get(id), { last_login, email_verified_at, terms_version, privacy_version, consented_at });
    } else if (this.sql.includes("INSERT") && this.sql.includes("INTO auth_identities")) {
      const [provider_subject, user_id, email] = this.params;
      const provider = this.sql.match(/VALUES \('(\w+)'/)[1];
      const key = provider === "wechat" ? provider_subject : `${provider}:${provider_subject}`;
      if (!this.db.identities.has(key)) {
        this.db.identities.set(key, { provider, provider_subject, user_id, email });
      }
    } else if (this.sql.startsWith("INSERT INTO sessions")) {
      this.db.sessions.set(this.params[0], this.params[1]);
    }
    return { success: true, meta: { changes: 1 } };
  }
}

class FakeD1 {
  constructor() {
    this.users = new Map();
    this.identities = new Map();
    this.sessions = new Map();
    this.emailTokens = new Map();
  }
  addUser(id, email, subjects = []) {
    this.users.set(id, { id, email, password_hash: "hash", password_salt: "salt", display_name: id, email_verified_at: futureDate });
    for (const subject of subjects) this.identities.set(subject, { provider: "wechat", provider_subject: subject, user_id: id, email });
  }
  prepare(sql) { return new FakeStatement(this, sql); }
  async batch(statements) { return Promise.all(statements.map((statement) => statement.execute())); }
}

const db = new FakeD1();
db.addUser("existing", "existing@example.com");
db.identities.set("email:existing@example.com", {
  provider: "email",
  provider_subject: "existing@example.com",
  user_id: "existing",
  email: "existing@example.com"
});
db.sessions.set(tokenHash("existing-token"), "existing");
db.addUser("other", "other@example.com");
db.sessions.set(tokenHash("other-token"), "other");
db.addUser("legacy-mini", "legacy@wechat.invalid", ["openid:mini-old"]);
db.addUser("conflict-a", "a@wechat.invalid", ["unionid:union-conflict"]);
db.addUser("conflict-b", "b@wechat.invalid", ["mobile-openid:mobile-conflict"]);

const kv = new Map();
const env = {
  DB: db,
  SYNC_DATA: {
    get: async (key) => kv.get(key) ?? null,
    put: async (key, value) => { kv.set(key, value); },
    delete: async (key) => { kv.delete(key); }
  },
  SYNC_BUCKET: { delete: async () => undefined },
  WECHAT_APP_ID: "mini-id",
  WECHAT_APP_SECRET: "mini-secret",
  WECHAT_MOBILE_APP_ID: "mobile-id",
  WECHAT_MOBILE_APP_SECRET: "mobile-secret"
};

const originalFetch = globalThis.fetch;
// 用本地密钥走真实签名校验；不请求 Apple / 微信，也不跳过身份校验。
const applePair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const appleKey = { ...await crypto.subtle.exportKey("jwk", applePair.publicKey), kid: "consent-test", alg: "RS256" };
const appleToken = async subject => {
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const data = `${encode({ alg: "RS256", kid: appleKey.kid })}.${encode({ sub: subject, iss: "https://appleid.apple.com",
    aud: "consent-test", exp: Math.floor(Date.now() / 1000) + 600, email: `${subject}@example.com`, email_verified: true,
    jti: crypto.randomUUID() })}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", applePair.privateKey, Buffer.from(data));
  return `${data}.${Buffer.from(signature).toString("base64url")}`;
};
env.APPLE_SIGN_IN_CLIENT_ID = "consent-test";
globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  if (url.href === "https://appleid.apple.com/auth/keys") return Response.json({ keys: [appleKey] });
  if (url.pathname.endsWith("/sns/jscode2session")) {
    assert.equal(url.searchParams.get("appid"), "mini-id");
    const code = url.searchParams.get("js_code");
    if (code.startsWith("consent-")) return Response.json({ openid: code, unionid: code, session_key: "test-session" });
    return Response.json({ openid: "mini-old", unionid: "union-legacy", session_key: "mini-session" });
  }
  if (url.pathname.endsWith("/sns/oauth2/access_token")) {
    assert.equal(url.searchParams.get("appid"), "mobile-id");
    const code = url.searchParams.get("code");
    if (code.startsWith("consent-")) return Response.json({ openid: code, unionid: code });
    if (code === "missing-union") return Response.json({ openid: "mobile-no-union", scope: "snsapi_base" });
    if (code === "link") return Response.json({ openid: "mobile-link", unionid: "union-link", scope: "snsapi_userinfo" });
    if (code === "conflict") return Response.json({ openid: "mobile-conflict", unionid: "union-conflict", scope: "snsapi_userinfo" });
    return Response.json({ openid: "mobile-new", unionid: "union-new", scope: "snsapi_userinfo" });
  }
  throw new Error(`unexpected fetch ${url}`);
};

try {
  const worker = (await import(pathToFileURL(join(outdir, "index.js")).href)).default;
  const call = (path, init) => worker.fetch(new Request(`https://api.test${path}`, init), env, { waitUntil() {} });
  const post = (path, body, token) => call(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body)
  });

  let response = await call("/api/auth/config");
  assert.equal((await response.json()).wechatAppEnabled, true);
  const legal = await (await call("/api/legal")).json();

  response = await post("/api/auth/wechat-app", { code: "new-without-consent" });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, "CONSENT_REQUIRED");

  response = await post("/api/auth/wechat-app", {
    code: "new-with-consent",
    terms_version: legal.terms.version,
    privacy_version: legal.privacy.version,
    display_name: "微信新用户"
  });
  assert.equal(response.status, 200, await response.clone().text());
  const created = await response.json();
  assert.equal(created.isNewAccount, true);
  assert.deepEqual(created.authProviders, ["wechat"], "openid + unionid aliases must still expose one provider");
  assert.equal(db.identities.get("unionid:union-new").user_id, created.user_id);
  assert.equal(db.identities.get("mobile-openid:mobile-new").user_id, created.user_id);
  assert.equal(db.users.get(created.user_id).privacy_version, legal.privacy.version);

  response = await post("/api/auth/wechat-app", { code: "new-login-again" });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).user_id, created.user_id);

  response = await post("/api/auth/link-wechat-app", { code: "link" }, "existing-token");
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual((await response.json()).authProviders, ["email", "wechat"]);
  assert.equal(db.identities.get("unionid:union-link").user_id, "existing");

  response = await post("/api/auth/link-wechat-app", { code: "link" }, "other-token");
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "ACCOUNT_LINK_CONFLICT");

  response = await post("/api/auth/wechat-app", { code: "missing-union" });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "WECHAT_UNIONID_REQUIRED");

  response = await post("/api/auth/wechat", { code: "legacy-mini" });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).user_id, "legacy-mini");
  assert.equal(db.identities.get("unionid:union-legacy").user_id, "legacy-mini", "legacy mini account must gain unionid alias");
  assert.ok(kv.has("wechat-session:legacy-mini"), "mini-program session_key must remain available for virtual payment");

  response = await post("/api/auth/wechat-app", { code: "conflict" });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "WECHAT_IDENTITY_CONFLICT");

  // 五个校验入口：新旧隐私版本都成功且如实记录，未知/缺失版本与旧用户协议仍拒绝。
  assert.equal(legal.privacy.version, "2026-11-13");
  assert.match(await (await call("/privacy")).text(), /学习记录故障上报/);
  for (const [index, [privacy, terms]] of [
    [legal.privacy.version, legal.terms.version], ["2026-09-27", legal.terms.version],
    ["unknown", legal.terms.version], [undefined, legal.terms.version], [legal.privacy.version, "old-terms"]
  ].entries()) {
    for (const route of ["register", "apple", "wechat", "wechat-app", "link-wechat"]) {
      const subject = `consent-${route}-${index}`;
      const body = { code: subject, terms_version: terms, privacy_version: privacy };
      if (route === "register") Object.assign(body, { email: `${subject}@example.com`, password: "test-password" });
      if (route === "apple") body.identity_token = await appleToken(subject);
      if (route === "wechat") body.create_account = true;
      if (route === "link-wechat") {
        db.addUser(subject, `${subject}@example.com`);
        db.emailTokens.set(subject, { id: subject, token_hash: tokenHash("123456"), expires_at: futureDate, attempts: 0 });
        Object.assign(body, { email: `${subject}@example.com`, email_code: "123456" });
      }
      const usersBefore = db.users.size;
      const result = await post(`/api/auth/${route}`, body);
      const payload = await result.json();
      const accepted = index < 2;
      assert.equal(result.status, accepted ? 200 : 400, `${route}/${index}: ${JSON.stringify(payload)}`);
      if (accepted) {
        const user = db.users.get(payload.user_id);
        assert.equal(user.privacy_version, privacy, `${route} 必须记录客户端实际同意的版本`);
        assert.equal(user.terms_version, legal.terms.version);
        assert.ok(user.consented_at);
      } else {
        assert.equal(payload.code, "CONSENT_REQUIRED");
        assert.equal(db.users.size, usersBefore);
      }
    }
  }

  console.log("OK Worker WeChat auth: mobile login/link, unionid requirement, legacy mini upgrade, conflict stop; 五个入口的新旧协议记录与拒绝边界");
} finally {
  globalThis.fetch = originalFetch;
  rmSync(outdir, { recursive: true, force: true });
}
