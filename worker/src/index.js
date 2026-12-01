/**
 * 城科卷王 - 多端同步 & 排行榜 API Worker
 *
 * API 端点：
 *   POST /api/register      - 注册用户（生成同步码）
 *   POST /api/bind          - 绑定设备到已有同步码
 *   GET  /api/user/:did     - 通过设备ID查询用户
 *   POST /api/sync          - 同步答题数据
 *   POST /api/settings      - 同步设置
 *   POST /api/progress      - 同步进度
 *   GET  /api/cloud-data/:did - 获取云端设置+进度
 *   GET  /api/leaderboard   - 排行榜
 */

// 允许的站点来源。回显任意 Origin 会让任意第三方站点的脚本
// 也能带着管理头调用接口，虽然仍需密码，但没有理由默认全放开。
const ALLOWED_ORIGINS = new Set([
    'https://ks.mutx.ccwu.cc',
    'https://ks-cjx.pages.dev',
    'http://localhost:3000',
    'http://localhost:3100',
    'http://127.0.0.1:3000'
]);

function resolveOrigin(origin) {
    if (!origin) return '*';
    return ALLOWED_ORIGINS.has(origin) ? origin : ALLOWED_ORIGINS.values().next().value;
}

function corsHeaders(origin) {
    return {
        'Access-Control-Allow-Origin': resolveOrigin(origin),
        // 响应随 Origin 变化，共享缓存必须按 Origin 分键
        Vary: 'Origin',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        // If-None-Match 不是 CORS 安全请求头：不放行的话，带条件头的题库请求
        // 会先被预检拦掉，fetch 直接抛错，304 收益等于零。
        'Access-Control-Allow-Headers':
            'Content-Type, X-Admin-Password, X-Admin-Device-Id, If-None-Match',
        // 跨域下 JS 默认读不到 ETag 响应头，必须显式暴露，
        // 否则前端拿不到指纹，下次就没法发 If-None-Match。
        'Access-Control-Expose-Headers': 'ETag',
        'Access-Control-Max-Age': '86400'
    };
}

function json(data, status = 200, origin = '*', cacheMaxAge = 0, extraHeaders = null) {
    const headers = { 'Content-Type': 'application/json', ...corsHeaders(origin) };
    if (cacheMaxAge > 0) {
        headers['Cache-Control'] = `public, max-age=${cacheMaxAge}`;
    } else {
        headers['Cache-Control'] = 'no-store, no-cache, must-revalidate, max-age=0';
        headers['Pragma'] = 'no-cache';
        headers['Expires'] = '0';
    }
    // 可选附加头（如 ETag / Server-Timing）。默认 null，既有调用点行为完全不变。
    if (extraHeaders) Object.assign(headers, extraHeaders);
    return new Response(JSON.stringify(data), { status, headers });
}

// 题库内容指纹：对「实际会下发的字段」做 SHA-256，内容一改指纹立刻变。
// 只取前 32 个 hex（128 位）足够区分版本，头部也更短。
async function contentEtag(source) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return `"${hex.slice(0, 32)}"`;
}

// If-None-Match 按 RFC 9110 用弱比较：忽略 W/ 前缀，支持逗号多值与 *
function etagMatches(ifNoneMatch, etag) {
    if (!ifNoneMatch) return false;
    const strip = (v) => v.trim().replace(/^W\//, '');
    const target = strip(etag);
    return ifNoneMatch
        .split(',')
        .map(strip)
        .some((candidate) => candidate === '*' || candidate === target);
}

function error(msg, status = 400, origin = '*') {
    return json({ error: msg }, status, origin);
}

// 客户端 IP：Cloudflare 在边缘注入 CF-Connecting-IP，本地 wrangler dev 没有该头，
// 回落到 X-Forwarded-For；都没有时返回空串（调用方需要自己决定降级键）。
function getClientIp(request) {
    const direct = request.headers.get('CF-Connecting-IP');
    if (direct) return direct.trim();
    const forwarded = request.headers.get('X-Forwarded-For');
    if (forwarded) return forwarded.split(',')[0].trim();
    return '';
}

// 429：保持既有 {error} 信封（前端 api.js / aiExplain.js 只读 .error），
// 额外带 Retry-After 便于客户端退避。
function tooMany(msg, retryAfterMs, origin) {
    const seconds = Math.max(1, Math.ceil((retryAfterMs || 0) / 1000));
    return new Response(
        JSON.stringify({ ok: false, error: msg, retryAfterSeconds: seconds, retryAfter: seconds }),
        {
            status: 429,
            headers: {
                ...corsHeaders(origin),
                'Content-Type': 'application/json',
                'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
                Pragma: 'no-cache',
                Expires: '0',
                'Retry-After': String(seconds)
            }
        }
    );
}

// ========== 持久化限流（D1） ==========
// 内存计数在 Cloudflare 上**线上完全不生效**：请求被分摊到不同 isolate，每个 isolate 各数一份，
// 实测连打 20 次错误同步码一个 429 都没有。所以计数落 D1：所有 isolate、所有 PoP 看到同一份。
// 设计三条硬约束：
//   ① 正常请求不写库（只有失败/超额才 UPSERT），不给热路径加写；
//   ② 单条 UPSERT 完成「窗口过期则重置、否则 +1」，用 RETURNING 一次拿到计数，避免读-改-写漏数；
//   ③ 表不存在或写失败**降级放行**并记日志——宁可漏限流，也不能把用户登不进来。
const RATE_TABLE_DDL = `CREATE TABLE IF NOT EXISTS rate_limits (
    bucket TEXT PRIMARY KEY,
    count INTEGER NOT NULL DEFAULT 0,
    reset_at INTEGER NOT NULL
)`;

let rateTableReady = false;

async function ensureRateTable(env) {
    if (rateTableReady) return true;
    try {
        await env.DB.prepare(RATE_TABLE_DDL).run();
        rateTableReady = true;
        return true;
    } catch (e) {
        console.error('[RateLimit] 建表失败，降级放行:', e.message);
        return false;
    }
}

// 计数 +1 并返回本次窗口内的计数；失败返回 null（调用方降级放行）。
// cap：写入封顶。计数到达 cap 后不再写库，直接返回「已封顶」状态——被 429 的请求每次
// 仍会 UPSERT，攻击流量下是无谓写放大；封顶后写量上限 = cap/窗口，拦不拦已经和写无关。
// 注意 WHERE 里带了窗口过期分支，否则「已封顶 + 窗口过期」会永远重置不了、变成永久封禁。
async function bumpRateLimit(env, bucket, windowMs, cap = Infinity) {
    const now = Date.now();
    const resetAt = now + windowMs;
    try {
        if (!(await ensureRateTable(env))) return null;
        const row = await env.DB.prepare(
            `INSERT INTO rate_limits (bucket, count, reset_at) VALUES (?, 1, ?)
             ON CONFLICT(bucket) DO UPDATE SET
                count = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.count + 1 END,
                reset_at = CASE WHEN rate_limits.reset_at <= ? THEN ? ELSE rate_limits.reset_at END
             WHERE rate_limits.count < ? OR rate_limits.reset_at <= ?
             RETURNING count, reset_at`
        )
            .bind(bucket, resetAt, now, now, resetAt, cap, now)
            .first();
        if (!row) {
            // 没有 RETURNING 行 = 已达封顶且窗口未过期：不再写，按「已超额」返回
            return { count: cap, resetAt: resetAt, capped: true };
        }
        return { count: row.count, resetAt: row.reset_at };
    } catch (e) {
        console.error('[RateLimit] 计数写入失败，降级放行:', bucket, e.message);
        return null;
    }
}

// 只读查询，不写库：管理端在分发前判断当前 IP 是否已封禁
async function peekRateLimit(env, bucket) {
    try {
        if (!(await ensureRateTable(env))) return null;
        const row = await env.DB.prepare('SELECT count, reset_at FROM rate_limits WHERE bucket = ?')
            .bind(bucket)
            .first();
        if (!row) return { count: 0, resetAt: 0 };
        if (row.reset_at <= Date.now()) return { count: 0, resetAt: 0 };
        return { count: row.count, resetAt: row.reset_at };
    } catch (e) {
        console.error('[RateLimit] 查询失败，降级放行:', bucket, e.message);
        return null;
    }
}

// 题库字段里存的是 JSON 文本；损坏时必须降级而不是让整个接口 500
function safeParseJson(text, fallback = null) {
    if (!text) return fallback;
    try {
        return JSON.parse(text);
    } catch {
        return fallback;
    }
}

function streamText(stream, origin = '*') {
    return new Response(stream, {
        headers: {
            ...corsHeaders(origin),
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0'
        }
    });
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const path = url.pathname;
        const method = request.method;
        const origin = request.headers.get('Origin') || '';

        // 支持管理员密码通过 Header 传递（避免暴露在 URL query string）
        if (method === 'GET' && path.startsWith('/api/admin')) {
            const pwd = request.headers.get('X-Admin-Password');
            if (pwd) url.searchParams.set('password', pwd);
            const did = request.headers.get('X-Admin-Device-Id');
            if (did) url.searchParams.set('deviceId', did);
        }

        if (method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: corsHeaders(origin) });
        }

        // 管理端：按客户端 IP 持久化计数（原来按 deviceId，换个 deviceId 就绕过；
        // 后来改成内存态按 IP，线上又被 isolate 分摊掉，实测 20 次都不出 429）。
        // 命中阈值直接 429，不再落到各 handler 的 403。
        if (path.startsWith('/api/admin')) {
            const clientIp = getClientIp(request);
            if (clientIp) {
                const state = await peekRateLimit(env, `admin:ip:${clientIp}`);
                const limit = await adminPerIpLimit(env);
                if (state && limit && state.count >= limit) {
                    return tooMany(
                        '管理员登录尝试过于频繁，请稍后再试',
                        Math.max(0, state.resetAt - Date.now()),
                        origin
                    );
                }
                // requireAdmin 拿不到 request，把 IP 通过 env 传下去，避免改 36 个调用点
                env = { ...env, __clientIp: clientIp };
            }
        }

        try {
            // POST /api/register
            if (method === 'POST' && path === '/api/register') {
                return await handleRegister(request, env, origin);
            }

            // POST /api/bind
            if (method === 'POST' && path === '/api/bind') {
                return await handleBind(request, env, origin);
            }

            // GET /api/user/:did
            if (method === 'GET' && path.startsWith('/api/user/')) {
                const did = path.split('/api/user/')[1];
                return await handleGetUser(did, env, origin);
            }

            // POST /api/sync
            if (method === 'POST' && path === '/api/sync') {
                return await handleSync(request, env, origin);
            }

            // POST /api/settings
            if (method === 'POST' && path === '/api/settings') {
                return await handleSyncSettings(request, env, origin);
            }

            // POST /api/progress
            if (method === 'POST' && path === '/api/progress') {
                return await handleSyncProgress(request, env, origin);
            }

            // POST /api/bookmarks
            if (method === 'POST' && path === '/api/bookmarks') {
                return await handleSyncBookmarks(request, env, origin);
            }

            // GET /api/cloud-data/:did
            if (method === 'GET' && path.startsWith('/api/cloud-data/')) {
                const did = path.split('/api/cloud-data/')[1];
                return await handleGetCloudData(did, env, origin);
            }

            // GET /api/leaderboard
            if (method === 'GET' && path === '/api/leaderboard') {
                return await handleLeaderboard(url, env, origin);
            }

            // GET /api/ai/config（公开：AI 解读配置，不返回后台密钥）
            if (method === 'GET' && path === '/api/ai/config') {
                return await handleGetAIConfig(env, origin);
            }

            // POST /api/ai/explain（网页内 AI 流式解读）
            if (method === 'POST' && path === '/api/ai/explain') {
                return await handleAIExplain(request, env, origin);
            }

            // ========== 管理员接口 ==========

            // ===== 赛季管理 =====
            // GET /api/admin/seasons
            if (method === 'GET' && path === '/api/admin/seasons') {
                return await handleAdminSeasons(url, env, origin);
            }
            // POST /api/admin/seasons
            if (method === 'POST' && path === '/api/admin/seasons') {
                return await handleAdminCreateSeason(request, env, origin);
            }
            // POST /api/admin/seasons/activate
            if (method === 'POST' && path === '/api/admin/seasons/activate') {
                return await handleAdminActivateSeason(request, env, origin);
            }

            // GET /api/admin/users?syncCode=xxx
            if (method === 'GET' && path === '/api/admin/users') {
                return await handleAdminUsers(url, env, origin);
            }

            // POST /api/admin/delete-user
            if (method === 'POST' && path === '/api/admin/delete-user') {
                return await handleAdminDeleteUser(request, env, origin);
            }

            // POST /api/admin/reset-stats
            if (method === 'POST' && path === '/api/admin/reset-stats') {
                return await handleAdminResetStats(request, env, origin);
            }

            // GET /api/admin/user-detail/:id
            if (method === 'GET' && path.startsWith('/api/admin/user-detail/')) {
                const uid = path.split('/api/admin/user-detail/')[1];
                const deviceId = url.searchParams.get('deviceId') || '';
                const password = url.searchParams.get('password') || '';
                const admin = await requireAdmin(deviceId, password, env);
                if (!admin) return error('无权限', 403, origin);
                return await handleAdminUserDetail(uid, env, origin);
            }

            // POST /api/admin/update-user
            if (method === 'POST' && path === '/api/admin/update-user') {
                return await handleAdminUpdateUser(request, env, origin);
            }

            // POST /api/admin/ban-user
            if (method === 'POST' && path === '/api/admin/ban-user') {
                return await handleAdminBanUser(request, env, origin);
            }

            // POST /api/admin/batch-ban
            if (method === 'POST' && path === '/api/admin/batch-ban') {
                return await handleAdminBatchBan(request, env, origin);
            }

            // GET /api/admin/banks
            if (method === 'GET' && path === '/api/admin/banks') {
                return await handleAdminBanks(url, env, origin);
            }

            // GET /api/admin/activity
            if (method === 'GET' && path === '/api/admin/activity') {
                return await handleAdminActivity(url, env, origin);
            }

            // GET /api/admin/overview
            if (method === 'GET' && path === '/api/admin/overview') {
                return await handleAdminOverview(url, env, origin);
            }

            // GET /api/admin/ai-config
            if (method === 'GET' && path === '/api/admin/ai-config') {
                return await handleAdminGetAIConfig(url, env, origin);
            }

            // PUT /api/admin/ai-config
            if (method === 'PUT' && path === '/api/admin/ai-config') {
                return await handleAdminUpdateAIConfig(request, env, origin);
            }

            // POST /api/admin/announce
            if (method === 'POST' && path === '/api/admin/announce') {
                return await handleAdminAnnounce(request, env, origin);
            }

            // GET /api/admin/announcements
            if (method === 'GET' && path === '/api/admin/announcements') {
                return await handleAdminListAnnouncements(url, env, origin);
            }

            // POST /api/admin/delete-announcement
            if (method === 'POST' && path === '/api/admin/delete-announcement') {
                return await handleAdminDeleteAnnouncement(request, env, origin);
            }

            // POST /api/admin/edit-announcement
            if (method === 'POST' && path === '/api/admin/edit-announcement') {
                return await handleAdminEditAnnouncement(request, env, origin);
            }

            // POST /api/admin/import-bank
            if (method === 'POST' && path === '/api/admin/import-bank') {
                return await handleAdminImportBank(request, env, origin);
            }

            // POST /api/admin/upload-bank（前端题库上传接口）
            if (method === 'POST' && path === '/api/admin/upload-bank') {
                return await handleAdminUploadBank(request, env, origin);
            }

            // POST /api/admin/create-bank（新建空题库）
            if (method === 'POST' && path === '/api/admin/create-bank') {
                return await handleAdminCreateBank(request, env, origin);
            }

            // GET /api/admin/bank/:id/history（必须在 :id 前面）
            if (method === 'GET' && path.match(/\/api\/admin\/bank\/[^/]+\/history$/)) {
                const bankId = path.split('/api/admin/bank/')[1].split('/')[0];
                return await handleAdminBankHistory(bankId, url, env, origin);
            }

            // GET /api/admin/bank/:id
            if (method === 'GET' && path.startsWith('/api/admin/bank/')) {
                const bankId = path.split('/api/admin/bank/')[1];
                return await handleAdminGetBank(bankId, url, env, origin);
            }

            // POST /api/admin/bank/:id/import-questions
            if (method === 'POST' && path.match(/\/api\/admin\/bank\/[^/]+\/import-questions$/)) {
                const bankId = path.split('/api/admin/bank/')[1].split('/')[0];
                return await handleAdminImportQuestions(bankId, request, env, origin);
            }

            // POST /api/admin/bank/:id/question
            if (method === 'POST' && path.match(/\/api\/admin\/bank\/[^/]+\/question$/)) {
                const bankId = path.split('/api/admin/bank/')[1].split('/')[0];
                return await handleAdminAddQuestion(bankId, request, env, origin);
            }

            // PUT /api/admin/bank/:id/question/:qid
            if (method === 'PUT' && path.match(/\/api\/admin\/bank\/[^/]+\/question\/\d+$/)) {
                const parts = path.split('/');
                const bankId = parts[4];
                const qid = parseInt(parts[6]);
                return await handleAdminEditQuestion(bankId, qid, request, env, origin);
            }

            // DELETE /api/admin/bank/:id/question/:qid
            if (method === 'DELETE' && path.match(/\/api\/admin\/bank\/[^/]+\/question\/\d+$/)) {
                const parts = path.split('/');
                const bankId = parts[4];
                const qid = parseInt(parts[6]);
                return await handleAdminDeleteQuestion(bankId, qid, request, env, origin);
            }

            // PUT /api/admin/bank/:id/settings（更新题库设置）
            if (method === 'PUT' && path.match(/\/api\/admin\/bank\/[^/]+\/settings$/)) {
                const bankId = path.split('/api/admin/bank/')[1].split('/')[0];
                return await handleAdminUpdateBankSettings(bankId, request, env, origin);
            }

            // PUT /api/admin/bank/:id/toggle（启用/禁用题库）
            if (method === 'PUT' && path.match(/\/api\/admin\/bank\/[^/]+\/toggle$/)) {
                const bankId = path.split('/api/admin/bank/')[1].split('/')[0];
                return await handleAdminToggleBank(bankId, request, env, origin);
            }

            // DELETE /api/admin/bank/:id（删除题库）
            if (method === 'DELETE' && path.match(/\/api\/admin\/bank\/[^/]+$/)) {
                const bankId = path.split('/api/admin/bank/')[1];
                return await handleAdminDeleteBank(bankId, request, env, origin);
            }

            // GET /api/seasons（公开只读：排行榜页的赛季切换需要，学生不需要管理员口令）
            if (method === 'GET' && path === '/api/seasons') {
                return await handleGetSeasons(env, origin);
            }

            // GET /api/bootstrap（首屏聚合：题库元数据 + 赛季列表，一次请求拿全）
            // 老客户端继续用 /api/banks、/api/seasons，两个接口行为不变
            if (method === 'GET' && path === '/api/bootstrap') {
                return await handleBootstrap(env, origin);
            }

            // GET /api/banks（前端获取题库列表）
            if (method === 'GET' && path === '/api/banks') {
                return await handleGetBanks(env, origin);
            }

            // GET /api/bank/:id（前端获取题库数据）
            if (method === 'GET' && path.startsWith('/api/bank/')) {
                const bankId = path.split('/api/bank/')[1];
                return await handleGetBank(bankId, request, env, origin);
            }

            // POST /api/admin/adjust-stats
            if (method === 'POST' && path === '/api/admin/adjust-stats') {
                return await handleAdminAdjustStats(request, env, origin);
            }

            // POST /api/admin/change-sync-code
            if (method === 'POST' && path === '/api/admin/change-sync-code') {
                return await handleAdminChangeSyncCode(request, env, origin);
            }

            // POST /api/admin/remove-device
            if (method === 'POST' && path === '/api/admin/remove-device') {
                return await handleAdminRemoveDevice(request, env, origin);
            }

            // GET /api/admin/user-cloud-data/:id
            if (method === 'GET' && path.startsWith('/api/admin/user-cloud-data/')) {
                const uid = path.split('/api/admin/user-cloud-data/')[1];
                return await handleAdminUserCloudData(uid, url, env, origin);
            }

            // GET / POST /api/announce（支持 POST 绕过部分网络对 GET 的限制）
            if ((method === 'GET' || method === 'POST') && path === '/api/announce') {
                return await handleGetAnnounce(env, origin);
            }

            // GET /api/admin/operation-logs
            if (method === 'GET' && path === '/api/admin/operation-logs') {
                return await handleAdminOperationLogs(url, env, origin);
            }

            // POST /api/admin/operation-logs
            if (method === 'POST' && path === '/api/admin/operation-logs') {
                return await handleAdminWriteOperationLog(request, env, origin);
            }

            // GET /api/admin/system-status
            if (method === 'GET' && path === '/api/admin/system-status') {
                return await handleAdminSystemStatus(url, env, origin);
            }

            // POST /api/logs - 前端控制台日志上报
            if (method === 'POST' && path === '/api/logs') {
                return await handleLogs(request, env, origin);
            }

            // GET /api/admin/logs - 管理员查看日志
            if (method === 'GET' && path === '/api/admin/logs') {
                return await handleAdminLogs(url, env, origin);
            }

            return error('Not Found', 404, origin);
        } catch (e) {
            // 请求体为空 / 非法 JSON 属于客户端错误，不应报 500
            const msg = String(e && e.message);
            if (e instanceof SyntaxError || /Unexpected token|JSON|not valid/i.test(msg)) {
                return error('请求体不是合法 JSON', 400, origin);
            }
            console.error('Worker error:', e);
            return error('Internal Server Error', 500, origin);
        }
    },

    // 定时清理：客户端日志保留 90 天，过期限流桶直接删除。
    // 由 wrangler.toml 的 [triggers] 每天触发，不占请求路径。
    async scheduled(_event, env, ctx) {
        ctx.waitUntil(
            (async () => {
                try {
                    const cutoff = new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString();
                    const [logs, limits] = await env.DB.batch([
                        env.DB.prepare('DELETE FROM client_logs WHERE created_at < ?').bind(cutoff),
                        env.DB.prepare('DELETE FROM rate_limits WHERE reset_at < ?').bind(
                            Date.now()
                        )
                    ]);
                    console.log(
                        `[Cleanup] client_logs -${logs.meta?.changes ?? 0}, rate_limits -${limits.meta?.changes ?? 0}`
                    );
                } catch (e) {
                    console.error('[Cleanup] 清理失败:', e.message);
                }
            })()
        );
    }
};

