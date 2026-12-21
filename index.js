// 실행 명령은 node index.js. 감시 프로세스와 Discord 봇은 같은 Railway 서비스에서 실행된다.
const ALERT_CHANNEL_ID = '1519650512243261460';
const WORKER_FLAG = '--schedule-bot-worker';
if (process.argv.includes(WORKER_FLAG) && process.send) {
    // 감시 프로세스가 사라지면 고아 봇이 남아 이중 로그인하지 않도록 한다.
    process.once('disconnect', () => process.exit(1));
    startBot();
} else {
    startSupervisor();
}

function discordNoticeSender(token, rawUrl) {
    const channelUrl = `https://discord.com/api/v10/channels/${ALERT_CHANNEL_ID}/messages`;
    let webhook = null;
    if (rawUrl) {
        try {
            const url = new URL(rawUrl);
            if (url.protocol === 'https:' && ['discord.com', 'discordapp.com', 'canary.discord.com', 'ptb.discord.com'].includes(url.hostname)
                && /^\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+\/?$/.test(url.pathname) && !url.username && !url.password && !url.port) {
                webhook = url.origin + url.pathname;
            }
        } catch { /* 환경변수 오타가 있어도 봇 토큰으로 보내는 경로는 동작한다. */ }
        if (!webhook) console.error('BOT_REPORT: ALERT_WEBHOOK_URL 설정을 확인하세요.');
    }
    if (!token && !webhook) return () => {};
    let queue = Promise.resolve();
    let backlog = 0;
    const recent = new Map();
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    async function sendWithWebhook(body, signal) {
        // 웹후크를 다른 채널로 이동했을 수도 있으므로 매번 대상 채널을 확인한다.
        const info = await fetch(webhook, {redirect:'error', signal});
        if (!info.ok) return info;
        if ((await info.json()).channel_id !== ALERT_CHANNEL_ID) {
            throw new Error('alert_webhook_channel_mismatch');
        }
        return fetch(webhook, {method:'POST', redirect:'error', signal,
            headers:{'Content-Type':'application/json'}, body});
    }
    async function deliver(content) {
        const body = JSON.stringify({content, allowed_mentions:{parse:[]}});
        for (let attempt = 1; attempt <= 3; attempt++) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 5000);
            let delay = 1000 * attempt;
            try {
                let response;
                if (token) {
                    response = await fetch(channelUrl, {method:'POST', redirect:'error', signal:controller.signal,
                        headers:{'Content-Type':'application/json', Authorization:'Bot ' + token}, body});
                }
                if (webhook && (!response || [401, 403, 404].includes(response.status))) {
                    response = await sendWithWebhook(body, controller.signal);
                }
                if (response.ok) return;
                console.error(JSON.stringify({event:'alert_delivery_failed', status:response.status, attempt}));
                if (response.status !== 429 && response.status < 500) return;
                const retryAfter = Number(response.headers.get('retry-after'));
                if (retryAfter > 60) return;
                if (retryAfter > 0) delay = retryAfter * 1000;
            } catch (error) {
                if (error.message === 'alert_webhook_channel_mismatch') {
                    console.error(JSON.stringify({event:'alert_delivery_failed', code:error.message, channel:ALERT_CHANNEL_ID}));
                    return;
                }
                console.error(JSON.stringify({event:'alert_delivery_failed', code:error.name, attempt}));
            } finally { clearTimeout(timer); }
            if (attempt < 3) await wait(delay);
        }
    }
    return (content, repeatKey) => {
        const now = Date.now();
        for (const [key, at] of recent) if (now - at >= 300000) recent.delete(key);
        if (repeatKey && recent.has(repeatKey)) return;
        if (backlog >= 24) return; // 원본 진단은 항상 BOT_REPORT 로그에도 기록된다.
        if (repeatKey) recent.set(repeatKey, now);
        backlog++;
        const when = new Date(now).toLocaleString('ko-KR', {timeZone:'Asia/Seoul'});
        queue = queue.then(() => deliver(('**디스코드 봇 상태** · ' + when + ' (한국시간)\n' + content).slice(0,1950)))
            .catch(error => console.error('alert_delivery_failed', error.name)).finally(() => {backlog--;});
    };
}

