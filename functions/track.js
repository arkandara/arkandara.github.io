// ============================================================
//  functions/track.js  — Cloudflare Pages Function
//  POST /track  → کلیک + snapshot تێکست، سەردان، Textarea
//  GET  /track  → خوێندنەوەی هەموو ئامارەکان (بۆ ئەدمین)
// ============================================================

const ALLOWED_ORIGIN = "https://arkandara.github.io";

function corsHeaders(origin) {
    const allowed = [ALLOWED_ORIGIN, "https://arkandara.pages.dev"].includes(origin) ? origin : "null";
    return {
        "Access-Control-Allow-Origin":  allowed,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, X-Admin-Request",
        "Content-Type":                 "application/json; charset=utf-8",
        "Cache-Control":                "no-store",
        "X-Content-Type-Options":        "nosniff",
        "Vary":                         "Origin, Authorization"
    };
}

// ---- بەراستی توکنی Bearer ----
export async function isAdminRequest(request, env) {
    try { return !!await readAdminSession(request, env); }
    catch { return false; }
}

const ADMIN_COOKIE = "__Host-admin_session";
const SESSION_AGE = 8 * 3600;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
async function adminVerifier(env) {
 const saved=await env.STATS_DB.get("settings:admin_verifier");
 if(saved)return saved;
 const legacy=await env.STATS_DB.get("settings:admin_pass_hash")||env.DEFAULT_PASS_HASH;
 if(typeof legacy!=="string"||!/^[0-9a-f]{64}$/.test(legacy))throw invalid("login_not_configured",503);
 return legacy;
}
async function adminGeneration(env){return await env.STATS_DB.get("settings:admin_generation")||"initial";}
async function adminUsername(env){return await env.STATS_DB.get("settings:admin_username")||"admin";}
function cookieValue(request) {
    const values = (request.headers.get("Cookie") || "").split(";").map(part => part.trim()).filter(part => part.startsWith(ADMIN_COOKIE + "="));
    return values.length === 1 ? values[0].slice(ADMIN_COOKIE.length + 1) : "";
}
function adminCookie(value = "", age = 0) {
    return ADMIN_COOKIE + "=" + value + "; Max-Age=" + age + "; Path=/; Secure; HttpOnly; SameSite=Strict";
}
function hex(bytes) { return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join(""); }
async function sessionKey(env) {
    if (typeof env.ADMIN_TOKEN !== "string" || !env.ADMIN_TOKEN) throw invalid("login_not_configured", 503);
    return crypto.subtle.importKey("raw", new TextEncoder().encode(env.ADMIN_TOKEN), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function readAdminSession(request,env){
 if(new URL(request.url).protocol!=="https:")return null;
 const parts=cookieValue(request).split(".");
 if(parts.length!==4||parts[0]!=="v1"||!SESSION_ID.test(parts[1])||!/^\d{10}$/.test(parts[2])||!/^[0-9a-f]{64}$/.test(parts[3]))return null;
 const now=Math.floor(Date.now()/1000),expires=Number(parts[2]);
 if(expires<=now||expires>now+SESSION_AGE)return null;
 const generation=await adminGeneration(env);
 const mac=Uint8Array.from(parts[3].match(/../g),n=>parseInt(n,16));
 if(!await crypto.subtle.verify("HMAC",await sessionKey(env),mac,new TextEncoder().encode(parts.slice(0,3).join(".")+"|"+generation)))return null;
 if(await env.STATS_DB.get("admin:session:"+parts[1])!==generation)return null;
 return {username:await adminUsername(env),generation,sessionId:parts[1],expires};
}
async function issueSession(env,state,cors){
 const expires=Math.floor(Date.now()/1000)+SESSION_AGE,id=crypto.randomUUID(),payload=["v1",id,expires].join(".");
 const generation=await adminGeneration(env);
 if(generation!==state.generation)throw invalid("credentials_changed",409);
 const signature=hex(await crypto.subtle.sign("HMAC",await sessionKey(env),new TextEncoder().encode(payload+"|"+generation)));
 await env.STATS_DB.put("admin:session:"+id,generation,{expirationTtl:SESSION_AGE});
 return new Response(JSON.stringify({success:true,username:state.username,expiresAt:expires}),{status:200,headers:{...cors,"Set-Cookie":adminCookie(payload+"."+signature,SESSION_AGE)}});
}
function username(value) {
    if (typeof value !== "string") return "";
    const normalized = value.trim().normalize("NFKC");
    return /^[\p{L}\p{N}_.-]{3,64}$/u.test(normalized) ? normalized : "";
}
async function passwordVerifier(hash, existingSalt) {
    const salt = existingSalt || crypto.getRandomValues(new Uint8Array(16));
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(hash), "PBKDF2", false, ["deriveBits"]);
    const derived = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, key, 256);
    return "pbkdf2:100000:" + hex(salt) + ":" + hex(derived);
}
async function verifyPassword(hash, verifier) {
    if (typeof verifier !== "string" || !/^pbkdf2:100000:[0-9a-f]{32}:[0-9a-f]{64}$/.test(verifier)) return false;
    const salt = Uint8Array.from(verifier.split(":")[2].match(/../g), n => parseInt(n, 16));
    return sameSecret(await passwordVerifier(hash, salt), verifier);
}