// ========== 生成同步码（6位大写字母+数字，排除易混淆字符） ==========
function generateSyncCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 排除 I,O,0,1
    // 同步码是账号的唯一凭证，必须用密码学安全随机数，
    // Math.random 的输出可被预测，会把「猜同步码」变成可行攻击
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    let code = '';
    for (let i = 0; i < 6; i++) {
        code += chars[bytes[i] % chars.length];
    }
    return code;
}

// ========== 管理员操作日志 ==========
async function writeAdminOperationLog(
    env,
    { action, targetType = '', targetId = '', detail = '', ok = true, operator = '' }
) {
    try {
        await env.DB.prepare(
            'INSERT INTO admin_operation_logs (action, target_type, target_id, detail, ok, operator, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
            .bind(
                action,
                targetType,
                targetId,
                detail,
                ok ? 1 : 0,
                operator,
                new Date().toISOString()
            )
            .run();
    } catch (e) {
        console.error('writeAdminOperationLog failed:', e);
    }
}

async function handleAdminOperationLogs(url, env, origin) {
    const deviceId = url.searchParams.get('deviceId') || '';
    const password = url.searchParams.get('password') || '';
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
    const pageSize = Math.min(
        100,
        Math.max(1, parseInt(url.searchParams.get('pageSize') || '20', 10))
    );
    const action = url.searchParams.get('action') || '';
    const targetType = url.searchParams.get('targetType') || '';
    const okFilter = url.searchParams.get('ok') || '';
    const offset = (page - 1) * pageSize;

    let where = '1=1';
    const binds = [];
    if (action) {
        where += ' AND action = ?';
        binds.push(action);
    }
    if (targetType) {
        where += ' AND target_type = ?';
        binds.push(targetType);
    }
    if (okFilter === '1') {
        where += ' AND ok = 1';
    } else if (okFilter === '0') {
        where += ' AND ok = 0';
    }

    const countRow = await env.DB.prepare(
        `SELECT COUNT(*) as cnt FROM admin_operation_logs WHERE ${where}`
    )
        .bind(...binds)
        .first();
    const total = countRow?.cnt || 0;

    const logsResult = await env.DB.prepare(
        `SELECT * FROM admin_operation_logs WHERE ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`
    )
        .bind(...binds, pageSize, offset)
        .all();
    const logs = logsResult?.results || [];

    // Get distinct actions for filter dropdown
    const actionsResult = await env.DB.prepare(
        'SELECT DISTINCT action FROM admin_operation_logs ORDER BY action'
    ).all();
    const actions = (actionsResult?.results || []).map((r) => r.action);

    return json({ ok: true, logs, total, page, pageSize, actions }, 200, origin);
}

async function handleAdminWriteOperationLog(request, env, origin) {
    const body = await request.json().catch(() => ({}));
    const { deviceId, password, action, targetType, targetId, detail, ok } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    if (!action) return error('缺少 action', 400, origin);

    await writeAdminOperationLog(env, {
        action,
        targetType: targetType || '',
        targetId: targetId || '',
        detail:
            typeof detail === 'string'
                ? detail.slice(0, 2000)
                : JSON.stringify(detail || '').slice(0, 2000),
        ok: ok !== false,
        operator: admin.id || admin.initials || ''
    });

    return json({ ok: true }, 200, origin);
}

async function handleAdminSystemStatus(url, env, origin) {
    const deviceId = url.searchParams.get('deviceId') || '';
    const password = url.searchParams.get('password') || '';
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    const status = {};

    // D1 check
    try {
        await env.DB.prepare('SELECT 1').first();
        status.d1 = { ok: true };
    } catch (e) {
        status.d1 = { ok: false, error: e.message };
    }

    // 表计数：一次 batch 拿完，别为 8 张表串行 8 个 D1 往返
    const tableNames = [
        'users',
        'devices',
        'stats',
        'banks',
        'announcements',
        'bank_history',
        'admin_operation_logs',
        'app_config'
    ];
    let tables;
    try {
        const results = await env.DB.batch(
            tableNames.map((name) => env.DB.prepare(`SELECT COUNT(*) as cnt FROM ${name}`))
        );
        tables = results.map((res, i) => ({
            name: tableNames[i],
            count: res.results?.[0]?.cnt ?? -1
        }));
    } catch {
        tables = tableNames.map((name) => ({ name, count: -1 }));
    }
    status.tables = tables;

    const countOf = (name) => tables.find((t) => t.name === name)?.count ?? -1;
    status.logs = {
        ok: countOf('admin_operation_logs') >= 0,
        count: Math.max(0, countOf('admin_operation_logs'))
    };
    status.userCount = Math.max(0, countOf('users'));
    status.bankCount = Math.max(0, countOf('banks'));
    status.announcementCount = Math.max(0, countOf('announcements'));

    status.workerVersion = 'v2';
    status.serverTime = new Date().toISOString();
    status.apiDomain = new URL(url).origin;

    return json({ ok: true, status }, 200, origin);
}

// ========== 注册用户 ==========
async function handleRegister(request, env, origin) {
    const body = await request.json();
    const { deviceId, initials } = body;

    if (!deviceId || typeof deviceId !== 'string' || deviceId.length > 64) {
        return error('无效的设备ID', 400, origin);
    }
    if (!initials || typeof initials !== 'string' || initials.length < 1 || initials.length > 4) {
        return error('姓名首字母需1-4个字符', 400, origin);
    }

    // 检查设备是否已绑定
    const existingDevice = await env.DB.prepare('SELECT user_id FROM devices WHERE device_id = ?')
        .bind(deviceId)
        .first();

    if (existingDevice) {
        // 已绑定：更新姓名首字母
        await env.DB.prepare('UPDATE users SET initials = ? WHERE id = ?')
            .bind(initials.trim().toUpperCase(), existingDevice.user_id)
            .run();
        const user = await env.DB.prepare('SELECT id, initials FROM users WHERE id = ?')
            .bind(existingDevice.user_id)
            .first();
        return json(
            { ok: true, message: '已注册', syncCode: user.id, initials: user.initials },
            200,
            origin
        );
    }

    const now = new Date().toISOString();
    const upperInitials = initials.trim().toUpperCase();

    // 生成唯一同步码：直接以 INSERT 的唯一约束判定冲突，
    // 避免「先查后插」在并发下插入重复码；同时用 batch 保证
    // users 与 devices 要么都成功、要么都不写（否则会留下无设备的孤儿账号）
    let syncCode = null;
    for (let i = 0; i < 10; i++) {
        const candidate = generateSyncCode();
        try {
            await env.DB.batch([
                env.DB.prepare(
                    'INSERT INTO users (id, initials, created_at, created_device) VALUES (?, ?, ?, ?)'
                ).bind(candidate, upperInitials, now, deviceId),
                env.DB.prepare(
                    'INSERT INTO devices (device_id, user_id, bound_at) VALUES (?, ?, ?)'
                ).bind(deviceId, candidate, now)
            ]);
            syncCode = candidate;
            break;
        } catch (e) {
            // 主键冲突 → 换一个码重试；其他错误直接抛出
            if (!/UNIQUE|constraint/i.test(e.message || '')) throw e;
        }
    }

    if (!syncCode) return error('生成同步码失败，请重试', 500, origin);
    return json({ ok: true, syncCode, initials: upperInitials }, 201, origin);
}

// ========== 绑定设备到已有同步码 ==========
async function handleBind(request, env, origin) {
    const body = await request.json();
    const { deviceId, syncCode, localStats } = body;

    if (!deviceId || !syncCode) {
        return error('缺少必要参数', 400, origin);
    }

    // 同步码是 6 位唯一凭证，/api/bind 的 404 会直接告诉攻击者"这个码不存在"，
    // 不限流等于开放爆破。IP 与 deviceId 双计数（D1 持久化，跨 isolate 共享），用尽即 429。
    //
    // 注意顺序：**先查码、只有猜错才计数**——正确码永远放行。
    // 失败计数只惩罚「猜错」；一次猜对就已经是账号归属的终点，拦它不增加安全性，
    // 只会把「手滑 10 次后终于输对」的正常用户关在门外 15 分钟。
    const bindIp = getClientIp(request);

    const code = syncCode.trim().toUpperCase();

    // 验证同步码存在
    const user = await env.DB.prepare('SELECT id, initials FROM users WHERE id = ?')
        .bind(code)
        .first();

    if (!user) {
        // 猜错才计数：IP 与 deviceId 各一条，任一超额即 429。
        // 单条 UPSERT 原子 +1，RETURNING 直接回本次计数，不做读-改-写。
        const keys = [];
        if (bindIp) keys.push(`bind:ip:${bindIp}`);
        if (typeof deviceId === 'string' && deviceId) keys.push(`bind:dev:${deviceId}`);
        const states = await Promise.all(
            keys.map((k) =>
                bumpRateLimit(env, k, BIND_WINDOW_MS, BIND_MAX_FAILS * 2).then((s) => ({
                    k,
                    s
                }))
            )
        );
        let retryMs = 0;
        for (const { s } of states) {
            if (s && s.count > BIND_MAX_FAILS) {
                retryMs = Math.max(retryMs, s.resetAt - Date.now());
            }
        }
        if (retryMs > 0) {
            return tooMany('同步码尝试过于频繁，请 15 分钟后再试', retryMs, origin);
        }
        return error('同步码不存在，请检查后重试', 404, origin);
    }

    // 检查设备是否已绑定其他账号
    const existing = await env.DB.prepare('SELECT user_id FROM devices WHERE device_id = ?')
        .bind(deviceId)
        .first();

    // 已经绑到同一个账号：幂等返回，绝不能再次累加 localStats
    if (existing && existing.user_id === code) {
        return json(
            { ok: true, syncCode: code, initials: user.initials, alreadyBound: true },
            200,
            origin
        );
    }

    if (existing && existing.user_id !== code) {
        // 解绑旧账号（不删除数据）。client_logs 有外键指向 devices，
        // 不清掉的话删设备会失败，换绑也就无法完成。
        await env.DB.batch([
            env.DB.prepare('DELETE FROM client_logs WHERE device_id = ?').bind(deviceId),
            env.DB.prepare('DELETE FROM devices WHERE device_id = ?').bind(deviceId)
        ]);
    }

    // 绑定设备
    const now = new Date().toISOString();
    await env.DB.prepare(
        'INSERT OR REPLACE INTO devices (device_id, user_id, bound_at) VALUES (?, ?, ?)'
    )
        .bind(deviceId, code, now)
        .run();

    // 合并本地答题数据到云端（仅首次绑定且数据合法时）
    if (!existing && Array.isArray(localStats)) {
        const mergeSeason = await resolveActiveSeason(env);
        const stats = localStats.slice(0, 50);
        const batch = [];
        for (const stat of stats) {
            if (!stat || typeof stat.bankId !== 'string' || !stat.bankId) continue;
            const num = (v, max) => {
                const n = Number(v);
                return Number.isFinite(n) && n > 0 ? Math.min(Math.trunc(n), max) : 0;
            };
            batch.push(
                env.DB.prepare(
                    `
                    INSERT INTO stats (user_id, bank_id, season_id, bank_name, answered, correct, duration, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(user_id, bank_id, season_id) DO UPDATE SET
                        answered = stats.answered + excluded.answered,
                        correct = stats.correct + excluded.correct,
                        duration = stats.duration + excluded.duration,
                        updated_at = excluded.updated_at
                `
                ).bind(
                    code,
                    stat.bankId,
                    mergeSeason.id,
                    String(stat.bankName || '').slice(0, 100),
                    num(stat.answered, 100000),
                    num(stat.correct, 100000),
                    num(stat.duration, 10000000),
                    now
                )
            );
        }
        if (batch.length) await env.DB.batch(batch);
    }

    // 成功路径不写库（限流表的读写只发生在失败/超额时）；计数随窗口自然过期。
    return json({ ok: true, syncCode: code, initials: user.initials }, 200, origin);
}

// ========== 查询用户 ==========
async function handleGetUser(did, env, origin) {
    const device = await env.DB.prepare('SELECT user_id FROM devices WHERE device_id = ?')
        .bind(did)
        .first();

    if (!device) {
        return json({ ok: false, registered: false }, 200, origin);
    }

    const user = await env.DB.prepare('SELECT id, initials, created_at FROM users WHERE id = ?')
        .bind(device.user_id)
        .first();

    return json(
        { ok: true, registered: true, user: { syncCode: user.id, initials: user.initials } },
        200,
        origin
    );
}

// ========== 同步答题数据 ==========
async function handleSync(request, env, origin) {
    const body = await request.json();
    const { deviceId, bankId, bankName, answered, correct, duration } = body;

    if (typeof deviceId !== 'string' || !deviceId || typeof bankId !== 'string' || !bankId) {
        return error('缺少必要参数', 400, origin);
    }
    if (bankId.length > 64) return error('bankId 过长', 400, origin);

    // 数值必须能转成数字且有上限，否则排行榜可被一次请求刷到任意值。
    // 负数不再单独判非法（见下方 clamp），统一按 0 处理。
    const toCount = (v, max) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return null;
        return Math.min(Math.trunc(n), max);
    };
    const answeredRaw = toCount(answered ?? 0, 500);
    const correctRaw = toCount(correct ?? 0, 500);
    const durationRaw = toCount(duration ?? 0, 36000);
    if (answeredRaw === null || correctRaw === null || durationRaw === null) {
        return error('统计数据必须是非负数字', 400, origin);
    }
    // 前端删除错题后游标不重置，会算出 answered<=0 而 correct>0 的增量。
    // 旧逻辑在这里返回 400，前端失败队列因此永久卡住（F-3：失败条目每次同步重发、永不消亡）。
    // 改为夹到「不会产生非法累加」的最小增量并照常 200：非法部分不落库（0/0），
    // 客户端拿到 200 就能把这条增量从队列里消费掉。
    // 正常增量（三项非负且 correct<=answered）的落库值与旧行为完全一致。
    const clamped =
        answeredRaw < 0 || correctRaw < 0 || durationRaw < 0 || correctRaw > answeredRaw;
    const answeredDelta = Math.max(0, answeredRaw);
    const correctDelta = Math.min(Math.max(0, correctRaw), answeredDelta);
    const durationDelta = Math.max(0, durationRaw);

    const userId = await resolveUser(deviceId, env);
    if (!userId) return error('设备未注册', 400, origin);

    // 检查用户是否被封禁
    const isBanned = await checkUserBanned(userId, env);
    if (isBanned) return error('账号已被封禁，无法同步数据', 403, origin);

    const now = new Date().toISOString();
    // 赛季只由服务端解析，客户端传什么都会被忽略（防改本地时间往旧赛季刷分）
    const season = await resolveActiveSeason(env);
    await env.DB.prepare(
        `
        INSERT INTO stats (user_id, bank_id, season_id, bank_name, answered, correct, duration, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, bank_id, season_id) DO UPDATE SET
            answered = stats.answered + excluded.answered,
            correct = stats.correct + excluded.correct,
            duration = stats.duration + excluded.duration,
            bank_name = excluded.bank_name,
            updated_at = excluded.updated_at
    `
    )
        .bind(
            userId,
            bankId,
            season.id,
            String(bankName || '').slice(0, 100),
            answeredDelta,
            correctDelta,
            durationDelta,
            now
        )
        .run();

    // clamped 只是可观测标记：老客户端只判断响应非空，不受影响
    return json(clamped ? { ok: true, clamped: true } : { ok: true }, 200, origin);
}

