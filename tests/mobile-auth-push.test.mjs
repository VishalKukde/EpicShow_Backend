// Run: node tests/mobile-auth-push.test.mjs   (mongodb-memory-server only; never touches Atlas)
process.env.JWT_SECRET = "test-access-secret";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret";
process.env.NODE_ENV = "test";

import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import cookieParser from "cookie-parser";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri());

const { default: authRoutes } = await import("../modules/auth/routes/auth.routes.js");
const { default: pushRoutes } = await import("../modules/push/routes/push.routes.js");
const { default: User } = await import("../modules/user/model/User.js");
const { default: PushDevice } = await import("../modules/push/model/PushDevice.js");
const { sendExpoPush } = await import("../modules/push/service/expo-push.service.js");

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use("/auth", authRoutes);
app.use("/push", pushRoutes);
const server = http.createServer(app).listen(0);
const base = `http://127.0.0.1:${server.address().port}`;

const call = async (method, path, { body, headers = {} } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => ({})), setCookie: res.headers.getSetCookie?.() || [] };
};
const mobile = { "X-Client": "mobile" };

let passed = 0;
const test = async (name, fn) => {
  try { await fn(); passed += 1; console.log("  ok  -", name); }
  catch (e) { console.error("  FAIL -", name, "\n", e); process.exitCode = 1; }
};

await User.create({ name: "Tester", email: "t@example.com", password: "Password#123" });
await User.create({ name: "Other", email: "o@example.com", password: "Password#123" });
const creds = { email: "t@example.com", password: "Password#123", rememberMe: true };

await test("login without X-Client keeps web behaviour (cookie, no body token)", async () => {
  const r = await call("POST", "/auth/login", { body: creds });
  assert.equal(r.status, 200);
  assert.equal(r.json.refreshToken, undefined);
  assert.ok(r.setCookie.some((c) => c.startsWith("refreshToken=")));
});

let first;
await test("login with X-Client: mobile also returns refreshToken", async () => {
  const r = await call("POST", "/auth/login", { body: creds, headers: mobile });
  assert.equal(r.status, 200);
  assert.ok(r.json.accessToken && r.json.refreshToken);
  first = r.json;
});

let second;
await test("mobile refresh via body rotates the token", async () => {
  const r = await call("POST", "/auth/refresh", { body: { refreshToken: first.refreshToken }, headers: mobile });
  assert.equal(r.status, 200);
  assert.ok(r.json.accessToken);
  assert.ok(r.json.refreshToken);
  assert.notEqual(r.json.refreshToken, first.refreshToken);
  assert.equal(r.json.sessionId, first.sessionId);
  second = r.json;
});

await test("reusing the old (rotated) token is rejected", async () => {
  const r = await call("POST", "/auth/refresh", { body: { refreshToken: first.refreshToken }, headers: mobile });
  assert.equal(r.status, 401);
});

await test("the new token keeps working and rotates again", async () => {
  const r = await call("POST", "/auth/refresh", { body: { refreshToken: second.refreshToken }, headers: mobile });
  assert.equal(r.status, 200);
  second = r.json;
});

await test("body token is ignored without X-Client: mobile", async () => {
  const r = await call("POST", "/auth/refresh", { body: { refreshToken: second.refreshToken } });
  assert.equal(r.status, 401);
});

await test("garbage body token is rejected", async () => {
  const r = await call("POST", "/auth/refresh", { body: { refreshToken: "nope" }, headers: mobile });
  assert.equal(r.status, 403);
});

await test("web cookie refresh path unchanged (no rotation, cookie accepted)", async () => {
  const login = await call("POST", "/auth/login", { body: creds });
  const cookie = login.setCookie.find((c) => c.startsWith("refreshToken=")).split(";")[0];
  const a = await call("POST", "/auth/refresh", { headers: { Cookie: cookie } });
  assert.equal(a.status, 200);
  assert.equal(a.json.refreshToken, undefined);
  const b = await call("POST", "/auth/refresh", { headers: { Cookie: cookie } });
  assert.equal(b.status, 200); // same cookie token still valid, as before
});