async function sameSecret(a, b) {
    const enc = new TextEncoder();
    const hashes = await Promise.all([a, b].map(value => crypto.subtle.digest("SHA-256", enc.encode(value))));
    const left = new Uint8Array(hashes[0]), right = new Uint8Array(hashes[1]);
    let difference = 0;
    for (let i = 0; i < left.length; i++) difference |= left[i] ^ right[i];
    return difference === 0;
}

function invalid(message = "invalid_body", status = 400) {
    return Object.assign(new Error(message), { status });
}
async function readBody(request, limit) {
    if (!request.body) throw invalid();
    const reader = request.body.getReader();
    const chunks = [];
    let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > limit) { await reader.cancel(); throw invalid("body_too_large", 413); }
            chunks.push(value);
        }
    } finally { reader.releaseLock(); }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    let body;
    try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw invalid(); }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid();
    return body;
}

// Best-effort KV rate limits; add Cloudflare WAF rules for strict distributed limits.
async function rateLimit(env,request,scope,limit,seconds){
 if(!env.ADMIN_TOKEN)throw invalid("rate_limit_unavailable",503);
 const now=Math.floor(Date.now()/1000),bucket=Math.floor(now/seconds),ip=request.headers.get("CF-Connecting-IP")||"unknown";
 const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(env.ADMIN_TOKEN+"|"+scope+"|"+ip));
 const key="admin:rate:"+scope+":"+bucket+":"+hex(digest);
 const hits=Number(await env.STATS_DB.get(key)||"0");
 if(!Number.isSafeInteger(hits)||hits<0)throw invalid("rate_limit_unavailable",503);
 if(hits>=limit)throw Object.assign(invalid("too_many_requests",429),{retryAfter:(bucket+1)*seconds-now});
 await env.STATS_DB.put(key,String(hits+1),{expirationTtl:seconds*2});
}
function textField(body, key, max, required = false) {
    if (body[key] === undefined && !required) return;
    if (typeof body[key] !== "string" || body[key].length > max || (required && !body[key].trim())) throw invalid("invalid_" + key);
}
function validateBody(body, type) {
    if (["click", "textarea", "preview"].includes(type)) textField(body, "text", 20000, type !== "click");
    if (type === "click") textField(body, "label", 120, true);
    if (type === "textarea") textField(body, "method", 80);
    if (type === "preview") textField(body, "time", 40);
    if (type === "texts_clear") {
        if (typeof body.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.day) ||
            !Number.isFinite(Date.parse(body.day + "T00:00:00Z")) ||
            new Date(body.day + "T00:00:00Z").toISOString().slice(0, 10) !== body.day ||
            body.day > isoDate(new Date())) throw invalid("invalid_day");
    }
    if (type === "visit") {
        for (const field of ["city", "country", "region", "district", "zip", "isp", "ip", "device", "referrer", "timezone"]) textField(body, field, field === "referrer" ? 512 : 160);
        for (const [field, max] of [["lat", 90], ["lon", 180]]) {
            const value = body[field];
            if (value === undefined || value === "") continue;
            if (!["number", "string"].includes(typeof value) || (typeof value === "string" && !/^-?\d{1,3}(?:\.\d{1,12})?$/.test(value)) || !Number.isFinite(Number(value)) || Math.abs(Number(value)) > max) throw invalid("invalid_" + field);
            body[field] = Number(value);
        }
    }
    if (type === "admin_pass_verify" && (typeof body.passHash !== "string" || !/^[0-9a-f]{64}$/.test(body.passHash) || !username(body.username))) throw invalid("invalid_credentials");
    if (type === "admin_pass_set" && (typeof body.oldHash !== "string" || !/^[0-9a-f]{64}$/.test(body.oldHash) || (body.newHash !== undefined && (typeof body.newHash !== "string" || !/^[0-9a-f]{64}$/.test(body.newHash))) || !username(body.username))) throw invalid("invalid_credentials");
    if (type === "snapshots_replace") {
        if (!Array.isArray(body.snaps) || body.snaps.length > 200) throw invalid("invalid_snapshots");
        for (const snap of body.snaps) {
            if (!snap || typeof snap !== "object" || Array.isArray(snap)) throw invalid("invalid_snapshot");
            textField(snap, "text", 20000); textField(snap, "preview", 20000); textField(snap, "label", 120); textField(snap, "time", 40);
        }
    }
    if (type === "news_snapshot") textField(body, "snapshotId", 100);
    if (type === "settings") {
        for (const field of ["rssSources", "customHeadlines", "toolbarBtns"]) {
            if (body[field] !== undefined && (!Array.isArray(body[field]) || body[field].length > 100)) throw invalid("invalid_" + field);
        }
        for (const item of [...(body.rssSources || []), ...(body.toolbarBtns || [])]) {
            if (!item || typeof item !== "object" || Array.isArray(item)) throw invalid("invalid_setting");
            if (item.url) {
                let url; try { url = new URL(item.url); } catch { throw invalid("invalid_url"); }
                if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw invalid("invalid_url");
            }
        }
        if (body.sitemapLastmod !== undefined && (typeof body.sitemapLastmod !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.sitemapLastmod))) throw invalid("invalid_date");
    }
}