// ========== 同步设置 ==========
async function handleSyncSettings(request, env, origin) {
    const body = await request.json();
    const { deviceId, settings } = body;

    if (!deviceId || !settings) return error('缺少参数', 400, origin);

    const userId = await resolveUser(deviceId, env);
    if (!userId) return error('设备未注册', 400, origin);

    // 检查用户是否被封禁
    const isBanned = await checkUserBanned(userId, env);
    if (isBanned) return error('账号已被封禁', 403, origin);

    const now = new Date().toISOString();
    await env.DB.prepare('UPDATE users SET settings = ?, last_sync_at = ? WHERE id = ?')
        .bind(JSON.stringify(settings), now, userId)
        .run();

    return json({ ok: true }, 200, origin);
}

// ========== 同步进度 ==========
async function handleSyncProgress(request, env, origin) {
    const body = await request.json();
    const { deviceId, progress } = body;

    if (!deviceId || !progress) return error('缺少参数', 400, origin);

    const userId = await resolveUser(deviceId, env);
    if (!userId) return error('设备未注册', 400, origin);

    // 检查用户是否被封禁
    const isBanned = await checkUserBanned(userId, env);
    if (isBanned) return error('账号已被封禁', 403, origin);

    const now = new Date().toISOString();
    await env.DB.prepare('UPDATE users SET progress = ?, last_sync_at = ? WHERE id = ?')
        .bind(JSON.stringify(progress), now, userId)
        .run();

    return json({ ok: true }, 200, origin);
}

// ========== 同步收藏 ==========
async function handleSyncBookmarks(request, env, origin) {
    const body = await request.json();
    const { deviceId, bookmarks } = body;

    if (!deviceId || !bookmarks) return error('缺少参数', 400, origin);

    const userId = await resolveUser(deviceId, env);
    if (!userId) return error('设备未注册', 400, origin);

    // 检查用户是否被封禁
    const isBanned = await checkUserBanned(userId, env);
    if (isBanned) return error('账号已被封禁', 403, origin);

    const now = new Date().toISOString();
    await env.DB.prepare('UPDATE users SET bookmarks = ?, last_sync_at = ? WHERE id = ?')
        .bind(JSON.stringify(bookmarks), now, userId)
        .run();

    return json({ ok: true }, 200, origin);
}

// ========== 获取云端数据 ==========
async function handleGetCloudData(did, env, origin) {
    const userId = await resolveUser(did, env);
    if (!userId) return json({ ok: false }, 200, origin);

    const user = await env.DB.prepare(
        'SELECT id, initials, settings, progress, bookmarks, last_sync_at, banned, is_admin FROM users WHERE id = ?'
    )
        .bind(userId)
        .first();

    if (!user) return json({ ok: false }, 200, origin);

    let settings = {};
    let progress = {};
    let bookmarks = {};
    try {
        settings = JSON.parse(user.settings || '{}');
    } catch {
        /* 容错：解析失败时沿用默认值 */
    }
    try {
        progress = JSON.parse(user.progress || '{}');
    } catch {
        /* 容错：解析失败时沿用默认值 */
    }
    try {
        bookmarks = JSON.parse(user.bookmarks || '{}');
    } catch {
        /* 容错：解析失败时沿用默认值 */
    }

    return json(
        {
            ok: true,
            user: {
                // 前端据 syncCode 纠正本地可能已过期的同步码（设备被重新绑定后会不一致）
                syncCode: user.id,
                initials: user.initials,
                banned: user.banned || 0,
                is_admin: user.is_admin || 0
            },
            settings,
            progress,
            bookmarks,
            lastSyncAt: user.last_sync_at
        },
        200,
        origin
    );
}

// ========== 赛季 ==========
// 赛季 id 只由服务端解析，绝不接受客户端传入（否则可以往任意赛季刷分）。
const SEASON_ID_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;
const SEASON_FALLBACK_ID = 'legacy';

// 按名字猜一个建议 id（管理员可以改）
function suggestSeasonId(name) {
    const text = String(name || '');
    const year = (text.match(/(\d{4})/) || [])[1] || String(new Date().getFullYear());
    const map = [
        ['春', 'spring'],
        ['夏', 'summer'],
        ['秋', 'fall'],
        ['冬', 'winter']
    ];
    for (const [cn, en] of map) {
        if (text.includes(cn)) return `${year}-${en}`;
    }
    return `season-${Date.now().toString(36)}`;
}

// 当前赛季：没有 active 时兜底到最近创建的赛季并记 error，绝不让所有人同步失败
async function resolveActiveSeason(env) {
    try {
        const active = await env.DB.prepare(
            'SELECT id, name FROM seasons WHERE is_active = 1 LIMIT 1'
        ).first();
        if (active) return active;
        const latest = await env.DB.prepare(
            'SELECT id, name FROM seasons ORDER BY created_at DESC LIMIT 1'
        ).first();
        if (latest) {
            console.error('[Season] 没有 active 赛季，兜底使用最近赛季:', latest.id);
            return latest;
        }
        return { id: SEASON_FALLBACK_ID, name: '历史数据（赛季制度上线前）' };
    } catch (e) {
        // 0006 未执行时 seasons 表不存在：按 legacy 继续，保证老客户端仍能同步
        console.error('[Season] 读取赛季失败，按 legacy 处理:', e.message);
        return { id: SEASON_FALLBACK_ID, name: '历史数据（赛季制度上线前）' };
    }
}

// 排行榜用：解析 season 参数（不传 = active）
async function resolveSeasonParam(env, raw) {
    const value = (raw || '').trim();
    if (!value || value === 'active') return { season: await resolveActiveSeason(env) };
    if (!SEASON_ID_RE.test(value)) return { error: '赛季参数不合法' };
    try {
        const row = await env.DB.prepare('SELECT id, name FROM seasons WHERE id = ?')
            .bind(value)
            .first();
        if (!row) return { error: '赛季不存在' };
        return { season: row };
    } catch (e) {
        console.error('[Season] 查询赛季失败:', e.message);
        return { error: '赛季不可用' };
    }
}

// 公开只读：排行榜页用它渲染「当前赛季 + 历史赛季」切换。
// 只给 id/name/is_active 三个字段——累计答题数那类属于后台口径，公开接口不下发。
// 缓存 30 秒：激活赛季后最多半分钟生效，够用又不会把请求压到 D1。
async function handleGetSeasons(env, origin) {
    try {
        const { results } = await env.DB.prepare(
            'SELECT id, name, is_active FROM seasons ORDER BY is_active DESC, id DESC'
        ).all();
        const seasons = (results || []).map((row) => ({
            id: row.id,
            name: row.name,
            is_active: !!row.is_active
        }));
        return json({ ok: true, seasons }, 200, origin, 30);
    } catch (e) {
        // 0006 尚未执行（seasons 表不存在）时不能让排行榜页 500：
        // 返回空列表，前端会自动降级成「只显示当前赛季、不渲染切换器」
        console.error('[Season] 公开赛季列表读取失败:', e.message);
        return json({ ok: true, seasons: [] }, 200, origin, 30);
    }
}