function explainBotError(issue) {
    if (issue.code === 'TokenInvalid' || (issue.action === 'Discord' && issue.code === '4004')) return '디스코드 로그인 인증 실패. Railway의 DISCORD_TOKEN 설정을 확인하세요.';
    if (issue.code === '4014' && issue.action === 'Discord') return '디스코드가 봇의 게이트웨이 인텐트를 허용하지 않았습니다.';
    if (issue.code === '50013' || issue.code === '50001') return '디스코드가 이 작업의 권한 또는 접근을 거부했습니다.';
    if (issue.code === '10062') return '디스코드에서 이 버튼 또는 명령 요청을 찾을 수 없습니다.' +
        (!issue.acknowledged && issue.ageMs >= 3000 ? ' 오류 확인 시 이미 최초 응답 기한 3초가 지났습니다.' : '');
    if (issue.code === '10008') return '수정하거나 삭제하려는 메시지를 디스코드에서 찾을 수 없습니다.';
    if (['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(issue.code)) return '네트워크 연결이 일시적으로 불안정하거나 시간 초과됐습니다. (보통 자동 복구됨)';
    if (issue.action === 'Discord' && issue.stage === '게이트웨이') return '디스코드 실시간 연결(게이트웨이) 중 일시적 오류가 발생했습니다. 추가 연결 끊김 알림이 없으면 자동 복구됩니다.';
    if (issue.waitingMs >= 60000) return '봇은 실행 중이며, 아래 작업에서 ' + Math.floor(issue.waitingMs / 1000) + '초 이상 결과를 기다리고 있습니다.';
    if (issue.action === 'Discord' && issue.stage === '연결 끊김') return '봇 프로세스는 실행 중이며 디스코드 연결이 끊겼습니다.';
    if (issue.stage === '로그인') return '디스코드 로그인에 실패했습니다. 확인된 오류 코드는 아래와 같습니다.';
    return '봇이 아래 작업을 처리하던 중 오류를 기록했습니다.';
}

function startSupervisor() {
    // 로컬 실행에서는 기존 봇과 같은 .env를 사용한다. Railway는 서비스 변수를 주입한다.
    if (!process.env.DISCORD_TOKEN && require('node:fs').existsSync('.env')) require('dotenv').config();
    const notify = discordNoticeSender(process.env.DISCORD_TOKEN, process.env.ALERT_WEBHOOK_URL);
    const {fork} = require('node:child_process');
    const worker = fork(__filename, [...process.argv.slice(2), WORKER_FLAG], {
        stdio: ['inherit', 'inherit', 'inherit', 'ipc']
    });
    let lastSeen = Date.now();
    let snapshot = null;
    let paused = false;
    let stopping = false;
    let offlineSince = null;
    let offlineReported = false;
    let lastReportedIssue = null;
    function lastStageText() {
        const stage = snapshot?.lastStage;
        return stage ? '\n마지막 관측 작업: ' + stage.action + ' / ' + stage.stage : '';
    }
    function report(kind, detail = {}) {
        console.log(JSON.stringify({tag: 'BOT_REPORT', kind, time: new Date().toISOString(),
            workerPid: worker.pid, lastSeen: snapshot ? new Date(lastSeen).toISOString() : null,
            lastSnapshot: snapshot, ...detail}));
    }
    const timer = setInterval(() => {
        const silenceMs = Date.now() - lastSeen;
        if (!stopping && !paused && silenceMs >= 60_000) {
            paused = true;
            report('봇 상태 신호 60초 이상 없음', {silenceMs});
            notify('감시 프로세스는 실행 중입니다. 봇의 상태 신호가 60초 이상 끊겼습니다. 내부 정지나 과부하 등 세부 원인은 확인되지 않았습니다.' + lastStageText());
        }
        if (!stopping && !paused && offlineSince !== null && !offlineReported && Date.now() - offlineSince >= 60_000) {
            offlineReported = true;
            notify('봇은 상태 신호를 계속 보내지만 디스코드 연결이 60초 이상 준비되지 않았습니다.');
        }
    }, 5_000);
    worker.on('message', message => {
        if (message?.type !== 'bot_status') return;
        const previousSeen = lastSeen;
        lastSeen = Date.now();
        snapshot = message.state;
        if (!snapshot.discordReady) {
            offlineSince ??= lastSeen;
        } else {
            if (offlineReported && !stopping) notify('디스코드 연결이 복구됐습니다.');
            offlineSince = null;
            offlineReported = false;
        }
        const issue = snapshot.issue;
        if (!stopping && issue && issue.reportId !== lastReportedIssue) {
            lastReportedIssue = issue.reportId;
            const detailLine = issue.detail ? '\n상세 내용: `' + issue.detail + '`' : '';
            notify(explainBotError(issue) + '\n작업: ' + issue.action + ' / ' + issue.stage +
                '\n오류 코드: ' + issue.code + ' · 오류 번호: ' + issue.reportId + detailLine,
                [issue.action, issue.stage, issue.code].join('/'));
        }
        if (paused) {
            paused = false;
            report('봇 상태 신호 복구', {silenceMs: lastSeen - previousSeen});
            if (!stopping) notify('봇의 상태 신호가 다시 들어왔습니다.');
        }
    });
    worker.on('error', error => {
        report('봇 프로세스 오류', {code: error.code, message: error.message});
        if (!stopping) notify('봇 프로세스를 실행하거나 제어하는 중 오류가 발생했습니다. 코드: ' + (error.code || error.name));
        if (!worker.pid) {
            clearInterval(timer);
            process.exitCode = 1;
        }
    });
    worker.once('exit', (code, signal) => {
        clearInterval(timer);
        report(stopping ? '서비스 종료 요청으로 봇 종료' : '봇 프로세스 종료', {code, signal});
        if (!stopping) notify('봇 프로세스가 종료됐습니다. 종료 코드: ' + (code ?? '없음') +
            ' · 종료 신호: ' + (signal || '없음') + lastStageText());
        process.exitCode = stopping ? 0 : (code ?? 1);
    });
    for (const signal of ['SIGTERM', 'SIGINT']) {
        process.once(signal, () => {
            stopping = true;
            worker.kill(signal);
        });
    }
}

function startBot() {
    require('dotenv').config();

    // Diagnostic logging: stdout (Railway) + bounded local files. No message bodies.
    const diagFs = require('fs');
    const diagPath = require('path');
    const diagCrypto = require('crypto');
    const diagUtil = require('util');
    const DIAG_RUN = diagCrypto.randomUUID();
    const DIAG_SOURCE = diagCrypto.createHash('sha256').update(diagFs.readFileSync(__filename)).digest('hex').slice(0, 16);
    const DIAG_HOST = process.env.RAILWAY_SERVICE_ID ? 'railway' : 'local-or-other';
    const DIAG_DIR = process.env.BOT_LOG_DIR || diagPath.join(__dirname, 'logs');
    const DIAG_FILE = diagPath.join(DIAG_DIR, `bot-${process.pid}-${DIAG_RUN.slice(0,8)}.log`);
    const diagOutput = console.log.bind(console);
    let diagFileEnabled = true;
    function diagRedact(value) {
        let text = String(value);
        if (process.env.DISCORD_TOKEN) text = text.split(process.env.DISCORD_TOKEN).join('[REDACTED]');
        return text.replace(/(\/interactions\/\d+\/)[^/\s?]+/g, '$1[REDACTED]')
            .replace(/(\/webhooks\/\d+\/)[^/\s?]+/g, '$1[REDACTED]')
            .replace(/\b(Bot|Bearer)\s+[^\s'"\\]+/g, '$1 [REDACTED]');
    }
    function diagnostic(event, data = {}) {
        const line = diagRedact(JSON.stringify({time: new Date().toISOString(), event, run: DIAG_RUN,
            host: DIAG_HOST, pid: process.pid, source: DIAG_SOURCE, ...data}));
        diagOutput(line);
        if (!diagFileEnabled) return;
        try {
            diagFs.mkdirSync(DIAG_DIR, {recursive: true});
            if (diagFs.existsSync(DIAG_FILE) && diagFs.statSync(DIAG_FILE).size > 5 * 1024 * 1024) {
                for (let i = 2; i >= 1; i--) {
                    const from = `${DIAG_FILE}.${i}`, to = `${DIAG_FILE}.${i+1}`;
                    if (diagFs.existsSync(from)) diagFs.renameSync(from, to);
                }
                diagFs.renameSync(DIAG_FILE, `${DIAG_FILE}.1`);
            }
            diagFs.appendFileSync(DIAG_FILE, line + '\n');
        } catch (error) {
            diagFileEnabled = false;
            diagOutput(JSON.stringify({event: 'log_file_unavailable', message: diagRedact(error.message)}));
        }
    }
    for (const level of ['log', 'warn', 'error']) {
        console[level] = (...args) => diagnostic(`console_${level}`, {message: args.map(arg =>
            arg instanceof Error ? `${arg.name}: ${arg.message}\n${arg.stack || ''}\ncode=${arg.code || ''}` :
            typeof arg === 'string' ? arg : diagUtil.inspect(arg, {depth: 2})).join(' ')});
    }
    process.on('uncaughtExceptionMonitor', (error, origin) => diagnostic('fatal',
        {tag: 'BOT_REPORT', origin, message: error.message, stack: error.stack, code: error.code}));
    process.on('exit', code => diagnostic('process_exit', {code}));
    diagnostic('boot', {node: process.version, tokenPresent: Boolean(process.env.DISCORD_TOKEN),
        commit: process.env.RAILWAY_GIT_COMMIT_SHA || null, deployment: process.env.RAILWAY_DEPLOYMENT_ID || null,
        logFile: DIAG_FILE});

    const {
        Client,
        GatewayIntentBits,
        EmbedBuilder,
        ActionRowBuilder,
        ButtonBuilder,
        ButtonStyle,
        ChannelType,
        PermissionFlagsBits,
        Partials,
        REST,
        Routes
    } = require('discord.js');
    const http = require('http');

    const client = new Client({
        intents: [
            GatewayIntentBits.Guilds,
            GatewayIntentBits.GuildMessages,
            GatewayIntentBits.MessageContent,
            GatewayIntentBits.GuildMembers,
        ],
        partials: [Partials.Channel, Partials.ThreadMember, Partials.Message],
    });

    // 진행 중인 작업은 단계가 바뀔 때마다 시간을 새로 잰다.
    const activeJobs = new Set();
    const recentIncidents = [];
    let lastScheduleSuccess = null;
    let lastStage = null;
    function sendStatus() {
        if (!process.connected || !process.send) return;
        const job = overdueJobs()[0] || activeJobs.values().next().value;
        const state = {run: DIAG_RUN, discordReady: client.isReady(), lastScheduleSuccess,
            issue: recentIncidents[0] || null,
            currentStage: job ? job.action + ' / ' + job.stage : null, lastStage,
            lastReportId: recentIncidents[0]?.reportId || null,
            rssMB: Math.round(process.memoryUsage().rss / 1048576)};
        process.send({type: 'bot_status', state}, () => {});
    }
    const STALL_MS = 60_000;
    function beginJob(action, id) {
        const job = {action, id};
        activeJobs.add(job);
        setStage(job, '시작');
        return job;
    }
    function setStage(job, stage) {
        const changed = stage !== job.stage;
        if (changed && stage !== '시작' && stage !== '최초 응답') {
            diagnostic('job_stage', {action: job.action, jobId: job.id, stage});
        }
        job.stage = stage;
        job.since = Date.now();
        job.warned = false;
        if (changed && stage !== '시작') {
            lastStage = {action: job.action, stage, at: new Date(job.since).toISOString()};
            sendStatus();
        }
    }
    function recordIncident(action, stage, error, context = {}) {
        const reportId = diagCrypto.randomUUID().slice(0, 13);
        const code = String(error.code ?? error.name ?? 'Error').slice(0, 60);
        // 토큰 등을 가리고 한 줄로 정리해 최대 200자까지 저장 (백틱은 디스코드 서식 깨짐 방지용 치환)
        const detail = diagRedact(error.message || '').replace(/`/g, "'").replace(/\s+/g, ' ').trim().slice(0, 200);
        const event = {reportId, action, stage, code, detail, at: Date.now(), ...context};
        recentIncidents.unshift(event);
        if (recentIncidents.length > 10) recentIncidents.pop();
        diagnostic('incident', {tag: 'BOT_REPORT', ...event, message: error.message, stack: error.stack});
        sendStatus();
        return reportId;
    }
    function overdueJobs() {
        return [...activeJobs].filter(job => Date.now() - job.since >= STALL_MS);
    }
    function diagnosticSummary() {
        const when = ms => ms ? new Date(ms).toLocaleString('ko-KR', {timeZone: 'Asia/Seoul'}) : '기록 없음';
        const jobs = [...activeJobs].filter(job => job.action !== '봇진단').slice(0, 5).map(job =>
            `• ${job.action} · ${job.stage} (${Math.floor((Date.now() - job.since) / 1000)}초)`);
        return [
            '**봇 진단 · 한국시간**',
            `Discord 연결: ${client.isReady() ? '정상' : '연결 대기'} · 실행 시간: ${Math.floor(process.uptime() / 60)}분`,
            `마지막 일정 갱신 성공: ${when(lastScheduleSuccess)}`,
            '진행 중인 작업', ...(jobs.length ? jobs : ['없음']),
            '이번 실행의 최근 오류 · 지연',
            ...(recentIncidents.length ? recentIncidents.slice(0, 5).map(e =>
                `• ${when(e.at)} | ${e.action} · ${e.stage} | ${e.code} | \`${e.reportId}\``) : ['기록 없음']),
            `실행 번호: \`${DIAG_RUN}\``
        ].join('\n');
    }
    const PORT = process.env.PORT || 3008;
    http.createServer((req, res) => {
        const ready = client.isReady();
        const stalled = overdueJobs();
        const healthy = ready && stalled.length === 0;
        if (req.url === '/healthz') {
            // 외부 감시용. 고정된 작업명과 오류 번호만 공개하고 본문 및 스택은 서버 로그에 둔다.
            const job = stalled[0] || activeJobs.values().next().value;
            const issue = recentIncidents[0];
            res.writeHead(healthy ? 200 : 503, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
            res.end(JSON.stringify({
                service: 'discord-schedule-bot', run: DIAG_RUN, ready, stalled: stalled.length > 0,
                stage: job ? job.action + ' / ' + job.stage : null, lastScheduleSuccess,
                reportId: issue?.reportId || null, errorStage: issue?.stage || null, errorCode: issue?.code || null
            }));
            return;
        }
        res.writeHead(healthy ? 200 : 503, {'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store'});
        res.end(healthy ? '정상' : 'Discord 연결 대기 또는 작업 지연');
    }).listen(PORT);

    client.on('error', error => recordIncident('Discord', '클라이언트', error));
    client.on('shardError', (error, shard) => recordIncident('Discord', '게이트웨이', error, {shard}));
    client.on('shardDisconnect', (event, shard) => {
        diagnostic('discord_disconnect', {shard, code: event.code});
        recordIncident('Discord', '연결 끊김', Object.assign(new Error('게이트웨이 연결 종료'), {code: event.code}), {shard});
    });
    client.on('shardReconnecting', shard => diagnostic('discord_reconnecting', {shard}));
    client.on('shardResume', (shard, replayed) => diagnostic('discord_resumed', {shard, replayed}));
    client.on('warn', message => console.warn('discord_warning', message));
    setInterval(() => {
        sendStatus();
        for (const job of overdueJobs()) {
            if (!job.warned) {
                job.warned = true;
                recordIncident(job.action, job.stage, new Error('60초 이상 응답 대기'), {jobId: job.id, waitingMs: Date.now() - job.since});
            }
        }
    }, 10_000).unref();
    let diagnosticHeartbeatAt = Date.now();
    setInterval(() => {
        const now = Date.now();
        const loopDelayMs = Math.max(0, now - diagnosticHeartbeatAt - 60000);
        if (loopDelayMs >= STALL_MS) {
            recordIncident('봇 상태', '상태 기록 지연', new Error('주기적인 상태 기록이 60초 이상 지연되었습니다.'), {loopDelayMs});
        }
        const memory = process.memoryUsage();
        diagnostic('heartbeat', {rssMB: Math.round(memory.rss / 1048576), heapUsedMB: Math.round(memory.heapUsed / 1048576), ready: client.isReady(), uptimeSeconds: Math.round(process.uptime()),
            pingMs: client.ws.ping, loopDelayMs,
            jobs: [...activeJobs].map(({action, stage, since, id}) => ({action, stage, since, id})),
            scheduleBusy: isUpdatingSchedule, schedulePending: hasPendingScheduleUpdate});
        diagnosticHeartbeatAt = now;
    }, 60000).unref();

    // [서버 및 채널 설정]
    const GUILD_ID = "1442440228546678796";

    // 현황판 및 포럼 ID
    const MAIN_FORUM_ID = "1442443517313024100";
    const OTHER_FORUM_ID = "1518830708179730563";
    const ANNOUNCEMENT_TEXT_ID = "1515045364045053952";
    const BUTTON_CHANNEL_ID = "1519706442209300521";

    // 3개 방 관전 설정
    const ROOM_CONFIG = {
        'btn_create_a': { roomKey: 'A', roomName: 'A방-관전채팅', categoryId: '1442440229696045130', roleId: '1558124021072138240', displayName: 'A방 관전 신청' },
        'btn_create_b': { roomKey: 'B', roomName: 'B방-관전채팅', categoryId: '1469981664531972291', roleId: '1558124046502203420', displayName: 'B방 관전 신청' },
        'btn_create_c': { roomKey: 'C', roomName: 'C방-관전채팅', categoryId: '1443538692869329088', roleId: '1558124062641885356', displayName: 'C방 관전 신청' }
    };

    // 연도 없는 제목은 게시글 생성일(한국시간)과 가까운 연도로 고정한다.
    const DATE_PATTERN = /(?<![\d:])(?:(?:(\d{4}|\d{2})\s*년\s*|(\d{4})[./-]\s*))?(\d{1,2})(?:\s*월\s*|\s*[./-]\s*|\s+(?!\d{1,2}\s*(?:월|[./-])\s*\d))(\d{1,2})(?!\d)(?:일)?/g;
    const WEEKDAY_NAMES = ['일', '월', '화', '수', '목', '금', '토'];
    const SEOUL_DAY = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit'
    });
    function seoulDate(timestamp) {
        const parts = Object.fromEntries(SEOUL_DAY.formatToParts(timestamp).map(p => [p.type, Number(p.value)]));
        return {year: parts.year, month: parts.month, day: parts.day};
    }
    function dayKey({year, month, day}) {
        return year * 10000 + month * 100 + day;
    }
    function readScheduleDate(thread) {
        for (const match of thread.name.matchAll(DATE_PATTERN)) {
            const date = resolveDate(match, thread.createdTimestamp);
            if (date) return date;
        }
        return null;
    }
    function resolveDate(match, createdTimestamp) {
        const month = Number(match[3]), day = Number(match[4]);
        const writtenYear = match[1] || match[2];
        let year;
        if (writtenYear) {
            year = Number(writtenYear) + (writtenYear.length === 2 ? 2000 : 0);
        } else {
            const created = seoulDate(createdTimestamp);
            year = created.year;
            // 정확히 6개월 차이면 앞으로 열릴 일정으로 본다.
            if (month - created.month <= -6) year++;
            if (month - created.month > 6) year--;
        }
        const check = new Date(Date.UTC(year, month - 1, day));
        if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
        const weekday = WEEKDAY_NAMES[check.getUTCDay()];
        return {month, day, weekday, key: dayKey({year, month, day}), raw: match[0], index: match.index};
    }
    const MARAM_PATTERN = /[(\[][\s]*(?:마감|완료)[\s]*[)\]]|(?:마감|완료)/g;
    const ILHYEOP_PATTERN = /[(\[][\s]*(?:일협|일정협의)[\s]*[)\]]|(?:일협|일정협의)/g;

    const slashCommands = [{
        type: 1, name: '봇진단', description: '진행 중인 작업과 최근 오류 번호를 확인합니다.',
        default_member_permissions: PermissionFlagsBits.ManageGuild.toString()
    }];

    client.on('clientReady', async (c) => {
        diagnostic('discord_ready', {botId: c.user.id});
        console.log(`🤖 ${c.user.tag} 봇 로그인 완료!`);

        try {
            const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
            await rest.put(
                Routes.applicationGuildCommands(c.user.id, GUILD_ID),
                { body: slashCommands }
            );
            console.log('⚡ 봇진단 명령어 등록 완료');
        } catch (error) {
            console.error('슬래시 명령어 등록 실패:', error);
        }

        await Promise.all([updateAnnouncementBoard('startup'), autoDeployGuideAndButtons()]).catch(console.error);
    });

    // ================= [ 관전방 수동 일괄 초기화 ] =================
    async function resetAllSpectateRooms(guild) {
        const allChannels = await guild.channels.fetch();

        for (const key in ROOM_CONFIG) {
            const config = ROOM_CONFIG[key];
            const targetChannels = allChannels.filter(ch =>
                ch &&
                ch.parentId === config.categoryId &&
                ch.name.toLowerCase() === config.roomName.toLowerCase()
            );

            for (const [_, ch] of targetChannels) {
                await ch.delete('수동 관전방 초기화/갱신');
            }

            const role = guild.roles.cache.get(config.roleId) || await guild.roles.fetch(config.roleId).catch(error => {
                if (error.code === 10011) return null;
                throw error;
            });
            if (role) {
                for (const [_, member] of role.members) {
                    await member.roles.remove(role);
                }
            }
        }
    }

    // ================= [ 가이드, 버튼, 실시간 현황판 빌더 ] =================
    async function getSpectateStatusText(guild) {
        let text = `### 📊 실시간 관전방 개설 현황\n`;
        const allChannels = await guild.channels.fetch();

        const rooms = [
            { key: 'A', name: 'A방 관전채팅', cat: '1442440229696045130', roomName: 'A방-관전채팅' },
            { key: 'B', name: 'B방 관전채팅', cat: '1469981664531972291', roomName: 'B방-관전채팅' },
            { key: 'C', name: 'C방 관전채팅', cat: '1443538692869329088', roomName: 'C방-관전채팅' }
        ];

        for (const r of rooms) {
            const targetChannel = allChannels.find(ch =>
                ch &&
                ch.parentId === r.cat &&
                ch.type === ChannelType.GuildText &&
                ch.name.toLowerCase() === r.roomName.toLowerCase()
            );

            if (targetChannel) {
                text += `🟢 **${r.name}**: 개설되어 있습니다! (👉 <#${targetChannel.id}>)\n`;
            } else {
                text += `🔴 **${r.name}**: 닫혀있습니다.\n`;
            }
        }

        text += `\n*※ 방이 제대로 열리지 않거나 오류가 생기면 아래 [관전방 초기화/갱신] 버튼을 눌러주세요.*`;
        return text;
    }

    async function refreshSpectateStatus(guild) {
        const targetChannel = await client.channels.fetch(BUTTON_CHANNEL_ID);
        if (!targetChannel) throw new Error('관전 버튼 채널을 찾을 수 없습니다.');

        const messages = await targetChannel.messages.fetch({ limit: 50 });
        const statusMessages = messages.filter(msg => msg.author.id === client.user.id && msg.content.includes('📊 실시간 관전방 개설 현황'));

        for (const [_, msg] of statusMessages) {
            await msg.delete().catch(error => { if (error.code !== 10008) throw error; });
        }

        const newText = await getSpectateStatusText(guild);
        const resetRow = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('btn_reset_all_spectate')
                .setLabel('🛠️ 관전방 초기화/갱신')
                .setStyle(ButtonStyle.Secondary)
        );

        await targetChannel.send({ content: newText, components: [resetRow] });
    }

    async function generateGuideMessage(channel) {
        const guideEmbed = new EmbedBuilder()
            .setTitle('📖 관전채팅 이용 가이드')
            .setColor(0x00AAFF)
            .setDescription(
                `원하는 방의 버튼을 눌러 관전 채널을 생성하거나 참가할 수 있습니다.\n` +
                `쾌적하고 원활한 이용을 위해 아래 유의사항을 반드시 지켜주세요.\n\n` +
                `###  ① 원하는 방의 관전 신청 버튼을 눌러주세요.\n` +
                `###  ② 해당하는 방으로 이동해주세요.\n` +
                `\u200B\n` +
                `### 🚨 유의사항\n` +
                ` ⚠️ 관전에 참여하시는 분만 이용해주세요.\n` +
                ` ⚠️ 버튼을 연속해서 누르지 말아 주세요.\n` +
                ` ⚠️ 스포일러 방지를 위해 게임 종료 후 반드시 [관전 종료] 버튼을 눌러주세요. (채팅이 쌓여도 방 상단의 📌 고정된 메시지에서 바로 이동해 누를 수 있습니다.)\n` +
                ` ⚠️ 방 상태가 이상하거나 고장난 경우 맨 아래 [관전방 초기화/갱신] 버튼을 이용해 주세요.`
            );

        const applyRow = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('btn_create_a').setLabel(ROOM_CONFIG['btn_create_a'].displayName).setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId('btn_create_b').setLabel(ROOM_CONFIG['btn_create_b'].displayName).setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId('btn_create_c').setLabel(ROOM_CONFIG['btn_create_c'].displayName).setStyle(ButtonStyle.Danger)
        );

        await channel.send({ embeds: [guideEmbed], components: [applyRow] });
        await refreshSpectateStatus(channel.guild);
    }

    async function autoDeployGuideAndButtons() {
        try {
            const targetChannel = await client.channels.fetch(BUTTON_CHANNEL_ID);
            if (!targetChannel) throw new Error('관전 버튼 채널을 찾을 수 없습니다.');

            const messages = await targetChannel.messages.fetch({ limit: 20 });
            const hasGuide = messages.some(msg => msg.embeds.length > 0 || msg.components.length > 0);

            if (!hasGuide) {
                await generateGuideMessage(targetChannel);
            } else {
                await refreshSpectateStatus(targetChannel.guild);
            }
        } catch (err) {
            recordIncident('관전 안내', '시작 시 배포', err);
        }
    }

    // ================= [ 공지사항 현황판 자동 갱신 로직 ] =================
    let isUpdatingSchedule = false;
    let hasPendingScheduleUpdate = false;
    let pendingScheduleReason = null;
    let scheduleUpdateTimer = null;
    const recentlyArchivedByBot = new Map(); // threadId -> { archived, at }
    const ARCHIVE_ECHO_WINDOW_MS = 10_000;
    const STARTER_FETCH_CONCURRENCY = 4;

    const BOARD_SECTIONS = [
        { key: 'murderSchedule', title: '🩸 머미 일정', bannerFile: 'murder-schedule.png', emptyMsg: '등록된 일정이 없습니다.' },
        { key: 'murderRecruiting', title: '🔎 머미 모집 중', bannerFile: 'murder-recruiting.png', emptyMsg: '진행 중인 모집이 없습니다.' },
        { key: 'otherSchedule', title: '🚀 기타 일정', bannerFile: 'other-schedule.png', emptyMsg: '등록된 일정이 없습니다.' },
        { key: 'otherRecruiting', title: '🌱 기타 모집 중', bannerFile: 'other-recruiting.png', emptyMsg: '진행 중인 모집이 없습니다.' }
    ];

    function cleanupArchiveEchoGuard(now = Date.now()) {
        for (const [id, entry] of recentlyArchivedByBot) {
            if (now - entry.at >= ARCHIVE_ECHO_WINDOW_MS) recentlyArchivedByBot.delete(id);
        }
    }

    async function isStarterMessageMissing(thread) {
        try {
            const starter = await thread.fetchStarterMessage();
            if (!starter) return true;
            const content = (starter.content || '').trim();
            const isEmpty = !content && starter.embeds.length === 0 && starter.attachments.size === 0;
            if (isEmpty && starter.system) return true;
            return false;
        } catch (error) {
            if (error?.code === 10008 || error?.code === 10003) return true;
            throw error;
        }
    }

    async function mapWithConcurrency(items, limit, worker) {
        const results = new Array(items.length);
        let cursor = 0;
        const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
            while (cursor < items.length) {
                const idx = cursor++;
                results[idx] = await worker(items[idx], idx);
            }
        });
        await Promise.all(runners);
        return results;
    }

    function buildSectionPages(list, emptyMsg) {
        const pages = [];
        let body = '';
        for (const [i, post] of list.entries()) {
            const line = `${i + 1}. ${post.text}`;
            if (body && body.length + line.length + 1 > 1900) {
                pages.push(body);
                body = '';
            }
            body += (body ? '\n' : '') + line;
        }
        pages.push(body || `*${emptyMsg}*`);
        return pages.map((page, i) => page + (i === pages.length - 1 ? '\n\n\u200B' : ''));
    }

    function parseExistingBoardSlots(fetchedMessages, botId) {
        const own = [...fetchedMessages.values()]
            .filter(msg => msg.author.id === botId)
            .sort((a, b) => a.createdTimestamp - b.createdTimestamp || a.id.localeCompare(b.id));

        const bannerByFile = new Map();
        const sectionPages = new Map(BOARD_SECTIONS.map(s => [s.title, []]));
        let refreshMessage = null;
        const extras = [];
        let currentSectionTitle = null;

        for (const msg of own) {
            const hasRefreshButton = msg.components?.some(row =>
                row.components?.some(comp => comp.customId === 'btn_refresh_schedule')
            );
            if (hasRefreshButton) {
                if (!refreshMessage) refreshMessage = msg;
                else extras.push(msg);
                continue;
            }

            const attachment = msg.attachments?.first();
            const matchedSection =
                (attachment && BOARD_SECTIONS.find(s => s.bannerFile === attachment.name)) ||
                BOARD_SECTIONS.find(s => msg.content?.trim() === `### ${s.title}`);

            if (matchedSection) {
                currentSectionTitle = matchedSection.title;
                if (!bannerByFile.has(matchedSection.bannerFile)) {
                    bannerByFile.set(matchedSection.bannerFile, msg);
                } else {
                    extras.push(msg);
                }
                continue;
            }

            if (currentSectionTitle && sectionPages.has(currentSectionTitle)) {
                sectionPages.get(currentSectionTitle).push(msg);
            } else {
                extras.push(msg);
            }
        }

        return { own, bannerByFile, sectionPages, refreshMessage, extras };
    }

    async function deleteMessagesSafely(textChannel, messages) {
        if (!messages.length) return;
        const unique = [...new Map(messages.map(m => [m.id, m])).values()];
        const cutoff = Date.now() - 14 * 86400000 + 60000;
        const newer = unique.filter(m => m.createdTimestamp > cutoff);
        if (newer.length >= 2) {
            await textChannel.bulkDelete(newer.map(m => m.id), true).catch(() => null);
        } else if (newer.length === 1) {
            await newer[0].delete().catch(error => { if (error.code !== 10008) throw error; });
        }
        const newerIds = new Set(newer.map(m => m.id));
        for (const msg of unique) {
            if (newerIds.has(msg.id)) continue;
            await msg.delete().catch(error => { if (error.code !== 10008) throw error; });
        }
    }

    let diagnosticScheduleSequence = 0;
    async function updateAnnouncementBoard(reason = 'unspecified') {
        diagnostic('schedule_requested', {reason, busy: isUpdatingSchedule});
        if (isUpdatingSchedule) {
            diagnostic('schedule_queued', {reason});
            hasPendingScheduleUpdate = true;
            pendingScheduleReason = reason;
            return {status: 'queued'};
        }
        isUpdatingSchedule = true;
        const updateId = ++diagnosticScheduleSequence;
        const started = Date.now();
        const job = beginJob('일정 갱신', updateId);
        let outcome = 'incomplete';
        diagnostic('schedule_start', {updateId, reason});

        try {
            setStage(job, '공지 채널 조회');
            const textChannel = await client.channels.fetch(ANNOUNCEMENT_TEXT_ID);
            if (!textChannel) throw new Error('공지 채널을 찾을 수 없습니다.');

            const sectionLists = {
                murderSchedule: [],
                murderRecruiting: [],
                otherSchedule: [],
                otherRecruiting: []
            };
            const now = Date.now();
            const today = dayKey(seoulDate(now));

            const processThread = (thread, date, scheduleArr, recruitingArr) => {
                const title = thread.name;
                if (title.includes("펑")) return;

                const url = `https://discord.com/channels/${thread.guildId}/${thread.id}`;
                let sortKey;
                let displayTitlePrefix = "";
                const escapeRegExp = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

                let cleanedTitle = title;
                if (date) {
                    const beforeDate = title.slice(0, date.index);
                    const afterRaw = title.slice(date.index + date.raw.length);
                    const afterDate = afterRaw
                        .replace(/^\.(?!\d)/, '')
                        .replace(/^\s*[([]?\s*(?:월|화|수|목|금|토|일)(?:요일)?\s*[)\]]?/, '');
                    cleanedTitle = `${beforeDate} ${afterDate}`;
                }

                cleanedTitle = cleanedTitle.replace(MARAM_PATTERN, '').replace(ILHYEOP_PATTERN, '');

                // 저녁, 밤, 새벽 키워드 및 '반'까지 매칭하도록 정규식 개선
                const timeMatch = title.match(/(?:(오전|오후|저녁|밤|새벽|am|pm|AM|PM)\s*)?([0-2]?\d)[:시](?!\s*간)(?:\s*([0-5]\d)분?|\s*(반))?/);

                if (date) {
                    const {month, day, weekday} = date;
                    let hour = 99;
                    let minute = 99;

                    if (timeMatch) {
                        hour = parseInt(timeMatch[2], 10);
                        minute = 0;

                        if (timeMatch[3]) {
                            minute = parseInt(timeMatch[3], 10);
                        } else if (timeMatch[4] === '반') {
                            minute = 30;
                        }

                        const modifier = timeMatch[1];
                        if (modifier) {
                            const lowerMod = modifier.toLowerCase();
                            if (['오후', '저녁', '밤', 'pm'].includes(lowerMod) && hour < 12) {
                                hour += 12;
                            }
                            if (['오전', '새벽', 'am'].includes(lowerMod) && hour === 12) {
                                hour = 0;
                            }
                        }
                        cleanedTitle = cleanedTitle.replace(
                            new RegExp(`(?:^|[\\s/|,\\-~(\\[])+${escapeRegExp(timeMatch[0])}(?=$|[\\s/|,\\-~)\\]])`, 'g'),
                            ' '
                        );
                    }

                    sortKey = { date: date.key, hour, minute };

                    cleanedTitle = cleanedTitle.replace(/(?:월|화|수|목|금|토|일)요일/g, ' ');
                    displayTitlePrefix = `**[${month}/${day}](${weekday})** ｜ ${timeMatch ? `\`${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}\` ` : ''}`;
                } else {
                    sortKey = { date: Infinity, hour: 99, minute: 99 };
                    displayTitlePrefix = '**[일협]** ｜ ';
                }

                cleanedTitle = cleanedTitle
                    .replace(/[\[\(]\s*오프\s*[\]\)]/g, '___OFFLINE___')
                    .replace(/\b오프\b|오프(?=\s*[/|,\-)\]]|$)/g, '___OFFLINE___')
                    .replace(/[\[\(][^\]\)\w가-힣A-Za-z0-9_]*[\]\)]/g, ' ')
                    .replace(/[\[\(\]\)]/g, ' ')
                    .replace(/(?:^|\s)[./]+(?=\s|$)/g, ' ')
                    .replace(/(\s*\/\s*){2,}/g, ' / ')
                    .replace(/^\s*\/\s*|\s*\/\s*$/g, '')
                    .replace(/___OFFLINE___/g, '[오프]')
                    .replace(/^[\]\)/\-.,\s|?]+|[\[\(/\-.,\s|?]+$/g, '')
                    .replace(/\s+/g, ' ')
                    .trim();

                const linkTitle = cleanedTitle.replace(/[\\\[\]`*_~|]/g, char => '\\' + char) || '제목 없음';
                const lastTouchTime = thread.editedTimestamp || thread.createdTimestamp;
                const newBadge = now - lastTouchTime < 24 * 60 * 60 * 1000 ? ' ⭐NEW⭐' : '';
                const postData = { sortKey, text: `${displayTitlePrefix}${linkTitle}${newBadge} [(바로가기)](${url})` };
                if (title.includes("마감") || title.includes("꽉") || title.includes("완료")) {
                    scheduleArr.push(postData);
                } else {
                    recruitingArr.push(postData);
                }
            };

            let archiveIssue;
            const changeArchive = async (thread, archived) => {
                try {
                    recentlyArchivedByBot.set(thread.id, { archived, at: Date.now() });
                    await thread.edit({archived});
                    diagnostic('schedule_archive_change', {threadId: thread.id, archived, updateId});
                } catch (error) {
                    recentlyArchivedByBot.delete(thread.id);
                    archiveIssue = recordIncident(job.action, job.stage, error, {threadId: thread.id, updateId});
                }
            };

            const fetchAndProcessThreads = async (forumId, label, scheduleArr, recruitingArr) => {
                setStage(job, label + ' 포럼 조회');
                const forum = await client.channels.fetch(forumId);
                if (!forum) throw new Error(label + ' 포럼을 찾을 수 없습니다.');
                setStage(job, label + ' 활성 글 조회');
                const active = await forum.threads.fetchActive();
                const seen = new Set();
                const activeCandidates = [];

                for (const thread of active.threads.values()) {
                    seen.add(thread.id);
                    if (thread.name.includes('펑')) continue;
                    const date = readScheduleDate(thread);
                    if (date && date.key < today) {
                        setStage(job, label + ' 지난 글 보관');
                        await changeArchive(thread, true);
                    } else {
                        activeCandidates.push({ thread, date });
                    }
                }

                setStage(job, label + ' 활성 글 원본 확인');
                const activeChecks = await mapWithConcurrency(activeCandidates, STARTER_FETCH_CONCURRENCY, async item => ({
                    ...item,
                    missing: await isStarterMessageMissing(item.thread)
                }));
                for (const { thread, date, missing } of activeChecks) {
                    if (!missing) processThread(thread, date, scheduleArr, recruitingArr);
                }

                setStage(job, label + ' 보관 글 조회');
                const archived = await forum.threads.fetchArchived({limit: 20});
                const archivedCandidates = [];
                for (const thread of archived.threads.values()) {
                    if (seen.has(thread.id) || thread.name.includes('펑')) continue;
                    const date = readScheduleDate(thread);
                    if (!date || date.key < today) continue;
                    archivedCandidates.push({ thread, date });
                }

                setStage(job, label + ' 예정 글 원본 확인');
                const archivedChecks = await mapWithConcurrency(archivedCandidates, STARTER_FETCH_CONCURRENCY, async item => ({
                    ...item,
                    missing: await isStarterMessageMissing(item.thread)
                }));
                for (const { thread, date, missing } of archivedChecks) {
                    if (missing) continue;
                    setStage(job, label + ' 예정 글 보관 해제');
                    await changeArchive(thread, false);
                    processThread(thread, date, scheduleArr, recruitingArr);
                }
            };

            await fetchAndProcessThreads(MAIN_FORUM_ID, '머미', sectionLists.murderSchedule, sectionLists.murderRecruiting);
            await fetchAndProcessThreads(OTHER_FORUM_ID, '기타', sectionLists.otherSchedule, sectionLists.otherRecruiting);

            const sortFunction = (a, b) => {
                if (a.sortKey.date !== b.sortKey.date) return a.sortKey.date - b.sortKey.date;
                return a.sortKey.hour - b.sortKey.hour || a.sortKey.minute - b.sortKey.minute;
            };

            for (const key of Object.keys(sectionLists)) {
                sectionLists[key].sort(sortFunction);
            }

            setStage(job, '기존 공지 조회');
            const fetched = await textChannel.messages.fetch({ limit: 100 });
            const slots = parseExistingBoardSlots(fetched, client.user.id);

            const refreshRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId('btn_refresh_schedule')
                    .setLabel('🔄 일정 새로고침')
                    .setStyle(ButtonStyle.Secondary)
            );
            const refreshText = '-# (바로가기)를 누르면 원본 글로 이동합니다.';

            // 모든 섹션의 새 페이지 텍스트를 먼저 계산
            const plannedSections = BOARD_SECTIONS.map(section => ({
                section,
                pages: buildSectionPages(sectionLists[section.key], section.emptyMsg)
            }));

            // 배너·페이지 수·새로고침 버튼이 모두 기존과 1:1로 맞는지 확인
            const canEditInPlace =
                slots.extras.length === 0 &&
                Boolean(slots.refreshMessage) &&
                plannedSections.every(({ section, pages }) => {
                    const hasBanner = slots.bannerByFile.has(section.bannerFile);
                    const existingPages = slots.sectionPages.get(section.title) || [];
                    return hasBanner && existingPages.length === pages.length;
                });

            const repostAll = async () => {
                setStage(job, '기존 공지 전체 삭제');
                await deleteMessagesSafely(textChannel, slots.own);

                for (const { section, pages } of plannedSections) {
                    setStage(job, section.title + ' 게시');
                    const bannerPath = diagPath.join(__dirname, 'assets', 'headers', section.bannerFile);
                    if (diagFs.existsSync(bannerPath)) {
                        await textChannel.send({
                            files: [{ attachment: bannerPath, name: section.bannerFile, description: section.title }],
                            allowedMentions: { parse: [] }
                        });
                    } else {
                        console.warn('schedule_banner_missing', section.bannerFile);
                        await textChannel.send({ content: `### ${section.title}`, allowedMentions: { parse: [] } });
                    }
                    for (const page of pages) {
                        await textChannel.send({
                            content: page,
                            allowedMentions: { parse: [] },
                            flags: 4
                        });
                    }
                }

                setStage(job, '새로고침 버튼 게시');
                await textChannel.send({
                    content: refreshText,
                    components: [refreshRow],
                    allowedMentions: { parse: [] }
                });
            };

            if (!canEditInPlace) {
                diagnostic('schedule_repost_all', {
                    updateId,
                    existingCount: slots.own.length,
                    extras: slots.extras.length
                });
                await repostAll();
            } else {
                diagnostic('schedule_edit_in_place', { updateId, existingCount: slots.own.length });
                try {
                    for (const { section, pages } of plannedSections) {
                        setStage(job, section.title + ' 수정');
                        const existingPages = slots.sectionPages.get(section.title);
                        for (let i = 0; i < pages.length; i++) {
                            await existingPages[i].edit({
                                content: pages[i],
                                allowedMentions: { parse: [] },
                                flags: 4
                            });
                        }
                    }

                    setStage(job, '새로고침 버튼 수정');
                    await slots.refreshMessage.edit({
                        content: refreshText,
                        components: [refreshRow],
                        allowedMentions: { parse: [] }
                    });
                } catch (error) {
                    if (error?.code === 10008) {
                        // 수정 도중 누군가 메시지를 지웠다면 안전하게 전체 재게시
                        diagnostic('schedule_edit_fallback_repost', { updateId, code: error.code });
                        await repostAll();
                    } else {
                        throw error;
                    }
                }
            }

            if (archiveIssue) {
                outcome = 'partial';
                return {status: outcome, reportId: archiveIssue};
            }
            outcome = 'success';
            lastScheduleSuccess = Date.now();
            return {status: outcome};

        } catch (error) {
            outcome = 'error';
            return {status: outcome, reportId: recordIncident(job.action, job.stage, error, {updateId, reason})};
        } finally {
            activeJobs.delete(job);
            diagnostic('schedule_end', {updateId, reason, outcome, elapsedMs: Date.now() - started, pending: hasPendingScheduleUpdate});
            isUpdatingSchedule = false;
            if (hasPendingScheduleUpdate) {
                const queuedReason = pendingScheduleReason || 'pending_after_previous_update';
                hasPendingScheduleUpdate = false;
                pendingScheduleReason = null;
                setTimeout(() => updateAnnouncementBoard(`pending:${queuedReason}`).catch(console.error), 1500);
            }
        }
    }

    // ================= [ 스레드/원본 메시지 이벤트 리스너 ] =================
    function requestScheduleUpdate(reason) {
        diagnostic('schedule_debounce', {reason, replacedTimer: Boolean(scheduleUpdateTimer)});
        if (scheduleUpdateTimer) clearTimeout(scheduleUpdateTimer);
        scheduleUpdateTimer = setTimeout(() => { scheduleUpdateTimer = null; updateAnnouncementBoard(reason).catch(console.error); }, 3000);
    }

    const watchChannels = [MAIN_FORUM_ID, OTHER_FORUM_ID];
    function isBotArchiveEcho(before, after) {
        if (!after?.id) return false;
        cleanupArchiveEchoGuard();
        const guard = recentlyArchivedByBot.get(after.id);
        if (!guard) return false;
        const archiveChanged = before ? before.archived !== after.archived : true;
        const nameChanged = before ? before.name !== after.name : false;
        const tagsChanged = before ? JSON.stringify(before.appliedTags || []) !== JSON.stringify(after.appliedTags || []) : false;
        if (archiveChanged && !nameChanged && !tagsChanged && after.archived === guard.archived) {
            diagnostic('thread_event_ignored_bot_archive', {threadId: after.id, archived: after.archived});
            return true;
        }
        return false;
    }

    function handleThreadEvent(thread, event = 'unknown', before = null) {
        if (!thread) return;
        const parentId = thread.parentId || thread.parent?.id;
        if (watchChannels.includes(parentId)) {
            if (event === 'threadUpdate' && isBotArchiveEcho(before, thread)) return;
            diagnostic('thread_event', {event, threadId: thread.id, parentId,
                archivedBefore: before?.archived, archivedAfter: thread.archived, nameChanged: before ? before.name !== thread.name : null});
            requestScheduleUpdate(`${event}:${thread.id}`);
        }
    }

    client.on('threadCreate', thread => handleThreadEvent(thread, 'threadCreate'));
    client.on('threadUpdate', (b, a) => handleThreadEvent(a, 'threadUpdate', b));
    client.on('threadDelete', thread => handleThreadEvent(thread, 'threadDelete'));
    client.on('messageDelete', message => {
        const channel = message?.channel;
        const parentId = channel?.parentId;
        if (channel?.isThread?.() && watchChannels.includes(parentId) && message.id === channel.id) {
            diagnostic('starter_message_deleted', {threadId: channel.id, parentId});
            requestScheduleUpdate(`starterDelete:${channel.id}`);
        }
    });

    // ================= [ 상호작용 통합 처리 ] =================
    function scheduleSpectateStatus(guild) {
        setTimeout(() => refreshSpectateStatus(guild).catch(error =>
            recordIncident('관전 현황', '게시', error)), 1000);
    }

    async function acknowledgeButton(interaction) {
        await interaction.deferReply({flags: ['Ephemeral']});
        diagnostic('interaction_acknowledged', {interactionId: interaction.id, action: interaction.customId,
            ageMs: Date.now() - interaction.createdTimestamp});
    }

    async function handleInteraction(interaction, job) {
        if (interaction.isChatInputCommand()) {
            if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
                return interaction.reply({content: '서버 관리 권한이 필요합니다.', flags: ['Ephemeral']});
            }
            return interaction.reply({content: diagnosticSummary(), flags: ['Ephemeral']});
        }
        if (interaction.customId === 'btn_refresh_schedule') {
            await acknowledgeButton(interaction);
            setStage(job, '일정 현황판 갱신');
            const result = await updateAnnouncementBoard('manual_refresh');
            const messages = {
                success: '✅ 일정 현황판이 갱신되었습니다.',
                queued: '⏳ 이미 갱신 중입니다. 현재 작업이 끝나면 한 번 더 갱신합니다.',
                partial: `⚠️ 현황판은 갱신했지만 일부 글의 보관 상태 변경에 실패했습니다. 오류 번호 ${result.reportId}`,
                error: `❌ 일정 갱신 실패 · 오류 번호 ${result.reportId}`
            };
            await interaction.editReply({content: messages[result.status]});
            return;
        }

        if (interaction.customId === 'btn_reset_all_spectate') {
            await acknowledgeButton(interaction);
            setStage(job, '관전방 정리');
            await resetAllSpectateRooms(interaction.guild);
            setStage(job, '관전 현황 게시');
            await refreshSpectateStatus(interaction.guild);
            await interaction.editReply({ content: '🛠️ 관전방을 모두 정리하고 현황판을 최신 상태로 복구했습니다!' });
            return;
        }

        if (ROOM_CONFIG[interaction.customId]) {
            const config = ROOM_CONFIG[interaction.customId];
            await acknowledgeButton(interaction);

            const guild = interaction.guild;
            setStage(job, '회원 조회');
            const member = await guild.members.fetch(interaction.user.id);
            setStage(job, '관전 역할 조회');
            const role = guild.roles.cache.get(config.roleId) || await guild.roles.fetch(config.roleId);

            if (!role) {
                await interaction.editReply({ content: `⚠️ 설정된 역할 ID(\`${config.roleId}\`)를 서버에서 찾을 수 없습니다.` });
                return;
            }

            setStage(job, '관전 채널 조회');
            const allChannels = await guild.channels.fetch();
            let targetChannel = allChannels.find(ch =>
                ch &&
                ch.parentId === config.categoryId &&
                ch.type === ChannelType.GuildText &&
                ch.name.toLowerCase() === config.roomName.toLowerCase()
            );

            let isAlreadyExist = !!targetChannel;

            if (!targetChannel) {
                setStage(job, '관전 채널 생성');
                targetChannel = await guild.channels.create({
                    name: config.roomName,
                    type: ChannelType.GuildText,
                    parent: config.categoryId,
                    permissionOverwrites: [
                        { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
                        { id: config.roleId, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] },
                        { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageMessages] }
                    ],
                });

                const closeRow = new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId('btn_close_spectate')
                        .setLabel('🔒 관전 종료 및 방 삭제')
                        .setStyle(ButtonStyle.Danger)
                );

                const closeMsg = await targetChannel.send({
                    content: `📢 **${config.displayName}** 채널이 생성되었습니다!\n현재 해당 방의 관전 역할을 부여받은 인원만 이 채널을 볼 수 있습니다.\n\n**[안내]** 관전 및 게임이 모두 완전히 끝나면 아래 버튼을 눌러 방을 폭파해 주세요.\n-# 📌 이 메시지는 채널 상단에 고정되어 있어, 채팅이 쌓여도 [고정된 메시지 → 이동하기]로 언제든 확인할 수 있습니다.`,
                    components: [closeRow]
                });
                await closeMsg.pin().catch(err => console.warn('관전 종료 메시지 고정 실패:', err));
            }

            let responseText = "";
            if (member.roles.cache.has(config.roleId)) {
                responseText = isAlreadyExist
                    ? `ℹ️ 이미 **${config.roomKey}방 관전 역할**을 가지고 계십니다! 👉 <#${targetChannel.id}>`
                    : `ℹ️ 이미 역할을 가지고 계십니다. 방이 없어서 새로 생성했습니다! 👉 <#${targetChannel.id}>`;
            } else {
                setStage(job, '관전 역할 부여');
                await member.roles.add(role);
                responseText = isAlreadyExist
                    ? `✅ 이미 생성된 채널이 존재합니다. **${config.roomKey}방 관전 역할**을 부여해 드렸습니다! 👉 <#${targetChannel.id}>`
                    : `🎉 **${config.roomKey}방 관전채팅** 채널이 개설되었으며, 관전 역할이 부여되었습니다! 👉 <#${targetChannel.id}>`;
            }

            await interaction.editReply({ content: responseText });

            if (!isAlreadyExist) {
                scheduleSpectateStatus(guild);
            }

            setTimeout(async () => {
                await interaction.deleteReply().catch(() => null);
            }, 10000);
        }

        if (interaction.customId === 'btn_close_spectate') {
            const currentChannel = interaction.channel;
            const guild = interaction.guild;

            const roomKey = Object.keys(ROOM_CONFIG).find(key =>
                ROOM_CONFIG[key].categoryId === currentChannel.parentId
            );

            if (!roomKey) {
                return interaction.reply({ content: '❌ 이 채널은 관전방 설정 카테고리에 속해있지 않습니다.', flags: [ 'Ephemeral' ] });
            }

            const config = ROOM_CONFIG[roomKey];
            await interaction.reply({ content: '🔒 관전 종료 및 채널 삭제를 시작합니다!' });
            setStage(job, '관전 역할 회수');

            const role = guild.roles.cache.get(config.roleId) || await guild.roles.fetch(config.roleId).catch(error => {
                if (error.code === 10011) return null;
                throw error;
            });
            if (role) {
                for (const [_, member] of role.members) {
                    await member.roles.remove(role);
                }
            }

            setStage(job, '관전 채널 삭제');
            await currentChannel.delete('관전 종료 버튼에 의한 자동 삭제');

            scheduleSpectateStatus(guild);
        }
    }

    client.on('interactionCreate', async interaction => {
        const action = interaction.customId || interaction.commandName;
        if (!(interaction.isChatInputCommand() && action === '봇진단') &&
            !(interaction.isButton() && (ROOM_CONFIG[action] || ['btn_close_spectate', 'btn_refresh_schedule', 'btn_reset_all_spectate'].includes(action)))) return;
        const job = beginJob(action, interaction.id);
        setStage(job, '최초 응답');
        try {
            // Discord의 최초 응답 기한 전에 동기식 파일 로그를 쓰지 않는다.
            await handleInteraction(interaction, job);
        } catch (error) {
            const reportId = recordIncident(action, job.stage, error, {
                interactionId: interaction.id, ageMs: Date.now() - interaction.createdTimestamp,
                acknowledged: interaction.deferred || interaction.replied
            });
            if (error.code !== 10062) {
                const content = `❌ 처리 중 오류가 발생했습니다. 오류 번호: ${reportId}`;
                try {
                    if (interaction.deferred) await interaction.editReply({content});
                    else if (interaction.replied) await interaction.followUp({content, flags: ['Ephemeral']});
                    else await interaction.reply({content, flags: ['Ephemeral']});
                } catch (replyError) {
                    diagnostic('error_reply_failed', {reportId, code: replyError.code, message: replyError.message});
                }
            }
        } finally {
            activeJobs.delete(job);
            diagnostic('interaction_end', {interactionId: interaction.id, action, ageMs: Date.now() - interaction.createdTimestamp});
        }
    });

    // ================= [ 수동 버튼 생성 ] =================
    client.on('messageCreate', async (message) => {
        if (message.author.bot) return;

        if (message.content === '!버튼생성' && message.channel.id === BUTTON_CHANNEL_ID) {
            try {
                await generateGuideMessage(message.channel);
                await message.delete().catch(() => null);
            } catch (err) {
                console.error("수동 버튼 메뉴 생성 실패:", err);
            }
        }
    });

    sendStatus();
    diagnostic('discord_login_begin');
    client.login(process.env.DISCORD_TOKEN).catch(error => {
        recordIncident('Discord', '로그인', error);
        console.error('discord_login_failed', error);
        process.exitCode = 1;
        client.destroy();
        setImmediate(() => process.exit(1));
    });
}