// Separate daily KV counters from the legacy dashboard totals. The archive
// workflow will read these date-scoped keys before clearing completed days.
// KV read-modify-write is not atomic; this is a compatibility stage, not a
// guarantee against simultaneous updates.
async function incrementDailyStat(env, kind, label = "") {
    const date = isoDate(new Date());
    const key = "daily:" + date + ":" + kind + (kind === "click" ? ":" + label : "");
    const raw = await env.DAILY_STATS.get(key);
    const value = raw === null ? 0 : Number(raw);
    if (!Number.isSafeInteger(value) || value < 0) throw invalid("invalid_daily_counter", 503);
    await env.DAILY_STATS.put(key, String(value + 1), { expirationTtl: 691200 });
}

// ---- GET: خوێندنەوەی ئامارەکان ----
export async function onRequestGet(context) {
    const { env, request } = context;
    const origin = request.headers.get("Origin") || ALLOWED_ORIGIN;
    const CORS = corsHeaders(origin);

    if (new URL(request.url).searchParams.get("admin") === "session") {
        try {
            const session = await readAdminSession(request, env);
            return new Response(JSON.stringify(session ? { authenticated: true, username: session.username, expiresAt: session.expires } : { authenticated: false }), {
                status: session ? 200 : 401, headers: CORS
            });
        } catch { return new Response(JSON.stringify({ error: "session_unavailable" }), { status: 503, headers: CORS }); }
    }

    // وێنەکانی ئەپ — گشتی (بۆ مۆداڵی «بەرهەمی دیکە»)
    if (new URL(request.url).searchParams.get("appshots") === "1") {
        const raw = await env.STATS_DB.get("settings:app_screenshots");
        return new Response(JSON.stringify({ images: safeJson(raw, []) }), { status: 200, headers: CORS });
    }

    // بەبێ توکن — forceReload و settings بگەڕێنە (بۆ سایتی سەرەکی)
    if (!await isAdminRequest(request, env)) {
        if (request.headers.get("X-Admin-Request") === "1" || new URL(request.url).searchParams.get("full") === "1") return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: CORS });
        const url = new URL(request.url);

        // newscheck: snapshot ID ی هەواڵەکان بگەڕێنە
        if (url.searchParams.get("newscheck") === "1") {
            const snap = await env.STATS_DB.get("news:snapshot_id");
            return new Response(JSON.stringify({ snapshotId: snap || "0" }), { status: 200, headers: CORS });
        }

        const forceReload  = await env.STATS_DB.get("meta:force_reload");
        const settingsRaw  = await env.STATS_DB.get("settings:site");
        const settings     = safeJson(settingsRaw, null);
        return new Response(JSON.stringify({ forceReload: forceReload || null, settings }), { status: 200, headers: CORS });
    }

    try{
        const url  = new URL(request.url);
        const full = url.searchParams.get("full") === "1";

        // Admin statistics: read ONLY date-scoped KV counters for the current UTC day.
        const today = isoDate(new Date());
        const clicksListRaw = await env.DAILY_STATS.get("daily:" + today + ":clicks_list");
        const clickLabels = safeJson(clicksListRaw, []);
        const clicks = {};
        for (const label of (Array.isArray(clickLabels) ? clickLabels : [])) {
            const raw = await env.DAILY_STATS.get("daily:" + today + ":click:" + label);
            if (raw !== null) clicks[label] = Number(raw) || 0;
        }
        const totalVisits = Number(await env.DAILY_STATS.get("daily:" + today + ":visit") || "0");
        const totalTextarea = Number(await env.DAILY_STATS.get("daily:" + today + ":textarea") || "0");

        const archiveListRaw = await env.STATS_DB.get("meta:archive_list");
        const archiveList    = safeJson(archiveListRaw, []);

        const previewRaw = await env.DAILY_STATS.get("daily:" + today + ":preview:latest");
        const preview    = safeJson(previewRaw, null);

        const settingsRaw = await env.STATS_DB.get("settings:site");
        const settings    = safeJson(settingsRaw, null);

        // kvUsage: list() لابرا چونکە سنووری ڕۆژانەی Cloudflare تەواو دەکات
        const kvUsage  = { keyCount: "---", usedMB: "---", maxMB: "1024", percent: "---" };

        let recentSessions = [], snapshots = [], textareaToday = [];
        if (full) {
            const sessions = safeJson(await env.DAILY_STATS.get("visits:" + isoDate(new Date())), []);
            recentSessions = sessions
                .sort((a, b) => new Date(b.time || 0) - new Date(a.time || 0))
                .slice(0, 200);

            const snapshotRaw = await env.DAILY_STATS.get("snapshots:" + today);
            snapshots         = safeJson(snapshotRaw, []);

            const txRaw   = await env.DAILY_STATS.get("textarea:" + today);
            textareaToday = safeJson(txRaw, []);
        }

        // KV daily counters are approximate under concurrent traffic.
        const day=isoDate(new Date());
        const visitCount=Number(await env.DAILY_STATS.get("daily:"+day+":visit")||"0");
        const textareaCount=Number(await env.DAILY_STATS.get("daily:"+day+":textarea")||"0");
        const dailyClicks={};
        for(const label of Object.keys(clicks)){
            dailyClicks[label]=Number(await env.DAILY_STATS.get("daily:"+day+":click:"+label)||"0");
        }
        const dailyAtomic={date:day,visits:visitCount,textarea:textareaCount,clicks:dailyClicks};
        const forceReload = await env.STATS_DB.get("meta:force_reload");
        return ok({ textsDay: today, clicks, totalVisits, totalTextarea, recentSessions, snapshots, textareaToday, archiveList, preview, settings, kvUsage, forceReload, dailyAtomic }, CORS);

    } catch (err) {
        return err500(err, CORS);
    }
}