// ========== 排行榜 ==========
async function handleLeaderboard(url, env, origin) {
    const sort = url.searchParams.get('sort') || 'answered';
    // parseInt('-1') 是 -1，而 SQLite 的 LIMIT -1 表示「不限制」——
    // 必须夹在正区间，否则一次请求会导出全站用户
    const rawLimit = parseInt(url.searchParams.get('limit') || '50', 10);
    const limit = Math.max(1, Math.min(Number.isFinite(rawLimit) ? rawLimit : 50, 100));
    const deviceId = url.searchParams.get('deviceId') || '';

    const seasonResult = await resolveSeasonParam(env, url.searchParams.get('season'));
    if (seasonResult.error) return error(seasonResult.error, 404, origin);
    const season = seasonResult.season;

    const sortMap = {
        answered: 'total_answered DESC',
        accuracy:
            'CASE WHEN total_answered > 0 THEN CAST(total_correct AS REAL) / total_answered ELSE 0 END DESC',
        duration: 'total_duration DESC'
    };
    const orderBy = sortMap[sort] || sortMap['answered'];

    const { results } = await env.DB.prepare(
        `
        SELECT 
            u.id as sync_code,
            u.initials,
            SUM(s.answered) as total_answered,
            SUM(s.correct) as total_correct,
            SUM(s.duration) as total_duration,
            MAX(s.updated_at) as last_active
        FROM users u
        INNER JOIN stats s ON u.id = s.user_id AND s.season_id = ?
        WHERE u.banned = 0 OR u.banned IS NULL
        GROUP BY u.id
        ORDER BY ${orderBy}
        LIMIT ?
    `
    )
        .bind(season.id, limit)
        .all();

    // 不再下发 syncCode：它是账号绑定凭证，公开排行榜等于公开全部账号。
    // 前端「是否我」改由 isMe 标记，服务端用请求里的 deviceId 判定。
    const leaderboard = results.map((row, index) => ({
        rank: index + 1,
        isMe: false,
        initials: row.initials,
        answered: row.total_answered,
        correct: row.total_correct,
        accuracy:
            row.total_answered > 0 ? Math.round((row.total_correct / row.total_answered) * 100) : 0,
        duration: row.total_duration,
        lastActive: row.last_active
    }));

    // 查当前用户
    let currentUser = null;
    if (deviceId) {
        const userId = await resolveUser(deviceId, env);
        if (userId) {
            // 响应里已剥掉 syncCode，只能按原始查询结果的行序下标定位自己
            const idx = results.findIndex((r) => r.sync_code === userId);
            if (idx >= 0) {
                leaderboard[idx].isMe = true;
                currentUser = { ...leaderboard[idx], syncCode: userId };
            } else {
                const userStats = await env.DB.prepare(
                    `
                    SELECT SUM(answered) as ta, SUM(correct) as tc, SUM(duration) as td
                    FROM stats WHERE user_id = ? AND season_id = ?
                `
                )
                    .bind(userId, season.id)
                    .first();

                if (userStats && userStats.ta > 0) {
                    const rankResult = await env.DB.prepare(
                        `
                        SELECT COUNT(*) + 1 as rank FROM (
                            SELECT SUM(answered) as total FROM stats
                            WHERE season_id = ? GROUP BY user_id
                            HAVING total > ?
                        )
                    `
                    )
                        .bind(season.id, userStats.ta)
                        .first();

                    const user = await env.DB.prepare('SELECT initials FROM users WHERE id = ?')
                        .bind(userId)
                        .first();
                    currentUser = {
                        rank: rankResult?.rank || '-',
                        syncCode: userId,
                        initials: user?.initials || '',
                        answered: userStats.ta,
                        correct: userStats.tc,
                        accuracy: Math.round((userStats.tc / userStats.ta) * 100),
                        duration: userStats.td
                    };
                }
            }
        }
    }

    let statsData = null;
    if (url.searchParams.get('stats') === '1') {
        const todayChina = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);

        const totalActiveResult = await env.DB.prepare(
            `
            SELECT COUNT(DISTINCT s.user_id) as cnt
            FROM stats s
            INNER JOIN users u ON s.user_id = u.id
            WHERE s.season_id = ? AND (u.banned = 0 OR u.banned IS NULL)
        `
        )
            .bind(season.id)
            .first();

        const todayActiveResult = await env.DB.prepare(
            `
            SELECT COUNT(DISTINCT s.user_id) as cnt
            FROM stats s
            INNER JOIN users u ON s.user_id = u.id
            WHERE s.season_id = ? AND (u.banned = 0 OR u.banned IS NULL) AND date(s.updated_at, '+8 hours') = ?
        `
        )
            .bind(season.id, todayChina)
            .first();

        const { results: recentResults } = await env.DB.prepare(
            `
            SELECT u.initials, MAX(s.updated_at) as last_active
            FROM users u
            INNER JOIN stats s ON u.id = s.user_id AND s.season_id = ?
            WHERE u.banned = 0 OR u.banned IS NULL
            GROUP BY u.id
            ORDER BY last_active DESC
            LIMIT 5
        `
        )
            .bind(season.id)
            .all();

        statsData = {
            totalActiveCount: totalActiveResult?.cnt || 0,
            todayActiveCount: todayActiveResult?.cnt || 0,
            recentActiveUsers: (recentResults || []).map((row) => ({
                initials: row.initials,
                lastActive: row.last_active
            }))
        };
    }

    // season 字段让前端能显示「当前在看哪个赛季」；老前端忽略即可
    return json(
        {
            ok: true,
            season: { id: season.id, name: season.name },
            leaderboard,
            currentUser,
            statsData
        },
        200,
        origin
    );
}

// ========== 工具函数：设备ID → 用户ID ==========
async function resolveUser(deviceId, env) {
    const device = await env.DB.prepare('SELECT user_id FROM devices WHERE device_id = ?')
        .bind(deviceId)
        .first();
    return device?.user_id || null;
}

// 检查用户是否被封禁
async function checkUserBanned(userId, env) {
    const user = await env.DB.prepare('SELECT banned FROM users WHERE id = ?').bind(userId).first();
    return user?.banned === 1;
}

// 管理员密码哈希。
// 优先读 Wrangler Secret ADMIN_PASSWORD_HASH（可用 `wrangler secret put` 轮换，无需发版）；
// 回退到内置值只为兼容尚未配置 Secret 的既有部署。
const LEGACY_ADMIN_PASSWORD_HASH =
    'd3d992d0cc2665e268f050a58f295082da162c4e1663f7f6ee4f0ebd8f540e2a';

async function sha256(str) {
    const data = new TextEncoder().encode(str);
    const hash = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hash))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
}

// 恒定时间比较，避免按字节提前返回带来的时序差异
function timingSafeEqual(a, b) {
    const x = String(a);
    const y = String(b);
    if (x.length !== y.length) return false;
    let diff = 0;
    for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
    return diff === 0;
}

// 管理员登录限速：按客户端 IP 计数（原来按 deviceId，换个 deviceId 就全新计数），
// 计数落在 D1（内存版线上被 isolate 分摊，实测不生效）。
// 全局失败量仍然统计，但**不用来全站封锁**（那会被拿来打后台 DoS），而是用来收紧单 IP 阈值：
// 全站失败量异常时单 IP 阈值从 8 收紧到 5，干净 IP 仍然看到 8，不存在锁死后台的风险。
const ADMIN_MAX_FAILS = 8;
const ADMIN_GLOBAL_MAX_FAILS = 300;
const ADMIN_ATTACK_MAX_FAILS = 5;
const ADMIN_COOLDOWN_MS = 15 * 60 * 1000;

// 单 IP 阈值：读全局桶（只读，不写库）
async function adminPerIpLimit(env) {
    const global = await peekRateLimit(env, 'admin:global');
    if (global && global.count >= ADMIN_GLOBAL_MAX_FAILS) return ADMIN_ATTACK_MAX_FAILS;
    return ADMIN_MAX_FAILS;
}

// 失败才写库：全局桶 + IP 桶 + 设备桶（设备桶只用于取证，判定用 IP）
async function recordAdminLoginFail(env, ip, deviceId) {
    const jobs = [
        bumpRateLimit(env, 'admin:global', ADMIN_COOLDOWN_MS, ADMIN_GLOBAL_MAX_FAILS * 2)
    ];
    if (ip) jobs.push(bumpRateLimit(env, `admin:ip:${ip}`, ADMIN_COOLDOWN_MS, ADMIN_MAX_FAILS * 2));
    if (deviceId) jobs.push(bumpRateLimit(env, `admin:dev:${deviceId}`, ADMIN_COOLDOWN_MS));
    await Promise.all(jobs);
}

// /api/bind 的同步码爆破防护（D1 持久计数）：IP 与 deviceId 双桶，15 分钟内累计失败 10 次即 429。
// 只累计**失败**（码不存在）；成功路径不写库。
const BIND_MAX_FAILS = 10;
const BIND_WINDOW_MS = 15 * 60 * 1000;

// /api/ai/explain 配额（D1 持久计数）：IP 每小时 300 次；请求体带 deviceId 时再叠一层每设备 10 次。
// 仓库里的前端（aiExplain.js:642-657）目前不带 deviceId，所以**不强制**，旧前端不会被拒。
// 注意：这是唯一「成功也计数」的限流——它限的就是成功调用（每次成功都花上游的钱），
// 不能套用「成功不写库」，否则配额永远不会触发。
const AI_MAX_PER_HOUR_IP = 300;
const AI_MAX_PER_HOUR_DEVICE = 10;
const AI_QUOTA_WINDOW_MS = 60 * 60 * 1000;

// ========== 工具函数：验证管理员 ==========
async function requireAdmin(deviceId, password, env) {
    if (!deviceId || !password) return null;
    const ip = env?.__clientIp || '';

    const expected = env?.ADMIN_PASSWORD_HASH || LEGACY_ADMIN_PASSWORD_HASH;
    if (!timingSafeEqual(await sha256(password), expected)) {
        await recordAdminLoginFail(env, ip, deviceId);
        return null;
    }
    // 密码正确即放行：成功请求不写库（IP 桶由路由层的 peek 判定）

    const userId = await resolveUser(deviceId, env);
    if (!userId) return null;
    const user = await env.DB.prepare('SELECT id, initials, is_admin FROM users WHERE id = ?')
        .bind(userId)
        .first();
    return user?.is_admin ? user : null;
}

// ========== 管理员：赛季管理 ==========
async function handleAdminSeasons(url, env, origin) {
    const deviceId = url.searchParams.get('deviceId') || '';
    const password = url.searchParams.get('password') || '';
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    try {
        const { results } = await env.DB.prepare(
            `SELECT s.id, s.name, s.start_date, s.end_date, s.is_active, s.created_at,
                    (SELECT COUNT(*) FROM stats st WHERE st.season_id = s.id) AS stat_rows,
                    (SELECT COALESCE(SUM(st.answered), 0) FROM stats st WHERE st.season_id = s.id) AS total_answered
             FROM seasons s
             ORDER BY s.is_active DESC, s.created_at DESC`
        ).all();
        return json(
            {
                ok: true,
                activeSeason: await resolveActiveSeason(env),
                seasons: results || []
            },
            200,
            origin
        );
    } catch (e) {
        return error('读取赛季失败: ' + e.message, 500, origin);
    }
}

async function handleAdminCreateSeason(request, env, origin) {
    const body = await request.json();
    const { deviceId, password, name, startDate, endDate } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    if (typeof name !== 'string' || !name.trim() || name.length > 40) {
        return error('赛季名称必填且不超过 40 字', 400, origin);
    }
    const trimmed = name.trim();
    const id = String(body.id || suggestSeasonId(trimmed))
        .trim()
        .toLowerCase();
    if (!SEASON_ID_RE.test(id)) {
        return error('赛季 id 只能是小写字母、数字、连字符，2-32 位', 400, origin);
    }

    try {
        const exists = await env.DB.prepare('SELECT id FROM seasons WHERE id = ?').bind(id).first();
        if (exists) return error('该赛季 id 已存在', 409, origin);

        const now = new Date().toISOString();
        await env.DB.prepare(
            'INSERT INTO seasons (id, name, start_date, end_date, is_active, created_at) VALUES (?, ?, ?, ?, 0, ?)'
        )
            .bind(id, trimmed, startDate || null, endDate || null, now)
            .run();

        await writeAdminOperationLog(env, {
            action: '创建赛季',
            targetType: 'season',
            targetId: id,
            detail: trimmed,
            operator: admin.id || admin.initials || ''
        });
        return json({ ok: true, id, name: trimmed, isActive: false }, 201, origin);
    } catch (e) {
        return error('创建赛季失败: ' + e.message, 500, origin);
    }
}

async function handleAdminActivateSeason(request, env, origin) {
    const body = await request.json();
    const { deviceId, password, seasonId } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);
    if (!seasonId) return error('缺少 seasonId', 400, origin);

    try {
        const target = await env.DB.prepare('SELECT id, name FROM seasons WHERE id = ?')
            .bind(seasonId)
            .first();
        if (!target) return error('赛季不存在', 404, origin);

        // 两步放同一个 batch（D1 内是事务），避免出现「零个 active」或「两个 active」
        await env.DB.batch([
            env.DB.prepare('UPDATE seasons SET is_active = 0 WHERE is_active = 1'),
            env.DB.prepare('UPDATE seasons SET is_active = 1 WHERE id = ?').bind(seasonId)
        ]);

        const active = await resolveActiveSeason(env);
        await writeAdminOperationLog(env, {
            action: '切换赛季',
            targetType: 'season',
            targetId: seasonId,
            detail: target.name,
            operator: admin.id || admin.initials || ''
        });
        return json({ ok: true, activeSeason: { id: active.id, name: active.name } }, 200, origin);
    } catch (e) {
        return error('切换赛季失败: ' + e.message, 500, origin);
    }
}

// ========== 管理员：查看所有用户 ==========
async function handleAdminUsers(url, env, origin) {
    const deviceId = url.searchParams.get('deviceId') || '';
    const password = url.searchParams.get('password') || '';
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    // 后台列表展示「当前赛季」累计；历史赛季数据不混进来
    const season = await resolveActiveSeason(env);
    const { results } = await env.DB.prepare(
        `
        SELECT 
            u.id, u.initials, u.created_at, u.is_admin, u.banned,
            (SELECT COUNT(*) FROM devices WHERE user_id = u.id) as device_count,
            COALESCE(SUM(s.answered), 0) as total_answered,
            COALESCE(SUM(s.correct), 0) as total_correct,
            COALESCE(SUM(s.duration), 0) as total_duration
        FROM users u
        LEFT JOIN stats s ON u.id = s.user_id AND s.season_id = ?
        GROUP BY u.id
        ORDER BY u.created_at DESC
    `
    )
        .bind(season.id)
        .all();

    return json({ ok: true, users: results }, 200, origin);
}

// ========== 管理员：查看用户详情 ==========
async function handleAdminUserDetail(userId, env, origin) {
    // 注意：此函数不验证密码，由调用方保证
    const user = await env.DB.prepare(
        'SELECT id, initials, created_at, is_admin, banned FROM users WHERE id = ?'
    )
        .bind(userId)
        .first();
    if (!user) return error('用户不存在', 404, origin);

    const devices = await env.DB.prepare(
        'SELECT device_id, bound_at FROM devices WHERE user_id = ?'
    )
        .bind(userId)
        .all();

    const stats = await env.DB.prepare(
        'SELECT season_id, bank_id, bank_name, answered, correct, duration, updated_at FROM stats WHERE user_id = ? ORDER BY season_id'
    )
        .bind(userId)
        .all();

    return json({ ok: true, user, devices: devices.results, stats: stats.results }, 200, origin);
}

// ========== 管理员：删除用户 ==========
async function handleAdminDeleteUser(request, env, origin) {
    const body = await request.json();
    const { deviceId, targetUserId, password } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);
    if (!targetUserId) return error('缺少参数', 400, origin);
    if (targetUserId === admin.id) return error('不能删除自己', 400, origin);

    try {
        // 先删引用方：client_logs → devices → users，否则外键会阻断整批
        await env.DB.batch([
            env.DB.prepare(
                'DELETE FROM client_logs WHERE device_id IN (SELECT device_id FROM devices WHERE user_id = ?)'
            ).bind(targetUserId),
            env.DB.prepare('DELETE FROM stats WHERE user_id = ?').bind(targetUserId),
            env.DB.prepare('DELETE FROM devices WHERE user_id = ?').bind(targetUserId),
            env.DB.prepare('DELETE FROM users WHERE id = ?').bind(targetUserId)
        ]);
    } catch (e) {
        console.error('[Admin] 删除用户失败:', e.message);
        return error('删除失败，请稍后重试', 500, origin);
    }

    await writeAdminOperationLog(env, {
        action: '删除用户',
        targetType: 'user',
        targetId: targetUserId,
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true, message: '已删除' }, 200, origin);
}

// ========== 管理员：重置用户数据 ==========
async function handleAdminResetStats(request, env, origin) {
    const body = await request.json();
    const { deviceId, targetUserId, password } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    await env.DB.prepare('DELETE FROM stats WHERE user_id = ?').bind(targetUserId).run();

    await writeAdminOperationLog(env, {
        action: '重置用户数据',
        targetType: 'user',
        targetId: targetUserId,
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true, message: '数据已重置' }, 200, origin);
}