await test("mobile logout with body token revokes the session", async () => {
  const out = await call("POST", "/auth/logout", { body: { refreshToken: second.refreshToken }, headers: mobile });
  assert.equal(out.status, 200);
  const r = await call("POST", "/auth/refresh", { body: { refreshToken: second.refreshToken }, headers: mobile });
  assert.equal(r.status, 401);
});

// ---- devices ----
const loginA = (await call("POST", "/auth/login", { body: creds, headers: mobile })).json;
const loginB = (await call("POST", "/auth/login", { body: { email: "o@example.com", password: "Password#123" }, headers: mobile })).json;
const authA = { Authorization: `Bearer ${loginA.accessToken}` };
const authB = { Authorization: `Bearer ${loginB.accessToken}` };
const TOKEN = "ExponentPushToken[abcDEF123_-xyz]";

await test("device register requires auth and validates input", async () => {
  assert.equal((await call("POST", "/push/devices", { body: { token: TOKEN, platform: "ios" } })).status, 401);
  assert.equal((await call("POST", "/push/devices", { body: { token: "bad", platform: "ios" }, headers: authA })).status, 400);
  assert.equal((await call("POST", "/push/devices", { body: { token: TOKEN, platform: "web" }, headers: authA })).status, 400);
});

await test("device register upserts; re-assigning a token moves it to the new user", async () => {
  assert.equal((await call("POST", "/push/devices", { body: { token: TOKEN, platform: "android" }, headers: authA })).status, 200);
  assert.equal((await call("POST", "/push/devices", { body: { token: TOKEN, platform: "android" }, headers: authA })).status, 200);
  assert.equal(await PushDevice.countDocuments({ token: TOKEN }), 1);
  assert.equal((await call("POST", "/push/devices", { body: { token: TOKEN, platform: "ios" }, headers: authB })).status, 200);
  const doc = await PushDevice.findOne({ token: TOKEN }).lean();
  assert.equal(String(doc.user), String(loginB.user.id));
  assert.equal(doc.platform, "ios");
});

await test("device unregister removes only the caller's token", async () => {
  assert.equal((await call("DELETE", "/push/devices", { body: { token: TOKEN }, headers: authA })).status, 200);
  assert.equal(await PushDevice.countDocuments({ token: TOKEN }), 1); // belongs to B now
  assert.equal((await call("DELETE", "/push/devices", { body: { token: TOKEN }, headers: authB })).status, 200);
  assert.equal(await PushDevice.countDocuments({ token: TOKEN }), 0);
});

// ---- sendExpoPush ----
await test("sendExpoPush batches <=100, deletes DeviceNotRegistered, never throws", async () => {
  const uid = new mongoose.Types.ObjectId();
  const tokens = Array.from({ length: 150 }, (_, i) => `ExponentPushToken[t${i}]`);
  await PushDevice.insertMany(tokens.map((token) => ({ user: uid, token, platform: "android" })));
  const dead = new Set(["ExponentPushToken[t3]", "ExponentPushToken[t120]"]);
  const batches = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://exp.host/--/api/v2/push/send");
    const msgs = JSON.parse(init.body);
    batches.push(msgs.length);
    assert.equal(msgs[0].data.type, "booking_confirmed");
    return new Response(JSON.stringify({
      data: msgs.map((m) => dead.has(m.to) ? { status: "error", details: { error: "DeviceNotRegistered" } } : { status: "ok", id: "x" }),
    }), { status: 200 });
  };
  try {
    const r = await sendExpoPush(uid, { title: "Hi", body: "b", data: { type: "booking_confirmed", bookingId: "1", category: "movie" } });
    assert.deepEqual(batches, [100, 50]);
    assert.equal(r.sent, 148);
    assert.equal(r.removed, 2);
    assert.equal(await PushDevice.countDocuments({ user: uid }), 148);
    assert.equal(await PushDevice.countDocuments({ token: { $in: [...dead] } }), 0);

    globalThis.fetch = async () => { throw new Error("network down"); };
    const r2 = await sendExpoPush(uid, { title: "Hi", body: "b" });
    assert.equal(r2.sent, 0);
    assert.equal(await PushDevice.countDocuments({ user: uid }), 148); // nothing deleted on failure
  } finally { globalThis.fetch = realFetch; }
});

console.log(`\n${passed} passed`);
server.close();
await mongoose.disconnect();
await mongod.stop();
process.exit(process.exitCode || 0);