// ---- POST: تۆمارکردن ----
export async function onRequestPost(context) {
    const { request, env } = context;
    const origin = request.headers.get("Origin") || ALLOWED_ORIGIN;
    const CORS = corsHeaders(origin);

    try {
        const url = new URL(request.url);
        if (url.protocol !== "https:") return new Response(JSON.stringify({ error: "https_required" }), { status: 400, headers: CORS });
        const suppliedOrigin = request.headers.get("Origin");
        if (!suppliedOrigin || ![url.origin, ALLOWED_ORIGIN].includes(suppliedOrigin)) return new Response(JSON.stringify({ error: "origin_not_allowed" }), { status: 403, headers: CORS });
        if ((request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase() !== "application/json") return new Response(JSON.stringify({ error: "json_required" }), { status: 415, headers: CORS });
        const authenticated = await isAdminRequest(request, env);
        const body = await readBody(request, authenticated ? 5000000 : 32768);
        const type = body.type || "click";
        if (typeof type !== "string") throw invalid("invalid_type");

        // ئەم typeانە بێ توکن کار دەکەن (سایتی خۆی دەیان نێردرێت)
        const publicTypes = ["click", "visit", "textarea", "preview", "admin_pass_verify", "admin_logout"];

        if ((authenticated || type.startsWith("admin_")) && suppliedOrigin !== url.origin) return new Response(JSON.stringify({ error: "origin_not_allowed" }), { status: 403, headers: CORS });

        if (type === "admin_logout") {
            const session=await readAdminSession(request,env);
            if(session)await env.STATS_DB.delete("admin:session:"+session.sessionId);
            return new Response(JSON.stringify({ success: true }), { status: 200, headers: { ...CORS, "Set-Cookie": adminCookie() } });
        }

        if (!publicTypes.includes(type)) {
            // هەموو typeی تری ئەدمین: پشکنینی توکن پێویستە
            if (!authenticated) {
                return new Response(JSON.stringify({ error: "مجاز نییە" }), { status: 401, headers: CORS });
            }
        }

        const knownTypes = [...publicTypes, "settings", "app_screenshots_set", "news_snapshot", "snapshots_replace", "texts_clear", "force_reload", "daily_clear", "admin_pass_set"];
        if (!knownTypes.includes(type)) return bad("جۆری نادروست", CORS);
        validateBody(body, type);
        if (type === "admin_pass_verify") {
            if (typeof env.ADMIN_TOKEN !== "string" || !env.ADMIN_TOKEN) throw invalid("login_not_configured", 503);
            await rateLimit(env, request, "login", 10, 900);
        } else if (!authenticated) {
            await rateLimit(env, request, "public", 120, 60);
        }

        // ---- کلیک + snapshot تێکست ----
        if (type === "click") {
            const label = (body.label || "").trim();
            if (!label) return bad("label پێویستە", CORS);

            const listRaw = await env.DAILY_STATS.get("daily:" + isoDate(new Date()) + ":clicks_list");
            const list    = safeJson(listRaw, []);
            if (!Array.isArray(list)) throw invalid("click_registry_unavailable", 503);
            if (!list.includes(label) && list.length >= 200) return bad("click_labels_full", CORS);
            const key     = "daily:" + isoDate(new Date()) + ":click:" + label;
            const current = Number(await env.DAILY_STATS.get(key) || "0");
            if (!Number.isSafeInteger(current) || current < 0) throw invalid("invalid_click_counter", 503);
            await env.DAILY_STATS.put(key, String(current + 1), { expirationTtl: 691200 });
            if (!list.includes(label)) {
                list.push(label);
                await env.DAILY_STATS.put("daily:" + isoDate(new Date()) + ":clicks_list", JSON.stringify(list), { expirationTtl: 691200 });
            }

            const text = (body.text || "").trim();
            if (text.length > 0) {
                const snapKey = "snapshots:" + isoDate(new Date());
                const snapRaw = await env.DAILY_STATS.get(snapKey);
                const snaps = snapRaw === null ? [] : JSON.parse(snapRaw);
                if (!Array.isArray(snaps)) throw invalid("invalid_snapshot_data", 503);
                snaps.push({ time: new Date().toISOString(), label: label, text: text });
                if (snaps.length > 200) snaps.splice(0, snaps.length - 200);
                await env.DAILY_STATS.put(snapKey, JSON.stringify(snaps), { expirationTtl: 691200 });
            }

            return ok({ success: true, label, count: current + 1 }, CORS);
        }

        // ---- سەردان ----
        if (type === "visit") {
            const session = {
                time:     new Date().toISOString(),
                city:     body.city     || "---",
                country:  body.country  || "---",
                region:   body.region   || "",
                district: body.district || "",
                zip:      body.zip      || "",
                isp:      body.isp      || "",
                lat:      body.lat      || "",
                lon:      body.lon      || "",
                ip:       body.ip       || "",
                device:   body.device   || "نەناسراو",
                referrer: body.referrer || "ڕاستەوخۆ",
                timezone: body.timezone || ""
            };
            const tot = Number(await env.DAILY_STATS.get("daily:" + isoDate(new Date()) + ":visit") || "0");
            if (!Number.isSafeInteger(tot) || tot < 0) throw invalid("invalid_visit_counter", 503);
            await env.DAILY_STATS.put("daily:" + isoDate(new Date()) + ":visit", String(tot + 1), { expirationTtl: 691200 });
            const dayKey = "visits:" + isoDate(new Date());
            const dayRaw = await env.DAILY_STATS.get(dayKey);
            const daySes = dayRaw === null ? [] : JSON.parse(dayRaw);
            if (!Array.isArray(daySes)) throw invalid("invalid_visit_data", 503);
            daySes.push(session);
            if (daySes.length > 500) daySes.splice(0, daySes.length - 500);
            await env.DAILY_STATS.put(dayKey, JSON.stringify(daySes), { expirationTtl: 691200 });

            return ok({ success: true, total: tot + 1 }, CORS);
        }

        // ---- Textarea ----
        if (type === "textarea") {
            const text = (body.text || "").trim();
            if (text.length < 1) return bad("دەقەکە بۆشایە", CORS);
            const method = (body.method || "").trim();
            const event  = { time: new Date().toISOString(), length: text.length, text: text, method: method };
            const key    = "textarea:" + isoDate(new Date());
            const eventsRaw = await env.DAILY_STATS.get(key);
            const events = eventsRaw === null ? [] : JSON.parse(eventsRaw);
            if (!Array.isArray(events)) throw invalid("invalid_textarea_data", 503);
            events.push(event);
            if (events.length > 200) events.splice(0, events.length - 200);
            await env.DAILY_STATS.put(key, JSON.stringify(events), { expirationTtl: 691200 });
            const tot = Number(await env.DAILY_STATS.get("daily:" + isoDate(new Date()) + ":textarea") || "0");
            if (!Number.isSafeInteger(tot) || tot < 0) throw invalid("invalid_textarea_counter", 503);
            await env.DAILY_STATS.put("daily:" + isoDate(new Date()) + ":textarea", String(tot + 1), { expirationTtl: 691200 });

            return ok({ success: true }, CORS);
        }

        // ---- preview ----
        if (type === "preview") {
            const text = (body.text || "").trim();
            if (!text) return bad("دەق بۆشایە", CORS);
            const preview = {
                time: body.time || new Date().toISOString(),
                text: text,
                length: text.length
            };
            await env.DAILY_STATS.put("daily:" + isoDate(new Date()) + ":preview:latest", JSON.stringify(preview), { expirationTtl: 691200 });
            return ok({ success: true }, CORS);
        }

        // ---- ڕێکخستنەکانی سایت (ئەدمین تەنها) ----
        if (type === "settings") {
            const allowed = ["siteName","siteAuthor","siteTitle","siteDesc","primaryColor","bismillahText","bismillahSub","bismillahDuration","updateText","rssSources","customHeadlines","toolbarBtns","glowColor","glowSpeed","glowOpacity","glowBorderWidth","glowBorderSpeed","sitemapLastmod"];
            const data = {};
            allowed.forEach(k => { if (body[k] !== undefined) data[k] = body[k]; });
            if (!Object.keys(data).length) return bad("داتا بۆشایە", CORS);
            const existing = safeJson(await env.STATS_DB.get("settings:site"), {});
            // Preserve unrelated sections while updating only submitted settings.
            const merged   = Object.assign({}, existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {}, data);
            await env.STATS_DB.put("settings:site", JSON.stringify(merged));

            // ئەگەر sitemapLastmod نوێکرا — فایلی sitemap.xml لە GitHub نوێ بکەوە
            if (data.sitemapLastmod && env.GH_PAT) {
                try {
                    const GITHUB_USER = "arkandara";
                    const GITHUB_REPO = "arkandara.github.io";
                    const FILE_PATH   = "sitemap.xml";
                    const BRANCH      = "main";

                    const newXml = `<?xml version="1.0" encoding="UTF-8"?>\r\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\r\n  <url>\r\n    <loc>https://arkandara.pages.dev/</loc>\r\n    <lastmod>${data.sitemapLastmod}</lastmod>\r\n    <changefreq>weekly</changefreq>\r\n    <priority>1.0</priority>\r\n  </url>\r\n</urlset>\r\n`;

                    // SHA ی فایلی ئێستا بخوێنەوە
                    const getRes = await fetch(
                        `https://api.github.com/repos/${GITHUB_USER}/${GITHUB_REPO}/contents/${FILE_PATH}?ref=${BRANCH}`,
                        { headers: { "Authorization": `Bearer ${env.GH_PAT}`, "User-Agent": "arkandara-admin" } }
                    );
                    const getJson = await getRes.json();
                    const sha = getJson.sha || "";

                    // فایلەکە نوێ بکەوە
                    await fetch(
                        `https://api.github.com/repos/${GITHUB_USER}/${GITHUB_REPO}/contents/${FILE_PATH}`,
                        {
                            method: "PUT",
                            headers: {
                                "Authorization": `Bearer ${env.GH_PAT}`,
                                "Content-Type": "application/json",
                                "User-Agent": "arkandara-admin"
                            },
                            body: JSON.stringify({
                                message: `sitemap: update lastmod to ${data.sitemapLastmod}`,
                                content: btoa(unescape(encodeURIComponent(newXml))),
                                sha: sha,
                                branch: BRANCH
                            })
                        }
                    );
                } catch (e) {
                    // ئەگەر GitHub نوێکردنەوە شکستی هێنا، باز نەدە — KV پاشەکەوت کراوە
                }
            }

            return ok({ success: true }, CORS);
        }

        // ---- وێنەکانی ئەپ (ئەدمین تەنها) ----
        if (type === "app_screenshots_set") {
            const imgs = Array.isArray(body.images) ? body.images : [];
            if (imgs.length > 5) return bad("زیاتر لە ٥ وێنە ڕێگەپێنەدراوە", CORS);
            for (const im of imgs) {
                if (typeof im !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(im) || im.length > 900000) {
                    return bad("وێنەکە دروست نییە یان زۆر گەورەیە", CORS);
                }
            }
            await env.STATS_DB.put("settings:app_screenshots", JSON.stringify(imgs));
            return ok({ success: true, count: imgs.length }, CORS);
        }

        // ---- news_snapshot: نوێکردنەوەی snapshot_id کاتێک هەواڵی نوێ دەگات ----
        if (type === "news_snapshot") {
            const snapId = body.snapshotId || new Date().toISOString();
            await env.STATS_DB.put("news:snapshot_id", snapId, { expirationTtl: 86400 });
            return ok({ success: true, snapshotId: snapId }, CORS);
        }

        // Admin-only removal of text payloads for the explicitly displayed UTC day.
        // Keep analytics counters, visits, and archives intact. Retrying is safe
        // if a KV delete fails partway through. New events can arrive afterwards.
        if (type === "texts_clear") {
            for (const key of ["textarea:" + body.day, "snapshots:" + body.day,
                "daily:" + body.day + ":preview:latest"]) {
                await env.DAILY_STATS.delete(key);
            }
            return ok({ success: true, day: body.day }, CORS);
        }

        // ---- snapshots_replace (ئەدمین تەنها) ----
        if (type === "snapshots_replace") {
            const snaps = body.snaps || [];
            const dayKey = "snapshots:" + isoDate(new Date());
            await env.DAILY_STATS.put(dayKey, JSON.stringify(snaps), { expirationTtl: 691200 });
            return ok({ success: true, count: snaps.length }, CORS);
        }

        // ---- force_reload (ئەدمین تەنها) ----
        if (type === "force_reload") {
            await env.STATS_DB.put("meta:force_reload", new Date().toISOString(), { expirationTtl: 86400 });
            return ok({ success: true }, CORS);
        }

        // Manual deletion is intentionally disabled. Daily archiving must be
        // verified and committed before any source data is removed.
        if (type === "daily_clear") {
            return new Response(JSON.stringify({
                error: "manual_clear_disabled",
                message: "Archive verification is required before deleting analytics data."
            }), { status: 409, headers: CORS });
        }

        if(type==="admin_pass_set"){
            await rateLimit(env,request,"credential-change",10,900);
            const session=await readAdminSession(request,env);
            if(!session)return new Response(JSON.stringify({error:"unauthorized"}),{status:401,headers:CORS});
            const old=await adminVerifier(env);
            const valid=/^[0-9a-f]{64}$/.test(old)?await sameSecret(body.oldHash,old):await verifyPassword(body.oldHash,old);
            if(!valid)return bad("پاسۆردی ئێستا هەڵەیە",CORS);
            const verifier=body.newHash?await passwordVerifier(body.newHash):old;
            await env.STATS_DB.put("settings:admin_verifier",verifier);
            await env.STATS_DB.put("settings:admin_username",username(body.username));
            await env.STATS_DB.put("settings:admin_generation",crypto.randomUUID());
            return new Response(JSON.stringify({success:true,sessionsRevoked:true}),{status:200,headers:{...CORS,"Set-Cookie":adminCookie()}});
        }
        if(type==="admin_pass_verify"){
            const saved=await adminVerifier(env),name=await adminUsername(env);
            const nameMatches=await sameSecret(username(body.username),name);
            const passMatches=/^[0-9a-f]{64}$/.test(saved)?await sameSecret(body.passHash,saved):await verifyPassword(body.passHash,saved);
            if(!nameMatches||!passMatches)return new Response(JSON.stringify({error:"ناو یان پاسۆرد هەڵەیە"}),{status:401,headers:CORS});
            return await issueSession(env,{username:name,generation:await adminGeneration(env)},CORS);
        }

                return bad("جۆری نادروست", CORS);

    } catch (err) {
        return err500(err, corsHeaders(context.request.headers.get("Origin") || ALLOWED_ORIGIN));
    }
}

export async function onRequestOptions(context) {
    const origin = context.request.headers.get("Origin") || ALLOWED_ORIGIN;
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
}

function isoDate(d) { return d.toISOString().slice(0, 10); }
function safeJson(raw, def) { try { return raw ? JSON.parse(raw) : def; } catch(e) { return def; } }
function ok(data, cors)  { return new Response(JSON.stringify(data),                 { status: 200, headers: cors }); }
function bad(msg, cors)  { return new Response(JSON.stringify({ error: msg }),       { status: 400, headers: cors }); }
function err500(e, cors) {
    const status = [400, 409, 413, 429, 503].includes(e.status) ? e.status : 500;
    return new Response(JSON.stringify({ error: status === 500 ? "operation_unavailable" : e.message }), {
        status, headers: { ...cors, ...(e.retryAfter ? { "Retry-After": String(e.retryAfter) } : {}) }
    });
}