// ========== 管理员：修改用户信息 ==========
async function handleAdminUpdateUser(request, env, origin) {
    const body = await request.json();
    const { deviceId, password, targetUserId, initials, isAdmin } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    const updates = [];
    const params = [];
    if (initials) {
        updates.push('initials = ?');
        params.push(initials.trim().toUpperCase());
    }
    if (isAdmin !== undefined) {
        updates.push('is_admin = ?');
        params.push(isAdmin ? 1 : 0);
    }
    if (updates.length === 0) return error('无更新内容', 400, origin);

    params.push(targetUserId);
    await env.DB.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`)
        .bind(...params)
        .run();

    await writeAdminOperationLog(env, {
        action: '修改用户',
        targetType: 'user',
        targetId: targetUserId,
        detail: JSON.stringify({ initials, isAdmin }),
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true, message: '已更新' }, 200, origin);
}

// ========== 管理员：封禁/解封用户 ==========
async function handleAdminBanUser(request, env, origin) {
    const body = await request.json();
    const { deviceId, password, targetUserId } = body;
    const banned = body.banned ?? body.ban;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);
    if (targetUserId === admin.id) return error('不能封禁自己', 400, origin);

    await env.DB.prepare('UPDATE users SET banned = ? WHERE id = ?')
        .bind(banned ? 1 : 0, targetUserId)
        .run();

    await writeAdminOperationLog(env, {
        action: banned ? '封禁用户' : '解封用户',
        targetType: 'user',
        targetId: targetUserId,
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true, message: banned ? '已封禁' : '已解封' }, 200, origin);
}

// ========== 管理员：批量封禁/解封 ==========
async function handleAdminBatchBan(request, env, origin) {
    const body = await request.json();
    const { deviceId, password, userIds } = body;
    const banned = body.banned ?? body.ban;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);
    if (!Array.isArray(userIds) || userIds.length === 0)
        return error('缺少 userIds 数组', 400, origin);

    const bannedValue = banned ? 1 : 0;
    const adminId = admin.id || '';
    // 过滤掉自己
    const targets = userIds.filter((id) => id !== adminId);
    if (targets.length === 0) return error('不能封禁自己', 400, origin);

    // 批量更新
    const placeholders = targets.map(() => '?').join(', ');
    await env.DB.prepare(`UPDATE users SET banned = ? WHERE id IN (${placeholders})`)
        .bind(bannedValue, ...targets)
        .run();

    await writeAdminOperationLog(env, {
        action: banned ? '批量封禁' : '批量解封',
        targetType: 'user',
        targetId: targets.join(','),
        detail: `${targets.length}人`,
        operator: admin.initials || adminId
    });

    return json({ ok: true, affected: targets.length }, 200, origin);
}

// ========== 管理员：题库统计 ==========
async function handleAdminBanks(url, env, origin) {
    const deviceId = url.searchParams.get('deviceId') || '';
    const password = url.searchParams.get('password') || '';
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    const season = await resolveActiveSeason(env);
    const { results } = await env.DB.prepare(
        `
        SELECT 
            bank_id,
            bank_name,
            COUNT(DISTINCT user_id) as user_count,
            SUM(answered) as total_answered,
            SUM(correct) as total_correct,
            SUM(duration) as total_duration
        FROM stats
        WHERE season_id = ?
        GROUP BY bank_id
        ORDER BY total_answered DESC
    `
    )
        .bind(season.id)
        .all();

    return json({ ok: true, banks: results }, 200, origin);
}

// ========== 管理员：最近活跃 ==========
async function handleAdminActivity(url, env, origin) {
    const deviceId = url.searchParams.get('deviceId') || '';
    const password = url.searchParams.get('password') || '';
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    const season = await resolveActiveSeason(env);

    const { results } = await env.DB.prepare(
        `
        SELECT 
            u.id, u.initials,
            s.bank_name,
            s.answered, s.correct, s.duration,
            s.updated_at
        FROM stats s
        JOIN users u ON s.user_id = u.id
        WHERE s.season_id = ? AND s.updated_at IS NOT NULL AND s.updated_at != ''
        ORDER BY s.updated_at DESC
        LIMIT 50
    `
    )
        .bind(season.id)
        .all();

    return json({ ok: true, activity: results }, 200, origin);
}

// ========== 管理员：系统概览 ==========
async function handleAdminOverview(url, env, origin) {
    const deviceId = url.searchParams.get('deviceId') || '';
    const password = url.searchParams.get('password') || '';
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    // 今日注册（北京时间）
    const todayChina = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    const todayReg = await env.DB.prepare(
        "SELECT COUNT(*) as cnt FROM users WHERE date(created_at, '+8 hours') = ?"
    )
        .bind(todayChina)
        .first();

    // 今日活跃（有更新记录的，北京时间）
    const season = await resolveActiveSeason(env);
    const todayActive = await env.DB.prepare(
        "SELECT COUNT(DISTINCT user_id) as cnt FROM stats WHERE season_id = ? AND date(updated_at, '+8 hours') = ?"
    )
        .bind(season.id, todayChina)
        .first();

    // 总题库数
    const bankCount = await env.DB.prepare(
        'SELECT COUNT(DISTINCT bank_id) as cnt FROM stats WHERE season_id = ?'
    )
        .bind(season.id)
        .first();

    // 封禁用户数
    const bannedCount = await env.DB.prepare(
        'SELECT COUNT(*) as cnt FROM users WHERE banned = 1'
    ).first();

    // 最近7天注册趋势
    const weekTrend = await env.DB.prepare(
        `
        SELECT SUBSTR(created_at, 1, 10) as day, COUNT(*) as cnt
        FROM users
        WHERE created_at >= DATE('now', '-7 days')
        GROUP BY day
        ORDER BY day
    `
    ).all();

    return json(
        {
            ok: true,
            overview: {
                todayReg: todayReg?.cnt || 0,
                todayActive: todayActive?.cnt || 0,
                bankCount: bankCount?.cnt || 0,
                bannedCount: bannedCount?.cnt || 0,
                weekTrend: weekTrend?.results || []
            }
        },
        200,
        origin
    );
}

// ========== 管理员：发布公告 ==========
async function handleAdminAnnounce(request, env, origin) {
    const body = await request.json();
    const { deviceId, password, content } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);
    if (!content || content.length > 500) return error('公告内容1-500字', 400, origin);

    await env.DB.prepare('INSERT INTO announcements (content, created_at) VALUES (?, ?)')
        .bind(content.trim(), new Date().toISOString())
        .run();

    await writeAdminOperationLog(env, {
        action: '发布公告',
        targetType: 'announcement',
        detail: content.slice(0, 100),
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true, message: '已发布' }, 200, origin);
}

// ========== 公开：获取最新公告 ==========
async function handleGetAnnounce(env, origin) {
    const announce = await env.DB.prepare(
        'SELECT id, content, created_at FROM announcements ORDER BY id DESC LIMIT 1'
    ).first();

    return json({ ok: true, announce }, 200, origin);
}

// ========== 管理员：公告列表 ==========
async function handleAdminListAnnouncements(url, env, origin) {
    const deviceId = url.searchParams.get('deviceId');
    const password = url.searchParams.get('password');
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    const rows = await env.DB.prepare(
        'SELECT id, content, created_at FROM announcements ORDER BY id DESC LIMIT 50'
    ).all();

    return json({ ok: true, announcements: rows.results || [] }, 200, origin);
}

// ========== 管理员：删除公告 ==========
async function handleAdminDeleteAnnouncement(request, env, origin) {
    const body = await request.json();
    const { deviceId, password, id } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);
    if (!id) return error('缺少 id', 400, origin);

    await env.DB.prepare('DELETE FROM announcements WHERE id = ?').bind(id).run();
    await writeAdminOperationLog(env, {
        action: '删除公告',
        targetType: 'announcement',
        targetId: String(id),
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true }, 200, origin);
}

// ========== 管理员：编辑公告 ==========
async function handleAdminEditAnnouncement(request, env, origin) {
    const body = await request.json();
    const { deviceId, password, id, content } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);
    if (!id || !content) return error('缺少参数', 400, origin);
    if (content.length > 500) return error('公告内容不超过500字', 400, origin);

    await env.DB.prepare('UPDATE announcements SET content = ? WHERE id = ?')
        .bind(content.trim(), id)
        .run();
    await writeAdminOperationLog(env, {
        action: '编辑公告',
        targetType: 'announcement',
        targetId: String(id),
        detail: content.slice(0, 100),
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true }, 200, origin);
}

// ========== 管理员：手动调整用户数据 ==========
async function handleAdminAdjustStats(request, env, origin) {
    const body = await request.json();
    const { deviceId, password, targetUserId, bankId, bankName, answered, correct, duration } =
        body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);
    if (!targetUserId || !bankId) return error('缺少参数', 400, origin);
    if (answered !== undefined && typeof answered !== 'number')
        return error('answered 必须为数字', 400, origin);
    if (correct !== undefined && typeof correct !== 'number')
        return error('correct 必须为数字', 400, origin);
    if (duration !== undefined && typeof duration !== 'number')
        return error('duration 必须为数字', 400, origin);

    // 历史赛季只读：显式指定非当前赛季的写入一律拒绝
    const activeSeason = await resolveActiveSeason(env);
    const targetSeason = body.season ? String(body.season) : activeSeason.id;
    if (targetSeason !== activeSeason.id) {
        return error('历史赛季只读，不能写入', 400, origin);
    }

    const now = new Date().toISOString();
    await env.DB.prepare(
        `
        INSERT INTO stats (user_id, bank_id, season_id, bank_name, answered, correct, duration, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, bank_id, season_id) DO UPDATE SET
            answered = stats.answered + excluded.answered,
            correct = stats.correct + excluded.correct,
            duration = stats.duration + excluded.duration,
            updated_at = excluded.updated_at
    `
    )
        .bind(
            targetUserId,
            bankId,
            targetSeason,
            bankName || '',
            answered || 0,
            correct || 0,
            duration || 0,
            now
        )
        .run();

    await writeAdminOperationLog(env, {
        action: '调整用户数据',
        targetType: 'user',
        targetId: targetUserId,
        detail: JSON.stringify({ bankId, answered, correct, duration }),
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true, message: '已调整' }, 200, origin);
}

// ========== 管理员：修改同步码 ==========
async function handleAdminChangeSyncCode(request, env, origin) {
    const body = await request.json();
    const { deviceId, password, targetUserId, newSyncCode } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);
    if (!targetUserId || !newSyncCode) return error('缺少参数', 400, origin);
    if (newSyncCode.length < 4 || newSyncCode.length > 8) return error('同步码4-8位', 400, origin);

    const code = newSyncCode.trim().toUpperCase();
    if (!/^[A-Z0-9]{4,8}$/.test(code)) return error('同步码仅支持大写字母和数字', 400, origin);

    // 检查新同步码是否已存在
    const exists = await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(code).first();
    if (exists) return error('该同步码已被使用', 400, origin);

    // 事务性更新三张表（全部成功或全部回滚）。
    // devices/stats 有指向 users(id) 的外键，D1 默认强制外键，
    // 因此必须在本事务内延迟约束检查，否则改主键必定失败。
    try {
        await env.DB.batch([
            env.DB.prepare('PRAGMA defer_foreign_keys = ON'),
            env.DB.prepare('UPDATE users SET id = ? WHERE id = ?').bind(code, targetUserId),
            env.DB.prepare('UPDATE devices SET user_id = ? WHERE user_id = ?').bind(
                code,
                targetUserId
            ),
            env.DB.prepare('UPDATE stats SET user_id = ? WHERE user_id = ?').bind(
                code,
                targetUserId
            )
        ]);
    } catch (e) {
        console.error('[Admin] 修改同步码失败:', e.message);
        return error('修改失败：该用户存在关联数据，请先解除设备绑定后重试', 409, origin);
    }

    await writeAdminOperationLog(env, {
        action: '修改同步码',
        targetType: 'user',
        targetId: targetUserId,
        detail: `→ ${code}`,
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true, message: '同步码已修改', newCode: code }, 200, origin);
}

// ========== 管理员：解绑设备 ==========
async function handleAdminRemoveDevice(request, env, origin) {
    const body = await request.json();
    const { deviceId, password, targetDeviceId } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);
    if (!targetDeviceId) return error('缺少参数', 400, origin);

    // 检查设备是否存在
    const dev = await env.DB.prepare('SELECT user_id FROM devices WHERE device_id = ?')
        .bind(targetDeviceId)
        .first();
    if (!dev) return error('设备不存在', 404, origin);
    // 检查用户是否还有其他设备
    const count = await env.DB.prepare('SELECT COUNT(*) as cnt FROM devices WHERE user_id = ?')
        .bind(dev.user_id)
        .first();
    if (count.cnt <= 1) return error('该用户只有一个设备，无法解绑', 400, origin);

    try {
        // client_logs 有指向 devices(device_id) 的外键，必须先清掉
        await env.DB.batch([
            env.DB.prepare('DELETE FROM client_logs WHERE device_id = ?').bind(targetDeviceId),
            env.DB.prepare('DELETE FROM devices WHERE device_id = ?').bind(targetDeviceId)
        ]);
    } catch (e) {
        console.error('[Admin] 解绑设备失败:', e.message);
        return error('解绑失败，请稍后重试', 500, origin);
    }

    await writeAdminOperationLog(env, {
        action: '解绑设备',
        targetType: 'user',
        targetId: dev.user_id,
        detail: targetDeviceId,
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true, message: '设备已解绑' }, 200, origin);
}

// ========== 管理员：查看用户云端数据 ==========
async function handleAdminUserCloudData(userId, url, env, origin) {
    const deviceId = url.searchParams.get('deviceId') || '';
    const password = url.searchParams.get('password') || '';
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    const user = await env.DB.prepare(
        'SELECT id, initials, settings, progress, bookmarks, last_sync_at FROM users WHERE id = ?'
    )
        .bind(userId)
        .first();
    if (!user) return error('用户不存在', 404, origin);

    let settings = {},
        progress = {},
        bookmarks = {};
    try {
        settings = JSON.parse(user.settings || '{}');
    } catch {
        /* 容错：解析失败时沿用默认值 */
    }
    try {
        progress = JSON.parse(user.progress || '{}');
    } catch {
        /* 容错：解析失败时沿用默认值 */
    }
    try {
        bookmarks = JSON.parse(user.bookmarks || '{}');
    } catch {
        /* 容错：解析失败时沿用默认值 */
    }

    return json(
        {
            ok: true,
            user: { id: user.id, initials: user.initials, lastSyncAt: user.last_sync_at },
            settings,
            progress,
            bookmarks
        },
        200,
        origin
    );
}

// ==================== 首屏聚合 API ====================

// 与 handleGetBanks / handleGetSeasons 使用同一条 SQL（改字段时两处都要动）。
// 注意：故意不缓存，题目与题库随时会改；聚合只为省掉一次建连，不是缓存层。
const BANKS_LIST_SQL =
    'SELECT id, name, description, category, version, question_count, allowed_modes, enabled, updated_at FROM banks ORDER BY name';
const SEASONS_LIST_SQL = 'SELECT id, name, is_active FROM seasons ORDER BY is_active DESC, id DESC';

// 首屏一次拿到「题库元数据 + 赛季列表」，把两次 DNS/TLS/TTFB 合成一次。
// 响应字段与 /api/banks、/api/seasons 完全一致；两个老接口保持独立、不做任何改动。
async function handleBootstrap(env, origin) {
    const startedAt = Date.now();
    let bankRows = [];
    let seasonRows = [];

    try {
        // batch：一次往返把两条查询都发下去，比串行两次少一个 D1 round trip
        const [banksRes, seasonsRes] = await env.DB.batch([
            env.DB.prepare(BANKS_LIST_SQL),
            env.DB.prepare(SEASONS_LIST_SQL)
        ]);
        bankRows = banksRes.results || [];
        seasonRows = seasonsRes.results || [];
    } catch (e) {
        // 0006 之前的环境没有 seasons 表：batch 会整批失败，降级为只查题库，
        // 首屏不能因为赛季表缺失就整页挂掉（与 /api/seasons 返回空列表的兜底一致）
        console.error('[Bootstrap] 聚合查询失败，降级为只查题库:', e.message);
        try {
            const banksRes = await env.DB.prepare(BANKS_LIST_SQL).all();
            bankRows = banksRes.results || [];
        } catch (e2) {
            console.error('[Bootstrap] 题库列表也读取失败:', e2.message);
        }
    }

    const banks = bankRows.map((b) => ({
        ...b,
        enabled: b.enabled !== 0,
        allowed_modes: safeParseJson(b.allowed_modes, null)
    }));
    const seasons = seasonRows.map((row) => ({
        id: row.id,
        name: row.name,
        is_active: !!row.is_active
    }));

    return json({ ok: true, banks, seasons }, 200, origin, 0, {
        'Server-Timing': `db;dur=${Date.now() - startedAt}`
    });
}

// ==================== 题库管理 API ====================

// 前端：获取题库列表（不含题目详情）
async function handleGetBanks(env, origin) {
    const rows = await env.DB.prepare(
        'SELECT id, name, description, category, version, question_count, allowed_modes, enabled, updated_at FROM banks ORDER BY name'
    ).all();
    // 解析 allowed_modes JSON
    const banks = (rows.results || []).map((b) => ({
        ...b,
        enabled: b.enabled !== 0, // 转为布尔值
        allowed_modes: safeParseJson(b.allowed_modes, null)
    }));
    // 题库启用/禁用需要立即生效，不能缓存列表响应
    return json({ ok: true, banks }, 200, origin);
}

// 前端：获取题库完整数据（含题目）
// 题库内容一律不缓存（改题必须立刻生效），但带 ETag：
// 内容没变时客户端/网关带 If-None-Match 来，只回 304（0 字节），不再下发整包。
async function handleGetBank(bankId, request, env, origin) {
    const queryStart = Date.now();
    const bank = await env.DB.prepare('SELECT * FROM banks WHERE id = ?').bind(bankId).first();
    const dbMs = Date.now() - queryStart;
    if (!bank) return error('题库不存在', 404, origin);
    // 检查题库是否启用
    if (bank.enabled === 0) return error('题库已禁用', 403, origin);

    const questions = safeParseJson(bank.questions_json, []) || [];

    const etag = await contentEtag(
        [
            bank.version,
            bank.updated_at,
            bank.enabled,
            bank.name,
            bank.description,
            bank.category,
            bank.allowed_modes,
            bank.questions_json
        ].join('\u0000')
    );
    const serverTiming = `db;dur=${dbMs}`;

    if (etagMatches(request.headers.get('If-None-Match'), etag)) {
        // 304 不带 body / Content-Type，只回校验信息；缓存策略与 200 一致（不缓存）
        return new Response(null, {
            status: 304,
            headers: {
                ...corsHeaders(origin),
                ETag: etag,
                'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
                Pragma: 'no-cache',
                Expires: '0',
                'Server-Timing': serverTiming
            }
        });
    }

    return json(
        {
            ok: true,
            bank: {
                id: bank.id,
                name: bank.name,
                description: bank.description,
                category: bank.category,
                version: bank.version,
                allowed_modes: safeParseJson(bank.allowed_modes, null),
                questions
            }
        },
        200,
        origin,
        0,
        { ETag: etag, 'Server-Timing': serverTiming }
    );
}

// 管理员：导入/替换题库
async function handleAdminImportBank(request, env, origin) {
    const body = await request.json();
    const { deviceId, password, id, name, description, category, questions, allowed_modes } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);
    if (!id || !name || !questions) return error('缺少参数', 400, origin);

    if (!Array.isArray(questions)) return error('questions 必须是数组', 400, origin);
    if (questions.length > 5000) return error('单次最多导入 5000 题', 400, origin);
    const questionsJson = JSON.stringify(questions);
    if (questionsJson.length > 1_800_000) {
        return error('题库体积过大（超过约 1.8MB），请拆分后导入', 413, origin);
    }
    if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(String(id))) {
        return error('题库 ID 只能是小写字母、数字、下划线或连字符，2-64 位', 400, origin);
    }

    const now = new Date().toISOString();
    const existing = await env.DB.prepare(
        'SELECT version, allowed_modes, enabled, created_at FROM banks WHERE id = ?'
    )
        .bind(id)
        .first();
    const version = existing ? (existing.version || 0) + 1 : 1;
    const modesJson = allowed_modes ? JSON.stringify(allowed_modes) : existing?.allowed_modes || '';
    const enabled = existing ? existing.enabled : 1;
    const createdAt = existing ? existing.created_at : now;

    await env.DB.prepare(
        `
        INSERT OR REPLACE INTO banks (id, name, description, category, version, question_count, questions_json, allowed_modes, enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
    )
        .bind(
            id,
            String(name).slice(0, 100),
            String(description || '').slice(0, 500),
            String(category || '').slice(0, 100),
            version,
            questions.length,
            questionsJson,
            modesJson,
            enabled,
            createdAt,
            now
        )
        .run();

    // 记录历史
    await env.DB.prepare(
        'INSERT INTO bank_history (bank_id, action, detail, operator, created_at) VALUES (?, ?, ?, ?, ?)'
    )
        .bind(id, existing ? 'upload' : 'create', `${questions.length}道题`, admin.id, now)
        .run();

    await writeAdminOperationLog(env, {
        action: existing ? '导入题库' : '创建题库',
        targetType: 'bank',
        targetId: id,
        detail: `${name} (${questions.length}题)`,
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true, version, count: questions.length }, 200, origin);
}

// 管理员：新建空题库
async function handleAdminCreateBank(request, env, origin) {
    const body = await request.json();
    const { deviceId, password, id, name, category } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(id)) {
        return error('题库 ID 只能是小写字母、数字、下划线或连字符，2-64 位', 400, origin);
    }
    if (typeof name !== 'string' || !name.trim() || name.length > 100) {
        return error('题库名称必填且不超过 100 字', 400, origin);
    }

    const existing = await env.DB.prepare('SELECT id FROM banks WHERE id = ?').bind(id).first();
    if (existing) return error('该题库 ID 已存在', 409, origin);

    const now = new Date().toISOString();
    await env.DB.prepare(
        `INSERT INTO banks (id, name, description, category, version, question_count, questions_json, allowed_modes, created_at, updated_at)
         VALUES (?, ?, '', ?, 1, 0, '[]', '', ?, ?)`
    )
        .bind(id, name.trim(), (category || '').toString().slice(0, 50), now, now)
        .run();

    await env.DB.prepare(
        'INSERT INTO bank_history (bank_id, action, detail, operator, created_at) VALUES (?, ?, ?, ?, ?)'
    )
        .bind(id, 'create', '0道题', admin.id || admin.initials || '', now)
        .run();

    await writeAdminOperationLog(env, {
        action: '创建题库',
        targetType: 'bank',
        targetId: id,
        detail: name.trim(),
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true, id, version: 1, count: 0 }, 200, origin);
}

// 管理员：获取单个题库详情
async function handleAdminGetBank(bankId, url, env, origin) {
    const deviceId = url.searchParams.get('deviceId');
    const password = url.searchParams.get('password');
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    const bank = await env.DB.prepare('SELECT * FROM banks WHERE id = ?').bind(bankId).first();
    if (!bank) return error('题库不存在', 404, origin);

    const questions = safeParseJson(bank.questions_json, []) || [];

    return json(
        {
            ok: true,
            bank: {
                ...bank,
                questions,
                questions_json: undefined,
                enabled: bank.enabled !== 0,
                allowed_modes: safeParseJson(bank.allowed_modes, null)
            }
        },
        200,
        origin
    );
}

// 管理员：启用/禁用题库
async function handleAdminToggleBank(bankId, request, env, origin) {
    const body = await request.json();
    const { deviceId, password, enabled } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    const bank = await env.DB.prepare('SELECT id, name FROM banks WHERE id = ?')
        .bind(bankId)
        .first();
    if (!bank) return error('题库不存在', 404, origin);

    const enabledValue = enabled ? 1 : 0;
    const now = new Date().toISOString();

    await env.DB.prepare('UPDATE banks SET enabled = ?, updated_at = ? WHERE id = ?')
        .bind(enabledValue, now, bankId)
        .run();

    // 记录历史
    await env.DB.prepare(
        'INSERT INTO bank_history (bank_id, action, detail, operator, created_at) VALUES (?, ?, ?, ?, ?)'
    )
        .bind(bankId, 'toggle', `${enabled ? '启用' : '禁用'}题库`, admin.id, now)
        .run();

    await writeAdminOperationLog(env, {
        action: enabled ? '启用题库' : '禁用题库',
        targetType: 'bank',
        targetId: bankId,
        detail: bank.name,
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true, enabled: !!enabledValue }, 200, origin);
}

// 管理员：删除题库
async function handleAdminDeleteBank(bankId, request, env, origin) {
    try {
        // 支持从body或URL参数获取认证信息
        let deviceId, password;

        // 尝试从body获取
        try {
            const body = await request.json();
            deviceId = body.deviceId;
            password = body.password;
        } catch {
            // body解析失败，尝试从URL参数获取
            const url = new URL(request.url);
            deviceId = url.searchParams.get('deviceId');
            password = url.searchParams.get('password');
        }

        console.log('删除题库请求:', {
            bankId,
            deviceId: deviceId ? '已提供' : '未提供',
            password: password ? '已提供' : '未提供'
        });

        const admin = await requireAdmin(deviceId, password, env);
        if (!admin) return error('无权限', 403, origin);

        const bank = await env.DB.prepare('SELECT id, name FROM banks WHERE id = ?')
            .bind(bankId)
            .first();
        if (!bank) return error('题库不存在', 404, origin);

        console.log('开始删除题库:', bank.name);

        // 删除题库、历史记录和统计数据（注意顺序：先删子表，再删父表）
        await env.DB.prepare('DELETE FROM stats WHERE bank_id = ?').bind(bankId).run();
        await env.DB.prepare('DELETE FROM bank_history WHERE bank_id = ?').bind(bankId).run();
        await env.DB.prepare('DELETE FROM banks WHERE id = ?').bind(bankId).run();

        await writeAdminOperationLog(env, {
            action: '删除题库',
            targetType: 'bank',
            targetId: bankId,
            detail: bank.name,
            operator: admin.id || admin.initials || ''
        });
        console.log('题库删除成功:', bank.name);
        return json({ ok: true, message: `题库 "${bank.name}" 已删除` }, 200, origin);
    } catch (e) {
        console.error('删除题库失败:', e);
        return error('删除失败: ' + e.message, 500, origin);
    }
}

// 管理员：添加单题
async function handleAdminImportQuestions(bankId, request, env, origin) {
    const body = await request.json();
    const { deviceId, password, questions: newQuestions } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);
    if (!Array.isArray(newQuestions) || newQuestions.length === 0)
        return error('缺少题目数组', 400, origin);

    const bank = await env.DB.prepare('SELECT questions_json, version FROM banks WHERE id = ?')
        .bind(bankId)
        .first();
    if (!bank) return error('题库不存在', 404, origin);

    const questions = safeParseJson(bank.questions_json, []) || [];

    const maxId = questions.reduce((max, q) => Math.max(max, q.id || 0), 0);
    let added = 0;
    const now = new Date().toISOString();

    const TYPE_ALIASES = {
        multi: 'multiple',
        单选题: 'single',
        多选题: 'multiple',
        判断题: 'judge',
        填空题: 'fill',
        简答题: 'essay',
        编程题: 'code'
    };

    newQuestions.forEach((q) => {
        if (!q || typeof q.question !== 'string' || !q.question.trim()) return; // 跳过无效题目
        const type = TYPE_ALIASES[q.type] || q.type || 'single';
        const question = {
            id: maxId + added + 1,
            type,
            category: q.category || '',
            tags: q.tags || [],
            difficulty: q.difficulty || 1,
            question: q.question,
            options: Array.isArray(q.options) ? q.options : [],
            answer: q.answer,
            explanation: q.explanation || ''
        };
        // 可选字段必须原样保留，否则导入会丢图片/代码/记忆提示
        [
            'img',
            'image',
            'answerImg',
            'code',
            'codeLanguage',
            'memoryAid',
            'source',
            'sourceId'
        ].forEach((k) => {
            if (q[k] !== undefined) question[k] = q[k];
        });

        // 规范化选项：只去字母前缀，不能把对象选项 String() 成 [object Object]
        if (question.options.length > 0) {
            question.options = question.options.map((opt) => {
                if (opt && typeof opt === 'object') {
                    return {
                        ...opt,
                        text: String(opt.text ?? '')
                            .replace(/^[A-Z][.、。\s]+/, '')
                            .trim()
                    };
                }
                return String(opt)
                    .replace(/^[A-Z][.、。\s]+/, '')
                    .trim();
            });
        }

        // 规范化答案：多选保留数组（join('') 会把 "A,B" 变成 "AB" 且不可逆），
        // 单选去空格转大写，判断题接受中文/字符串
        if (type === 'multiple' && Array.isArray(question.answer)) {
            question.answer = question.answer.map((a) => String(a).trim().toUpperCase());
        } else if (type === 'single' && typeof question.answer === 'string') {
            question.answer = question.answer.trim().toUpperCase();
        } else if (type === 'judge') {
            const v = question.answer;
            question.answer =
                v === true || v === 'true' || v === '对' || v === '正确' || v === 'A' || v === 1;
        } else if (type === 'fill' && typeof question.answer === 'string') {
            question.answer = [question.answer];
        }

        questions.push(question);
        added++;
    });

    await env.DB.prepare(
        'UPDATE banks SET questions_json = ?, question_count = ?, version = version + 1, updated_at = ? WHERE id = ?'
    )
        .bind(JSON.stringify(questions), questions.length, now, bankId)
        .run();

    await env.DB.prepare(
        'INSERT INTO bank_history (bank_id, action, detail, operator, created_at) VALUES (?, ?, ?, ?, ?)'
    )
        .bind(bankId, 'batch_import', `批量导入 ${added} 题`, admin.id, now)
        .run();

    await writeAdminOperationLog(env, {
        action: '批量导入题目',
        targetType: 'bank',
        targetId: bankId,
        detail: `${added}题`,
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true, added, total: questions.length }, 200, origin);
}

async function handleAdminAddQuestion(bankId, request, env, origin) {
    const body = await request.json();
    const { deviceId, password, question } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);
    if (!question || !question.question) return error('缺少题目内容', 400, origin);

    const bank = await env.DB.prepare('SELECT questions_json, version FROM banks WHERE id = ?')
        .bind(bankId)
        .first();
    if (!bank) return error('题库不存在', 404, origin);

    const questions = safeParseJson(bank.questions_json, []) || [];

    const maxId = questions.reduce((max, q) => Math.max(max, q.id || 0), 0);
    question.id = maxId + 1;
    questions.push(question);

    const now = new Date().toISOString();
    await env.DB.prepare(
        'UPDATE banks SET questions_json = ?, question_count = ?, version = version + 1, updated_at = ? WHERE id = ?'
    )
        .bind(JSON.stringify(questions), questions.length, now, bankId)
        .run();

    await env.DB.prepare(
        'INSERT INTO bank_history (bank_id, action, detail, operator, created_at) VALUES (?, ?, ?, ?, ?)'
    )
        .bind(bankId, 'add_question', `添加: ${question.question.slice(0, 50)}`, admin.id, now)
        .run();

    await writeAdminOperationLog(env, {
        action: '添加题目',
        targetType: 'question',
        targetId: `${bankId}#${question.id}`,
        detail: question.question.slice(0, 80),
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true, id: question.id, count: questions.length }, 200, origin);
}

// 管理员：编辑单题
async function handleAdminEditQuestion(bankId, qid, request, env, origin) {
    const body = await request.json();
    const { deviceId, password, question } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    const bank = await env.DB.prepare('SELECT questions_json FROM banks WHERE id = ?')
        .bind(bankId)
        .first();
    if (!bank) return error('题库不存在', 404, origin);

    const questions = safeParseJson(bank.questions_json, []) || [];

    const idx = questions.findIndex((q) => q.id === qid);
    if (idx === -1) return error('题目不存在', 404, origin);

    questions[idx] = { ...questions[idx], ...question, id: qid };

    const now = new Date().toISOString();
    await env.DB.prepare(
        'UPDATE banks SET questions_json = ?, version = version + 1, updated_at = ? WHERE id = ?'
    )
        .bind(JSON.stringify(questions), now, bankId)
        .run();

    await env.DB.prepare(
        'INSERT INTO bank_history (bank_id, action, detail, operator, created_at) VALUES (?, ?, ?, ?, ?)'
    )
        .bind(
            bankId,
            'edit_question',
            `编辑 #${qid}: ${(question.question || '').slice(0, 50)}`,
            admin.id,
            now
        )
        .run();

    await writeAdminOperationLog(env, {
        action: '编辑题目',
        targetType: 'question',
        targetId: `${bankId}#${qid}`,
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true }, 200, origin);
}

// 管理员：删除单题
async function handleAdminDeleteQuestion(bankId, qid, request, env, origin) {
    const body = await request.json().catch(() => ({}));
    const { deviceId, password } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    const bank = await env.DB.prepare('SELECT questions_json FROM banks WHERE id = ?')
        .bind(bankId)
        .first();
    if (!bank) return error('题库不存在', 404, origin);

    const questions = safeParseJson(bank.questions_json, []) || [];

    const idx = questions.findIndex((q) => q.id === qid);
    if (idx === -1) return error('题目不存在', 404, origin);

    const removed = questions.splice(idx, 1)[0];

    const now = new Date().toISOString();
    await env.DB.prepare(
        'UPDATE banks SET questions_json = ?, question_count = ?, version = version + 1, updated_at = ? WHERE id = ?'
    )
        .bind(JSON.stringify(questions), questions.length, now, bankId)
        .run();

    await env.DB.prepare(
        'INSERT INTO bank_history (bank_id, action, detail, operator, created_at) VALUES (?, ?, ?, ?, ?)'
    )
        .bind(
            bankId,
            'delete_question',
            `删除 #${qid}: ${(removed.question || '').slice(0, 50)}`,
            admin.id,
            now
        )
        .run();

    await writeAdminOperationLog(env, {
        action: '删除题目',
        targetType: 'question',
        targetId: `${bankId}#${qid}`,
        detail: (removed.question || '').slice(0, 80),
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true, count: questions.length }, 200, origin);
}

// 管理员：题库修改历史
async function handleAdminBankHistory(bankId, url, env, origin) {
    const deviceId = url.searchParams.get('deviceId');
    const password = url.searchParams.get('password');
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    const rows = await env.DB.prepare(
        'SELECT * FROM bank_history WHERE bank_id = ? ORDER BY created_at DESC LIMIT 50'
    )
        .bind(bankId)
        .all();

    return json({ ok: true, history: rows.results || [] }, 200, origin);
}

// 管理员：更新题库设置（allowed_modes等）
async function handleAdminUpdateBankSettings(bankId, request, env, origin) {
    const body = await request.json();
    const { deviceId, password, allowed_modes, name, description, category } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    const bank = await env.DB.prepare(
        'SELECT id, name, description, category FROM banks WHERE id = ?'
    )
        .bind(bankId)
        .first();
    if (!bank) return error('题库不存在', 404, origin);

    const now = new Date().toISOString();
    const changes = [];

    // 构建更新字段
    let updateSql = 'UPDATE banks SET updated_at = ?';
    let params = [now];

    // 更新名称
    if (name !== undefined && name !== bank.name) {
        updateSql += ', name = ?';
        params.push(name);
        changes.push(`名称: "${bank.name}" -> "${name}"`);
    }

    // 更新描述
    if (description !== undefined && description !== (bank.description || '')) {
        updateSql += ', description = ?';
        params.push(description);
        changes.push(`描述已更新`);
    }

    // 更新分类
    if (category !== undefined && category !== (bank.category || '')) {
        updateSql += ', category = ?';
        params.push(category);
        changes.push(`分类: "${bank.category || '未分类'}" -> "${category}"`);
    }

    // 更新做题模式
    if (allowed_modes !== undefined) {
        const modesJson = Array.isArray(allowed_modes) ? JSON.stringify(allowed_modes) : '';
        updateSql += ', allowed_modes = ?';
        params.push(modesJson);
        changes.push(`做题模式: ${modesJson || '全部'}`);
    }

    updateSql += ' WHERE id = ?';
    params.push(bankId);

    // 只有有变更时才更新
    if (changes.length > 0) {
        await env.DB.prepare(updateSql)
            .bind(...params)
            .run();

        await env.DB.prepare(
            'INSERT INTO bank_history (bank_id, action, detail, operator, created_at) VALUES (?, ?, ?, ?, ?)'
        )
            .bind(bankId, 'update_settings', changes.join('; '), admin.id, now)
            .run();

        await writeAdminOperationLog(env, {
            action: '更新题库设置',
            targetType: 'bank',
            targetId: bankId,
            detail: changes.join('; '),
            operator: admin.id || admin.initials || ''
        });
    }

    // 查询更新后的数据
    const updated = await env.DB.prepare(
        'SELECT name, description, category, allowed_modes FROM banks WHERE id = ?'
    )
        .bind(bankId)
        .first();

    return json(
        {
            ok: true,
            bank: {
                name: updated.name,
                description: updated.description,
                category: updated.category,
                allowed_modes: safeParseJson(updated.allowed_modes, null)
            }
        },
        200,
        origin
    );
}

// 管理员：上传题库（前端专用接口）
async function handleAdminUploadBank(request, env, origin) {
    const body = await request.json();
    const { deviceId, password, bank, existingId } = body;

    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    if (!bank || !bank.id || !bank.name || !Array.isArray(bank.questions)) {
        return error('题库格式错误：缺少 id/name，或 questions 不是数组', 400, origin);
    }
    if (bank.questions.length > 5000) {
        return error('单次最多上传 5000 题', 400, origin);
    }
    // D1 单行上限约 2MB，超限时写入会以晦涩错误失败
    const questionsJson = JSON.stringify(bank.questions);
    if (questionsJson.length > 1_800_000) {
        return error('题库体积过大（超过约 1.8MB），请拆分后上传', 413, origin);
    }

    const id = String(existingId || bank.id);
    if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(id)) {
        return error('题库 ID 只能是小写字母、数字、下划线或连字符，2-64 位', 400, origin);
    }

    const now = new Date().toISOString();
    const existing = await env.DB.prepare(
        'SELECT version, allowed_modes, enabled, created_at FROM banks WHERE id = ?'
    )
        .bind(id)
        .first();
    const version = existing ? (existing.version || 0) + 1 : 1;
    const modesJson = existing?.allowed_modes || '';
    // 保留启用状态与创建时间：INSERT OR REPLACE 会整行重建，
    // 不显式写回就会把禁用中的题库静默重新启用
    const enabled = existing ? existing.enabled : 1;
    const createdAt = existing ? existing.created_at : now;

    // 处理 categories 字段（前端用 categories，后端用 category）
    const category =
        bank.category || (Array.isArray(bank.categories) ? bank.categories.join(', ') : '');

    await env.DB.prepare(
        `
        INSERT OR REPLACE INTO banks (id, name, description, category, version, question_count, questions_json, allowed_modes, enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
    )
        .bind(
            id,
            String(bank.name).slice(0, 100),
            String(bank.description || '').slice(0, 500),
            String(category).slice(0, 100),
            version,
            bank.questions.length,
            questionsJson,
            modesJson,
            enabled,
            createdAt,
            now
        )
        .run();

    // 记录历史
    await env.DB.prepare(
        'INSERT INTO bank_history (bank_id, action, detail, operator, created_at) VALUES (?, ?, ?, ?, ?)'
    )
        .bind(id, existing ? 'replace' : 'create', `${bank.questions.length}道题`, admin.id, now)
        .run();

    await writeAdminOperationLog(env, {
        action: existing ? '替换题库' : '上传题库',
        targetType: 'bank',
        targetId: id,
        detail: `${bank.name} (${bank.questions.length}题)`,
        operator: admin.id || admin.initials || ''
    });
    return json({ ok: true, version, count: bank.questions.length }, 200, origin);
}

// ========== AI 解读：自动建表 ==========
async function ensureAIConfigTable(env) {
    await env.DB.prepare(
        `
        CREATE TABLE IF NOT EXISTS app_config (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL DEFAULT '',
            updated_at TEXT
        )
    `
    ).run();
}

async function getAIConfigRaw(env) {
    const row = await env.DB.prepare(
        "SELECT value FROM app_config WHERE key = 'ai_config'"
    ).first();
    if (!row) return null;
    try {
        return JSON.parse(row.value);
    } catch {
        return null;
    }
}

async function saveAIConfigRaw(env, config) {
    const now = new Date().toISOString();
    await env.DB.prepare(
        `
        INSERT INTO app_config (key, value, updated_at) VALUES ('ai_config', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `
    )
        .bind(JSON.stringify(config), now)
        .run();
}

// GET /api/ai/config（公开，不暴露 API 密钥）
async function handleGetAIConfig(env, origin) {
    try {
        await ensureAIConfigTable(env);
        const c = await getAIConfigRaw(env);
        if (!c || !c.enabled) {
            return json(
                {
                    ok: true,
                    config: {
                        enabled: false,
                        allowUserOverride: false,
                        hasGlobalKey: false,
                        mode: 'search',
                        provider: 'openai',
                        baseUrl: '',
                        model: ''
                    }
                },
                200,
                origin,
                30
            );
        }
        return json(
            {
                ok: true,
                config: {
                    enabled: !!c.enabled,
                    allowUserOverride: !!c.allowUserOverride,
                    hasGlobalKey: !!(c.apiKey && c.apiKey.length > 0),
                    mode: c.mode || 'search',
                    provider: c.provider || 'openai',
                    baseUrl: c.baseUrl || '',
                    model: c.model || ''
                }
            },
            200,
            origin,
            30
        );
    } catch (e) {
        return error('获取 AI 配置失败: ' + e.message, 500, origin);
    }
}

// GET /api/admin/ai-config（管理员，含密钥标记）
async function handleAdminGetAIConfig(url, env, origin) {
    const deviceId = url.searchParams.get('deviceId') || '';
    const password = url.searchParams.get('password') || '';
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    try {
        await ensureAIConfigTable(env);
        const c = await getAIConfigRaw(env);
        if (!c) {
            return json(
                {
                    ok: true,
                    config: {
                        enabled: false,
                        allowUserOverride: false,
                        hasGlobalKey: false,
                        mode: 'search',
                        provider: 'openai',
                        baseUrl: '',
                        model: '',
                        systemPrompt: '',
                        updatedAt: null
                    }
                },
                200,
                origin
            );
        }
        return json(
            {
                ok: true,
                config: {
                    enabled: !!c.enabled,
                    allowUserOverride: !!c.allowUserOverride,
                    hasGlobalKey: !!(c.apiKey && c.apiKey.length > 0),
                    mode: c.mode || 'search',
                    provider: c.provider || 'openai',
                    baseUrl: c.baseUrl || '',
                    model: c.model || '',
                    systemPrompt: c.systemPrompt || '',
                    updatedAt: c.updatedAt || null
                }
            },
            200,
            origin
        );
    } catch (e) {
        return error('获取 AI 配置失败: ' + e.message, 500, origin);
    }
}

// PUT /api/admin/ai-config（管理员更新）
async function handleAdminUpdateAIConfig(request, env, origin) {
    const body = await request.json();
    const { deviceId, password, config } = body;
    const admin = await requireAdmin(deviceId, password, env);
    if (!admin) return error('无权限', 403, origin);

    if (!config || typeof config !== 'object') return error('缺少 config 参数', 400, origin);

    try {
        await ensureAIConfigTable(env);
        const existing = (await getAIConfigRaw(env)) || {};
        const merged = { ...existing };

        if (config.enabled !== undefined) merged.enabled = !!config.enabled;
        if (config.allowUserOverride !== undefined)
            merged.allowUserOverride = !!config.allowUserOverride;
        if (config.mode !== undefined) merged.mode = config.mode;
        if (config.provider !== undefined) merged.provider = config.provider;
        if (config.baseUrl !== undefined) merged.baseUrl = config.baseUrl;
        if (config.model !== undefined) merged.model = config.model;
        if (config.systemPrompt !== undefined) merged.systemPrompt = config.systemPrompt;
        if (config.clearApiKey) {
            merged.apiKey = '';
        } else if (config.apiKey && config.apiKey.length > 0) {
            merged.apiKey = config.apiKey;
        }
        merged.updatedAt = new Date().toISOString();

        await saveAIConfigRaw(env, merged);
        await writeAdminOperationLog(env, {
            action: '更新AI配置',
            targetType: 'system',
            detail: JSON.stringify({
                enabled: merged.enabled,
                mode: merged.mode,
                provider: merged.provider
            }),
            operator: admin.id || admin.initials || ''
        });
        return json({ ok: true }, 200, origin);
    } catch (e) {
        return error('保存 AI 配置失败: ' + e.message, 500, origin);
    }
}

// POST /api/ai/explain（流式解读）
async function handleAIExplain(request, env, origin) {
    const body = await request.json().catch(() => null);
    if (!body || !body.question) return error('缺少 question 参数', 400, origin);

    const { question, bankName, override } = body;

    // question 会被拼进模型上下文：限制长度，避免超大 payload 烧 token
    if (typeof question !== 'string' || question.length > 8000) {
        return error('question 过长（上限 8000 字符）', 400, origin);
    }

    // 白刷防护（D1 持久计数）：IP 每小时 300 次；请求体带 deviceId 时再叠一层每设备 10 次。
    // **不强制 deviceId**——仓库里的前端（aiExplain.js:642-657）本来就不带，
    // 强制会让所有未刷新前端直接不可用。计数放在 enabled 判断之前，
    // 这样即使 AI 未启用，反复刷也会先被配额挡住。
    const aiIp = getClientIp(request) || 'unknown';
    const aiBuckets = [{ key: `ai:ip:${aiIp}`, limit: AI_MAX_PER_HOUR_IP }];
    if (typeof body.deviceId === 'string' && body.deviceId) {
        aiBuckets.push({
            key: `ai:dev:${body.deviceId.slice(0, 64)}`,
            limit: AI_MAX_PER_HOUR_DEVICE
        });
    }
    // 原子 +1 后取回计数再判定：第 N+1 次超额即 429
    const aiStates = await Promise.all(
        aiBuckets.map((b) =>
            bumpRateLimit(env, b.key, AI_QUOTA_WINDOW_MS, b.limit * 2).then((s) => ({ ...b, s }))
        )
    );
    let aiRetryMs = 0;
    for (const { limit, s } of aiStates) {
        if (s && s.count > limit) aiRetryMs = Math.max(aiRetryMs, s.resetAt - Date.now());
    }
    if (aiRetryMs > 0) {
        return tooMany('AI 解读请求过于频繁，请稍后再试', aiRetryMs, origin);
    }

    const userProvider = override?.provider;
    const userBaseUrl = override?.baseUrl;
    const userApiKey = override?.apiKey;
    const userModel = override?.model;

    try {
        await ensureAIConfigTable(env);
        const globalCfg = (await getAIConfigRaw(env)) || {};

        if (!globalCfg.enabled) return error('AI 解读功能未启用', 403, origin);

        const allowUser = !!globalCfg.allowUserOverride;
        const hasUserKey = allowUser && userApiKey && userApiKey.length > 0;

        const provider = hasUserKey && userProvider ? userProvider : globalCfg.provider || 'openai';
        const baseUrl = (hasUserKey && userBaseUrl ? userBaseUrl : globalCfg.baseUrl || '').replace(
            /\/+$/,
            ''
        );
        // 自定义 baseUrl 会让 Worker 从 Cloudflare 内网发起请求（SSRF）。
        // 只允许 https，并拒绝内网/环回/元数据地址。
        if (hasUserKey && userBaseUrl) {
            let host = '';
            try {
                const u = new URL(baseUrl);
                if (u.protocol !== 'https:')
                    return error('自定义 Base URL 必须是 https', 400, origin);
                host = u.hostname.toLowerCase();
            } catch {
                return error('自定义 Base URL 格式错误', 400, origin);
            }
            const isPrivate =
                /^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|\[?::1\]?$)/.test(host) ||
                /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
                host.endsWith('.internal') ||
                host.endsWith('.local');
            if (isPrivate) return error('不允许指向内网地址', 400, origin);
        }
        const apiKey = hasUserKey ? userApiKey : globalCfg.apiKey || '';
        const model = hasUserKey && userModel ? userModel : globalCfg.model || 'gpt-4o-mini';
        const systemPrompt =
            globalCfg.systemPrompt ||
            `你是一位严谨的辅导老师。根据题目、选项、正确答案和解析，为学生提供详细的讲解。

【核心规则】
1. 明确告诉学生他的作答是否正确
2. 如果学生答错，指出错误原因，讲解为什么正确答案是对的
3. 如果学生答对，肯定回答并补充相关知识点
4. 结合参考解析，用通俗易懂的语言讲解
5. 如果题目本身有问题（如正确答案不在选项中），请指出

【回答格式】
- 判定：答对/答错
- 逐项分析各选项
- 正确答案讲解
- 知识点补充与记忆技巧

回答控制在 300 字以内。`;

        if (!baseUrl) return error('后台未配置 Base URL', 400, origin);
        if (!apiKey) return error('后台未配置 API 密钥', 400, origin);

        let context = `题目：${question}`;
        if (bankName) context += `\n题库：${bankName}`;

        const userMessage = context;

        const encoder = new TextEncoder();
        const stream = new ReadableStream({
            async start(controller) {
                try {
                    if (provider === 'gemini') {
                        const url = `${baseUrl}/models/${model}:streamGenerateContent?key=${apiKey}&alt=sse`;
                        const payload = {
                            contents: [
                                {
                                    role: 'user',
                                    parts: [{ text: systemPrompt + '\n\n' + userMessage }]
                                }
                            ],
                            generationConfig: { temperature: 0.7, maxOutputTokens: 1024 }
                        };
                        const resp = await fetch(url, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify(payload),
                            signal: AbortSignal.timeout(30000)
                        });
                        if (!resp.ok) {
                            await resp.text().catch(() => '');
                            // 不回显上游错误正文：可能含额度、内网信息或密钥片段
                            controller.enqueue(
                                encoder.encode(
                                    `[AI 接口错误 ${resp.status}] 上游服务返回异常，请稍后重试`
                                )
                            );
                            controller.close();
                            return;
                        }
                        const reader = resp.body.getReader();
                        const decoder = new TextDecoder();
                        let buf = '';
                        while (true) {
                            const { done, value } = await reader.read();
                            if (done) break;
                            buf += decoder.decode(value, { stream: true });
                            const lines = buf.split('\n');
                            buf = lines.pop() || '';
                            for (const line of lines) {
                                if (!line.startsWith('data: ')) continue;
                                try {
                                    const d = JSON.parse(line.slice(6));
                                    const text = d.candidates?.[0]?.content?.parts?.[0]?.text;
                                    if (text) controller.enqueue(encoder.encode(text));
                                } catch {
                                    /* 容错：解析失败时沿用默认值 */
                                }
                            }
                        }
                        controller.close();
                    } else {
                        // OpenAI 兼容
                        const url = `${baseUrl}/chat/completions`;
                        const payload = {
                            model,
                            stream: true,
                            messages: [
                                { role: 'system', content: systemPrompt },
                                { role: 'user', content: userMessage }
                            ],
                            temperature: 0.7,
                            max_tokens: 1024
                        };
                        const resp = await fetch(url, {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                Authorization: `Bearer ${apiKey}`
                            },
                            body: JSON.stringify(payload),
                            signal: AbortSignal.timeout(30000)
                        });
                        if (!resp.ok) {
                            await resp.text().catch(() => '');
                            controller.enqueue(
                                encoder.encode(
                                    `[AI 接口错误 ${resp.status}] 上游服务返回异常，请稍后重试`
                                )
                            );
                            controller.close();
                            return;
                        }
                        const reader = resp.body.getReader();
                        const decoder = new TextDecoder();
                        let buf = '';
                        while (true) {
                            const { done, value } = await reader.read();
                            if (done) break;
                            buf += decoder.decode(value, { stream: true });
                            const lines = buf.split('\n');
                            buf = lines.pop() || '';
                            for (const line of lines) {
                                if (!line.startsWith('data: ')) continue;
                                const data = line.slice(6).trim();
                                if (data === '[DONE]') {
                                    controller.close();
                                    return;
                                }
                                try {
                                    const d = JSON.parse(data);
                                    const delta = d.choices?.[0]?.delta || {};
                                    // 思考内容（reasoning_content）
                                    if (delta.reasoning_content) {
                                        controller.enqueue(
                                            encoder.encode(
                                                '\x00[THINK]\x00' +
                                                    delta.reasoning_content +
                                                    '\x00[/THINK]\x00'
                                            )
                                        );
                                    }
                                    // 正式回答
                                    const token = delta.content;
                                    if (token) controller.enqueue(encoder.encode(token));
                                } catch {
                                    /* 容错：解析失败时沿用默认值 */
                                }
                            }
                        }
                        controller.close();
                    }
                } catch (e) {
                    controller.enqueue(encoder.encode(`[错误] ${e.message}`));
                    controller.close();
                }
            }
        });

        return streamText(stream, origin);
    } catch (e) {
        return error('AI 解读失败: ' + e.message, 500, origin);
    }
}

// ========== 前端日志收集 ==========

/**
 * POST /api/logs - 接收前端控制台日志上报
 * 日志字段：deviceId, level, type, message, stack, pageUrl, source, line, col, ua, ts
 * 速率限制：每设备每小时最多 100 条
 */
async function handleLogs(request, env, origin) {
    try {
        const body = await request.json();
        if (!body || !body.logs || !Array.isArray(body.logs)) {
            return json({ ok: false, error: '无效的日志格式' }, 400, origin);
        }

        // deviceId 来自完全公开的接口：必须限字符集与长度，
        // 否则恶意值会进入管理后台表格（曾导致内联 onclick 注入）
        const rawDeviceId = typeof body.deviceId === 'string' ? body.deviceId : '';
        const deviceId = /^[A-Za-z0-9_-]{1,64}$/.test(rawDeviceId) ? rawDeviceId : '';
        if (!deviceId) {
            return json({ ok: false, error: '无效的设备ID' }, 400, origin);
        }
        const logs = body.logs.slice(0, 50);

        // IP 级限流：deviceId 是公开可伪造的，只按设备限流等于没限。
        // 每 IP 每小时 60 批，封顶后 bumpRateLimit 不再写库，攻击流量不会放大。
        const clientIp = getClientIp(request);
        if (clientIp) {
            const ipState = await bumpRateLimit(env, `logs:ip:${clientIp}`, 3600000, 60);
            if (ipState?.capped) {
                return json({ ok: true, dropped: logs.length }, 200, origin);
            }
        }

        // 速率限制检查
        const oneHourAgo = new Date(Date.now() - 3600000).toISOString();
        const recentLogs = await env.DB.prepare(
            'SELECT COUNT(*) as cnt FROM client_logs WHERE device_id = ? AND created_at > ?'
        )
            .bind(deviceId, oneHourAgo)
            .first();

        const recentCount = recentLogs?.cnt || 0;
        const maxAllowed = 100;

        if (recentCount >= maxAllowed) {
            // 超出限制，静默丢弃
            return json({ ok: true, dropped: logs.length }, 200, origin);
        }

        // 计算本次可接受的数量
        const remaining = maxAllowed - recentCount;
        const batch = logs.slice(0, Math.min(logs.length, remaining));

        // 批量插入
        const stmt = env.DB.prepare(
            `INSERT INTO client_logs (device_id, level, type, message, stack, page_url, source, line, col, ua, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );

        const insertBatch = [];
        const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
        // 早期日志条目没有 ua 字段，用请求头兜底，否则线上日志无法定位浏览器
        const requestUa = text(request.headers.get('User-Agent') || '', 500);
        const int = (v) => {
            const n = Number(v);
            return Number.isFinite(n) ? Math.trunc(n) : 0;
        };
        // 客户端时间戳不可信（可伪造排序、可塞入任意字符串），
        // 仅在格式合法且落在合理区间内时采用，否则用服务端时间
        const serverNow = new Date().toISOString();
        const safeTs = (ts) => {
            if (typeof ts !== 'string' || ts.length > 40) return serverNow;
            const t = Date.parse(ts);
            if (Number.isNaN(t)) return serverNow;
            const drift = Math.abs(Date.now() - t);
            return drift > 7 * 24 * 3600 * 1000 ? serverNow : new Date(t).toISOString();
        };
        for (const log of batch) {
            if (!log || typeof log !== 'object') continue;
            insertBatch.push(
                stmt.bind(
                    deviceId,
                    text(log.level, 10) || 'log',
                    text(log.type, 20) || 'console',
                    text(log.message, 1000),
                    text(log.stack, 2000),
                    text(log.pageUrl, 500),
                    text(log.source, 500),
                    int(log.line),
                    int(log.col),
                    text(log.ua, 500) || requestUa,
                    safeTs(log.ts)
                )
            );
        }

        if (insertBatch.length > 0) {
            try {
                await env.DB.batch(insertBatch);
            } catch (e) {
                // 旧库可能仍带 client_logs -> devices 外键（新库已去掉）。
                // 匿名日志不该以 500 阻塞客户端，直接确认丢弃，避免前端反复重试同一批。
                console.error('[Logs] 写入失败，已丢弃本批:', e.message);
                return json({ ok: true, received: 0, dropped: batch.length }, 200, origin);
            }
        }

        return json(
            { ok: true, received: batch.length, dropped: logs.length - batch.length },
            200,
            origin
        );
    } catch (e) {
        console.error('[Logs] 处理错误:', e.message);
        return json({ ok: false, error: '处理失败' }, 500, origin);
    }
}

/**
 * GET /api/admin/logs - 管理员查看前端日志
 * 查询参数：
 *   - deviceId: 按设备筛选（可选）
 *   - level: 按级别筛选 error/warn（可选）
 *   - limit: 每页条数（默认 50，最大 200）
 *   - offset: 偏移量（默认 0）
 */
async function handleAdminLogs(url, env, origin) {
    const filterDeviceId = url.searchParams.get('filterDeviceId') || '';
    const level = url.searchParams.get('level') || '';
    const type = url.searchParams.get('type') || '';
    const keyword = url.searchParams.get('keyword') || '';
    const timeStart = url.searchParams.get('timeStart') || '';
    const timeEnd = url.searchParams.get('timeEnd') || '';
    const userName = url.searchParams.get('userName') || '';
    const rawLimit = parseInt(url.searchParams.get('limit'), 10);
    const limit = Math.max(1, Math.min(Number.isFinite(rawLimit) ? rawLimit : 50, 200));
    const rawOffset = parseInt(url.searchParams.get('offset'), 10);
    const offset = Math.max(0, Number.isFinite(rawOffset) ? rawOffset : 0);

    // 验证管理员权限
    const pwd = url.searchParams.get('password') || '';
    const did = url.searchParams.get('deviceId') || '';

    try {
        // 验证管理员
        const admin = await requireAdmin(did, pwd, env);
        if (!admin) return error('无权限', 403, origin);

        let query = `
            SELECT cl.*, u.initials AS user_name, u.id AS sync_code
            FROM client_logs cl
            LEFT JOIN devices d ON cl.device_id = d.device_id
            LEFT JOIN users u ON d.user_id = u.id
            WHERE 1=1`;
        const params = [];

        if (filterDeviceId) {
            query += ' AND cl.device_id = ?';
            params.push(filterDeviceId);
        }
        if (level) {
            query += ' AND cl.level = ?';
            params.push(level);
        }
        if (type) {
            query += ' AND cl.type = ?';
            params.push(type);
        }
        if (keyword) {
            query += ' AND cl.message LIKE ?';
            params.push('%' + keyword + '%');
        }
        if (timeStart) {
            query += ' AND cl.created_at >= ?';
            params.push(timeStart);
        }
        if (timeEnd) {
            query += ' AND cl.created_at <= ?';
            params.push(timeEnd);
        }
        if (userName) {
            query += ' AND u.initials LIKE ?';
            params.push('%' + userName + '%');
        }

        query += ' ORDER BY cl.created_at DESC LIMIT ? OFFSET ?';
        params.push(limit, offset);

        const { results } = await env.DB.prepare(query)
            .bind(...params)
            .all();

        // 获取总数（复用相同筛选条件）
        let countQuery = `
            SELECT COUNT(*) as total
            FROM client_logs cl
            LEFT JOIN devices d ON cl.device_id = d.device_id
            LEFT JOIN users u ON d.user_id = u.id
            WHERE 1=1`;
        const countParams = [];
        if (filterDeviceId) {
            countQuery += ' AND cl.device_id = ?';
            countParams.push(filterDeviceId);
        }
        if (level) {
            countQuery += ' AND cl.level = ?';
            countParams.push(level);
        }
        if (type) {
            countQuery += ' AND cl.type = ?';
            countParams.push(type);
        }
        if (keyword) {
            countQuery += ' AND cl.message LIKE ?';
            countParams.push('%' + keyword + '%');
        }
        if (timeStart) {
            countQuery += ' AND cl.created_at >= ?';
            countParams.push(timeStart);
        }
        if (timeEnd) {
            countQuery += ' AND cl.created_at <= ?';
            countParams.push(timeEnd);
        }
        if (userName) {
            countQuery += ' AND u.initials LIKE ?';
            countParams.push('%' + userName + '%');
        }
        const { total } = await env.DB.prepare(countQuery)
            .bind(...countParams)
            .first();

        // 获取错误日志聚合统计
        const { results: errorSummary } = await env.DB.prepare(
            `SELECT message, COUNT(*) as cnt
             FROM client_logs
             WHERE level = 'error'
               AND created_at > datetime('now', '-7 days')
             GROUP BY message
             ORDER BY cnt DESC
             LIMIT 20`
        ).all();

        // 获取最近活跃设备（关联用户名和同步码）
        const { results: activeDevices } = await env.DB.prepare(
            `SELECT cl.device_id, COUNT(*) as log_count, MAX(cl.created_at) as last_active,
                    u.initials AS user_name, u.id AS sync_code
             FROM client_logs cl
             LEFT JOIN devices d ON cl.device_id = d.device_id
             LEFT JOIN users u ON d.user_id = u.id
             WHERE cl.created_at > datetime('now', '-24 hours')
             GROUP BY cl.device_id
             ORDER BY last_active DESC
             LIMIT 20`
        ).all();

        return json(
            {
                ok: true,
                logs: results || [],
                total: total || 0,
                errorSummary: errorSummary || [],
                activeDevices: activeDevices || []
            },
            200,
            origin
        );
    } catch (e) {
        console.error('[Admin Logs] 查询错误:', e.message);
        return error('查询失败', 500, origin);
    }
}
