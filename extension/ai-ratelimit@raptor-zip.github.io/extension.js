/* AI Rate Limit — GNOME Shell 42 用インジケーター
 *
 * ~/.cache/ai-usage/<provider>.json（systemd timer が定期更新）を読んで、
 * トップバーの時計の横に各 AI CLI の使用率を 1 つのパネルアイテムにまとめて表示する。
 * メニューは 2x2 グリッドのコンパクト表示。
 * 対応プロバイダ: Claude / Codex / Kimi / Antigravity (agy)
 */
'use strict';

const { Clutter, Gio, GLib, GObject, Pango, St } = imports.gi;

const Main = imports.ui.main;
const PanelMenu = imports.ui.panelMenu;
const PopupMenu = imports.ui.popupMenu;

const ExtensionUtils = imports.misc.extensionUtils;
const Me = ExtensionUtils.getCurrentExtension();

// 表示するプロバイダ。name はメニュー表示名、short はパネルの短縮ラベル。
// kimi は複数アカウント（別環境の credentials ファイル）があると kimi2 / kimi3 に分かれて出る
const PROVIDERS = [
    { id: 'claude', name: 'Claude', short: 'Cl' },
    { id: 'codex', name: 'Codex', short: 'Cx' },
    { id: 'kimi', name: 'Kimi', short: 'Km' },
    { id: 'agy', name: 'Antigravity', short: 'Ag' },
    { id: 'kimi2', name: 'Kimi (2)', short: 'K2' },
    { id: 'kimi3', name: 'Kimi (3)', short: 'K3' },
];

// メニューのグリッド列数（2 = 2x2）
const GRID_COLUMNS = 2;

function cachePath(providerId) {
    return GLib.build_filenamev([
        GLib.get_user_cache_dir(), 'ai-usage', `${providerId}.json`,
    ]);
}

// install.sh がここへ取得スクリプトを置く（リポジトリの場所に依存させない）
const FETCH_SCRIPT = GLib.build_filenamev([
    GLib.get_home_dir(), '.local', 'bin', 'ai-usage-fetch',
]);

// 表示の再描画間隔（残り時間のカウントダウン用）
const TICK_SECONDS = 30;
// この秒数を超えて更新がないキャッシュは「古い」扱い
const STALE_SECONDS = 15 * 60;

const PACE_WARN_POINTS = 1;
const PACE_CRIT_POINTS = 20;
// 残量がこの割合（%）を切ったら、理想との差ではなく残量を表示する
const LOW_REMAINING_PCT = 5;

const FIVE_HOUR_SECONDS = 5 * 60 * 60;
const SEVEN_DAY_SECONDS = 7 * 24 * 60 * 60;
const JST_OFFSET_SECONDS = 9 * 60 * 60;
const MINI_BAR_WIDTH = 110;
const MINI_BAR_HEIGHT = 7;
const MINI_BAR_OVERLAY_HEIGHT = 11;
const IDEAL_MARKER_WIDTH = 2;

// セルの補足行・エラー行はこの文字数で切り詰める（メニューが伸びすぎないように）
const SUB_MAX_CHARS = 40;

function decodeBytes(bytes) {
    if (typeof TextDecoder !== 'undefined')
        return new TextDecoder('utf-8').decode(bytes);
    return imports.byteArray.toString(bytes);
}

function readCache(providerId) {
    try {
        const [ok, contents] = GLib.file_get_contents(cachePath(providerId));
        if (!ok)
            return null;
        return JSON.parse(decodeBytes(contents));
    } catch (e) {
        return null;
    }
}

function formatPct(pct) {
    if (typeof pct !== 'number' || !isFinite(pct))
        return '--%';
    return `${pct.toFixed(1)}%`;
}

/* 使用率 − 理想使用率。正は超過、負は余裕（パーセントポイント）。 */
function paceDelta(pct, idealPct) {
    if (typeof pct !== 'number' || !isFinite(pct) ||
        typeof idealPct !== 'number' || !isFinite(idealPct))
        return null;
    return pct - idealPct;
}

function formatPace(delta) {
    if (typeof delta !== 'number' || !isFinite(delta))
        return '--';
    const text = Math.abs(delta).toFixed(1);
    if (text === '0.0')
        return text;
    return delta > 0 ? `+${text}` : `−${text}`;
}

/* 現在の枠の使用率。リセット時刻を過ぎた値は前の枠のものなので null */
function currentPct(usage) {
    const { pct, resets_at: resetsAt } = usage || {};
    if (typeof pct !== 'number' || !isFinite(pct) ||
        (typeof resetsAt === 'number' && resetsAt <= Date.now() / 1000))
        return null;
    return pct;
}

/* 使い切りは full、残りわずかなら残量、それ以外は理想との差 */
function formatStatus(pct, delta) {
    if (typeof pct === 'number' && pct >= 100)
        return 'full';
    if (typeof pct === 'number' && 100 - pct < LOW_REMAINING_PCT)
        return `残り${Math.max(0.1, 100 - pct).toFixed(1)}%`;
    return formatPace(delta);
}

function statusClass(pct, delta) {
    if (typeof pct === 'number' && pct >= 100)
        return 'ai-usage-crit';
    const pace = paceClass(delta);
    if (typeof pct === 'number' && 100 - pct < LOW_REMAINING_PCT)
        return pace === 'ai-usage-crit' ? pace : 'ai-usage-warn';
    return pace;
}

function paceClass(delta) {
    if (typeof delta !== 'number' || !isFinite(delta))
        return '';
    const rounded = Math.round(delta);
    if (rounded >= PACE_CRIT_POINTS)
        return 'ai-usage-crit';
    if (rounded >= PACE_WARN_POINTS)
        return 'ai-usage-warn';
    return rounded < 0 ? 'ai-usage-ahead' : '';
}

function truncate(text, maxChars) {
    if (!text)
        return '';
    return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

/* リセットまでの残り時間を短く（あと 2日3時間 / あと 4時間10分 / あと 5分） */
function formatRemaining(epochSeconds) {
    if (!epochSeconds)
        return null;
    const diff = epochSeconds - Date.now() / 1000;
    if (diff <= 0)
        return 'まもなく';
    const totalMinutes = Math.floor(diff / 60);
    const days = Math.floor(totalMinutes / (60 * 24));
    const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
    const minutes = totalMinutes % 60;
    if (days > 0)
        return `${days}日${hours}時間`;
    if (hours > 0)
        return `${hours}時間${minutes}分`;
    return `${minutes}分`;
}

function jstDate(epochSeconds) {
    return new Date((epochSeconds + JST_OFFSET_SECONDS) * 1000);
}

function formatClock(date) {
    return `${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')}`;
}

function formatJstDateTime(epochSeconds) {
    const date = jstDate(epochSeconds);
    return `${date.getUTCMonth() + 1}/${date.getUTCDate()} ${formatClock(date)} JST`;
}

/* 今日なら時刻だけ、別の日なら日付つきで短く */
function formatWhen(epochSeconds) {
    const today = Math.floor((Date.now() / 1000 + JST_OFFSET_SECONDS) / 86400);
    const day = Math.floor((epochSeconds + JST_OFFSET_SECONDS) / 86400);
    return day === today ? `${formatClock(jstDate(epochSeconds))} JST` : formatJstDateTime(epochSeconds);
}

/* 枠の区別に必要な末尾の 5h/7d を残して短くする */
function forecastLabel(label, maxChars) {
    const text = label || '';
    const suffix = (text.match(/ (5h|7d)$/) || [''])[0];
    return truncate(text.slice(0, text.length - suffix.length), maxChars - suffix.length) + suffix;
}

/* 直近の増加ペースが続いた場合の見込み。予測がない枠は null */
function forecastLine(label, usage) {
    // 使い切った枠は full と表示するので、上限到達の予測は出さない。
    if (usage && usage.pct >= 100)
        return null;
    const limitAt = usage && usage.forecast && usage.forecast.limit_at;
    if (typeof limitAt !== 'number' || !isFinite(limitAt))
        return null;
    const nowSeconds = Date.now() / 1000;
    const resetsAt = usage.resets_at;
    if (typeof resetsAt === 'number' && isFinite(resetsAt)) {
        if (resetsAt <= nowSeconds)
            return null;
        if (limitAt >= resetsAt)
            return { text: `${label} 通常リセットまで持つ見込み`, reaches: false };
    }
    if (limitAt - nowSeconds < 60)
        return { text: `${label} まもなく上限`, reaches: true };
    return {
        text: `${label} 上限 ${formatWhen(limitAt)}（あと${formatRemaining(limitAt)}）`,
        reaches: true,
    };
}

/* 現在時刻までに使ってよい理想使用率（リセット時に 100% になる均等ペース） */
function idealUsagePct(resetsAt, windowSeconds) {
    if (typeof resetsAt !== 'number' || !isFinite(resetsAt) ||
        typeof windowSeconds !== 'number' || !isFinite(windowSeconds) ||
        windowSeconds <= 0)
        return null;

    const remaining = resetsAt - Date.now() / 1000;
    if (remaining <= 0)
        return null;
    return Math.max(0, Math.min(100, (1 - remaining / windowSeconds) * 100));
}

function weeklyResetCreditGoal(resetsAt, expirations) {
    if (!Number.isFinite(resetsAt) || !Array.isArray(expirations))
        return null;

    const now = Date.now() / 1000;
    const start = resetsAt - SEVEN_DAY_SECONDS;
    return expirations.find(expiry => Number.isFinite(expiry) &&
        expiry > now && expiry > start &&
        expiry < resetsAt && expiry < now + SEVEN_DAY_SECONDS) ?? null;
}

function scopedWindowSeconds(item) {
    if (typeof item.window_seconds === 'number' && isFinite(item.window_seconds))
        return item.window_seconds;
    // 更新前のキャッシュとの互換用。Claude の scoped は週間枠、AGY は末尾に 5h/7d が付く。
    return /\b5h$/.test(item.label || '') ? FIVE_HOUR_SECONDS : SEVEN_DAY_SECONDS;
}

/* 小さな使用率バー（divisions > 1 で等分の目安線つき） */
class MiniBar {
    constructor(divisions) {
        // CSS の px は HiDPI 倍率で拡大されるが、FixedLayout の座標値は拡大されない。
        // 背景とオーバーレイを同じ座標系に揃えるため、固定座標側へ倍率を掛ける。
        this._scaleFactor = St.ThemeContext.get_for_stage(global.stage).scale_factor;

        // すべての要素を同じ固定座標系に置き、内容による横幅の変化を防ぐ。
        this._actor = new St.Widget({
            style_class: 'ai-mini-bar',
            layout_manager: new Clutter.FixedLayout(),
            x_expand: false,
        });

        this._track = new St.Widget({
            style_class: 'ai-mini-bar-track',
        });
        this._track.set_position(0, this._scaled(
            (MINI_BAR_OVERLAY_HEIGHT - MINI_BAR_HEIGHT) / 2
        ));
        this._actor.add_child(this._track);

        this._fill = new St.Widget({
            style_class: 'ai-mini-bar-fill',
        });
        this._fill.set_position(0, this._scaled(
            (MINI_BAR_OVERLAY_HEIGHT - MINI_BAR_HEIGHT) / 2
        ));
        this._actor.add_child(this._fill);

        if (divisions > 1) {
            for (let i = 1; i < divisions; i++) {
                const tick = new St.Widget({ style_class: 'ai-usage-tick' });
                tick.set_position(
                    this._scaled(i * MINI_BAR_WIDTH / divisions - 1),
                    this._scaled((MINI_BAR_OVERLAY_HEIGHT - MINI_BAR_HEIGHT) / 2)
                );
                this._actor.add_child(tick);
            }
        }

        // 理想線は最後に追加して、塗りと日区切りより手前に描く。
        this._ideal = new St.Widget({
            style_class: 'ai-ideal-marker',
        });
        this._actor.add_child(this._ideal);
    }

    _scaled(cssPixels) {
        return Math.round(cssPixels * this._scaleFactor);
    }

    get actor() {
        return this._actor;
    }

    setPct(pct, idealPct, colorClass) {
        const ratio = typeof pct === 'number' && isFinite(pct)
            ? Math.max(0, Math.min(100, pct)) : 0;
        this._fill.set_width(this._scaled(Math.max(
            ratio * MINI_BAR_WIDTH / 100,
            ratio > 0 ? 2 : 0
        )));
        this._fill.style_class = `ai-mini-bar-fill ${colorClass}`.trim();

        if (typeof idealPct === 'number' && isFinite(idealPct)) {
            const idealRatio = Math.max(0, Math.min(100, idealPct));
            const left = Math.max(0, Math.min(
                MINI_BAR_WIDTH - IDEAL_MARKER_WIDTH,
                idealRatio * MINI_BAR_WIDTH / 100 - IDEAL_MARKER_WIDTH / 2
            ));
            this._ideal.set_position(this._scaled(left), 0);
            this._ideal.visible = true;
        } else {
            this._ideal.visible = false;
        }
    }
}

/* 1 プロバイダ分のグリッドセル（名前 + 5h/7d バー行 + スコープ行 + 補足行） */
class ProviderCell {
    constructor(provider) {
        this.provider = provider;
        this.box = new St.BoxLayout({
            vertical: true,
            style_class: 'ai-provider-cell',
        });

        this._nameLabel = new St.Label({
            text: provider.name,
            style_class: 'ai-provider-name',
            x_expand: true,
        });
        this.box.add_child(this._nameLabel);

        this._fiveRow = this._makeBarRow('5h', 0);
        this._sevenRow = this._makeBarRow('7d', 7);

        this._scopedRows = [];

        this._sub = new St.Label({
            style_class: 'ai-cell-sub',
            x_expand: true,
        });
        this._sub.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._sub.clutter_text.line_wrap = false;
        this.box.add_child(this._sub);

        this._weeklyReset = new St.Label({ style_class: 'ai-cell-sub', visible: false });
        this._creditDeadline = new St.Label({ style_class: 'ai-cell-goal', visible: false });
        this.box.add_child(this._weeklyReset);
        this.box.add_child(this._creditDeadline);

        this._forecast = new St.BoxLayout({ vertical: true, visible: false });
        this.box.add_child(this._forecast);
    }

    _makeBarRow(label, divisions) {
        const box = new St.BoxLayout({ style_class: 'ai-bar-row' });
        const lab = new St.Label({
            text: label,
            style_class: 'ai-bar-label',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const bar = new MiniBar(divisions);
        const pct = new St.Label({
            style_class: 'ai-bar-pct',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const pace = new St.Label({
            style_class: 'ai-bar-pace',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(lab);
        box.add_child(bar.actor);
        box.add_child(pct);
        box.add_child(pace);
        // スコープ行は後から増えるので、補足行より上（バーの並び）に差し込む。
        if (this._sub)
            this.box.insert_child_below(box, this._sub);
        else
            this.box.add_child(box);
        return { box, lab, bar, pct, pace };
    }

    _setBarRow(row, usage, idealPct = null) {
        const current = currentPct(usage);
        const delta = paceDelta(usage.pct, idealPct);
        const colorClass = statusClass(current, delta);
        row.pct.text = formatPct(usage.pct);
        row.pct.style_class = `ai-bar-pct ${colorClass}`.trim();
        row.pace.text = formatStatus(current, delta);
        row.pace.style_class = `ai-bar-pace ${colorClass}`.trim();
        row.bar.setPct(usage.pct, idealPct, colorClass);
    }

    _updateScopedRows(scoped) {
        const items = (scoped || []).filter(s => s && typeof s.pct === 'number');

        while (this._scopedRows.length > items.length) {
            const row = this._scopedRows.pop();
            row.box.destroy();
        }
        while (this._scopedRows.length < items.length)
            this._scopedRows.push(this._makeBarRow('', 0));

        items.forEach((item, i) => {
            const row = this._scopedRows[i];
            row.lab.text = truncate(item.label, 16);
            this._setBarRow(
                row,
                item,
                idealUsagePct(item.resets_at, scopedWindowSeconds(item))
            );
        });
    }

    /* data はキャッシュ JSON。null = 未取得。戻り値はパネル描画用の状態 */
    render(data) {
        // ログアウト後やトークン失効後に前回の成功データが残っていても表示しない。
        const hiddenErrors = ['no_credentials', 'token_expired'];
        const five = data?.five_hour || {};
        const seven = data?.seven_day || {};
        const fivePct = currentPct(five);
        const sevenPct = currentPct(seven);
        const visible = !!data && !(data.ok === false && hiddenErrors.includes(data.error)) &&
            (fivePct !== null || sevenPct !== null ||
                (data.scoped || []).some(usage => currentPct(usage) !== null));
        this.box.visible = visible;
        if (!visible)
            return null;

        // キャッシュ側のラベル（複数アカウントの Kimi など）があればそれを使う
        this._nameLabel.text = data.label || this.provider.name;

        const stale = !data.fetched_at ||
            (Date.now() / 1000 - data.fetched_at) > STALE_SECONDS;

        const creditDeadline = weeklyResetCreditGoal(seven.resets_at, data.reset_credit_expirations);
        const announced = weeklyResetCreditGoal(seven.resets_at, [data.announced_reset_at]);
        const usesAnnouncement = announced !== null && (creditDeadline === null || announced < creditDeadline);
        const creditGoal = usesAnnouncement ? announced : creditDeadline;
        const fiveIdeal = idealUsagePct(five.resets_at, FIVE_HOUR_SECONDS);
        // 週間枠の開始時刻を保ち、期限までの期間で 0% から 100% に進める。
        const sevenIdeal = creditGoal === null
            ? idealUsagePct(seven.resets_at, SEVEN_DAY_SECONDS)
            : idealUsagePct(creditGoal, SEVEN_DAY_SECONDS - (seven.resets_at - creditGoal));
        this._setBarRow(this._fiveRow, five, fiveIdeal);
        this._setBarRow(this._sevenRow, seven, sevenIdeal);
        this._updateScopedRows(data.scoped);

        this._weeklyReset.visible = data.ok !== false && Number.isFinite(seven.resets_at);
        this._creditDeadline.visible = this._weeklyReset.visible && creditGoal !== null;
        if (this._weeklyReset.visible) {
            const countdown = formatRemaining(seven.resets_at);
            const remaining = countdown === 'まもなく' ? '更新待ち' : `あと${countdown}`;
            this._weeklyReset.text = `週間リセット ${formatJstDateTime(seven.resets_at)}（${remaining}）`;
        }
        if (this._creditDeadline.visible)
            this._creditDeadline.text = `${usesAnnouncement ? "一斉リセット予定" : "無料リセット期限"} ${formatJstDateTime(creditGoal)}（ペース目標）`;

        if (data.ok === false) {
            this._sub.text = truncate(
                `⚠ ${data.error_message || data.error || '取得に失敗しました'}`,
                SUB_MAX_CHARS
            );
            this._sub.style_class = 'ai-cell-sub ai-cell-error';
        } else {
            const fiveLeft = formatRemaining(five.resets_at);
            const parts = [];
            if (fiveLeft)
                parts.push(`5h あと${fiveLeft}`);
            if (stale)
                parts.push('更新停止?');
            this._sub.text = parts.join(' · ');
            this._sub.style_class = 'ai-cell-sub';
        }
        this._sub.visible = !!this._sub.text;

        // 取得が止まっている間は、古い速度に基づく予測を出さない。
        const lines = data.ok === false || stale ? [] : [
            forecastLine('5h', data.five_hour),
            forecastLine('7d', data.seven_day),
            ...(data.scoped || []).map(s => s && forecastLine(forecastLabel(s.label, 16), s)),
        ].filter(Boolean);
        this._forecast.destroy_all_children();
        for (const line of lines) {
            this._forecast.add_child(new St.Label({
                text: line.text,
                style_class: `ai-cell-forecast ${line.reaches ? 'ai-usage-crit' : ''}`.trim(),
            }));
        }
        this._forecast.visible = lines.length > 0;

        return {
            fivePct,
            sevenPct,
            fiveDelta: paceDelta(five.pct, fiveIdeal),
            sevenDelta: paceDelta(seven.pct, sevenIdeal),
            stale,
            failed: data.ok === false,
            fetchedAt: data.fetched_at || 0,
            short: data.short || null,
        };
    }
}

// 取得スクリプトの多重起動を防ぐ共通フラグ
let _fetching = false;

function runFetch(onDone) {
    if (_fetching)
        return;
    if (!GLib.file_test(FETCH_SCRIPT, GLib.FileTest.IS_EXECUTABLE))
        return;
    _fetching = true;
    try {
        const proc = Gio.Subprocess.new(
            [FETCH_SCRIPT],
            Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
        );
        proc.wait_async(null, () => {
            _fetching = false;
            if (onDone)
                onDone();
        });
    } catch (e) {
        _fetching = false;
        logError(e, 'ai-ratelimit: 取得スクリプトを起動できません');
    }
}

const AiIndicator = GObject.registerClass(
class AiIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.5, 'AI Rate Limit', false);

        this._label = new St.Label({
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'ai-usage-panel-label',
        });
        this._label.text = 'AI —';
        this._panelBox = new St.BoxLayout();
        this._panelBox.add_child(this._label);
        this._panelLabels = new Map(PROVIDERS.map(provider => {
            const label = new St.Label({
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'ai-usage-panel-label',
                visible: false,
            });
            this._panelBox.add_child(label);
            return [provider.id, label];
        }));
        this.add_child(this._panelBox);

        // 2x2 グリッドに並べるプロバイダセル
        this._grid = new St.Widget({
            layout_manager: new Clutter.GridLayout({
                orientation: Clutter.Orientation.VERTICAL,
                column_homogeneous: true,
            }),
            style_class: 'ai-provider-grid',
        });
        const gridItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'ai-provider-grid-item',
        });
        // PopupBaseMenuItem が左側に確保する空のチェックマーク領域をなくし、左右余白を揃える。
        gridItem.setOrnament(PopupMenu.Ornament.HIDDEN);
        gridItem.add_child(this._grid);
        this.menu.addMenuItem(gridItem);

        // データがあるセルだけを _render() で詰めて配置する。
        // 非表示セルを先に attach すると、空のグリッド行が残ってしまう。
        this._cells = PROVIDERS.map(provider => new ProviderCell(provider));
        this._gridSignature = '';

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._footerItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'ai-usage-status',
        });
        this._footerItem.setOrnament(PopupMenu.Ornament.HIDDEN);
        const footer = new St.BoxLayout({
            style_class: 'ai-usage-footer',
            x_expand: true,
        });
        this._statusLabel = new St.Label({
            style_class: 'ai-usage-status-label',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._refreshButton = new St.Button({
            label: '今すぐ更新',
            style_class: 'button ai-usage-refresh-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
        });
        this._refreshButton.connect('clicked', () => runFetch(() => this._render()));
        footer.add_child(this._statusLabel);
        footer.add_child(this._refreshButton);
        this._footerItem.add_child(footer);
        this.menu.addMenuItem(this._footerItem);

        this.menu.connect('open-state-changed', (menu, isOpen) => {
            if (isOpen) {
                this._render();
                runFetch(() => this._render());
            }
        });

        this._startMonitors();
        this._startTicker();
        this._render();
        runFetch(() => this._render());
    }

    _startMonitors() {
        this._monitors = [];
        for (const provider of PROVIDERS) {
            try {
                const file = Gio.File.new_for_path(cachePath(provider.id));
                const monitor = file.monitor_file(Gio.FileMonitorFlags.NONE, null);
                const monitorId = monitor.connect('changed', () => {
                    // 書き込み途中を拾わないよう少しだけ遅らせる
                    if (this._debounceId)
                        GLib.source_remove(this._debounceId);
                    this._debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                        this._debounceId = 0;
                        this._render();
                        return GLib.SOURCE_REMOVE;
                    });
                });
                this._monitors.push({ monitor, monitorId });
            } catch (e) {
                logError(e, 'ai-ratelimit: ファイル監視を開始できません');
            }
        }
    }

    _startTicker() {
        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, TICK_SECONDS, () => {
            this._render();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _render() {
        // パネル: 理想ペースとの差を 5h/7d の順に表示する。
        const visibleCells = [];
        let latestFetch = 0;

        for (const cell of this._cells) {
            const state = cell.render(readCache(cell.provider.id));
            const label = this._panelLabels.get(cell.provider.id);
            label.visible = !!state;
            if (!state)
                continue;
            visibleCells.push(cell);
            latestFetch = Math.max(latestFetch, state.fetchedAt);

            const { fivePct, sevenPct, fiveDelta, sevenDelta } = state;
            const short = state.short || cell.provider.short;
            label.text = `${short} ${formatStatus(fivePct, fiveDelta)}/${formatStatus(sevenPct, sevenDelta)}`;

            // 各ツールを個別に色付け。欠測値は余裕として扱わない。
            const windowClasses = [statusClass(fivePct, fiveDelta), statusClass(sevenPct, sevenDelta)];
            const deltas = [fiveDelta, sevenDelta].filter(d => typeof d === 'number' && isFinite(d));
            const classes = ['ai-usage-panel-label'];
            const alert = ['ai-usage-crit', 'ai-usage-warn'].find(c => windowClasses.includes(c));
            if (alert)
                classes.push(alert);
            else if (deltas.length)
                classes.push(paceClass(Math.max(...deltas)));
            if (state.stale || state.failed)
                classes.push('ai-usage-stale');
            label.style_class = classes.filter(Boolean).join(' ');
        }

        this._reflowGrid(visibleCells);
        this._label.visible = !visibleCells.length;
        this._label.style_class = 'ai-usage-panel-label ai-usage-stale';
        this._statusLabel.text = visibleCells.length
            ? `＋超過 / −余裕（pt） · 5h/7d · 更新 ${latestFetch ? formatWhen(latestFetch) : '--:--'}`
            : 'ログイン済みのツールのデータがありません';
    }

    _reflowGrid(visibleCells) {
        const signature = visibleCells.map(cell => cell.provider.id).join(',');
        if (signature === this._gridSignature)
            return;

        for (const cell of this._cells) {
            if (cell.box.get_parent() === this._grid)
                this._grid.remove_child(cell.box);
        }
        visibleCells.forEach((cell, i) => {
            this._grid.layout_manager.attach(
                cell.box,
                i % GRID_COLUMNS, Math.floor(i / GRID_COLUMNS), 1, 1
            );
        });
        this._gridSignature = signature;
    }

    destroy() {
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        if (this._debounceId) {
            GLib.source_remove(this._debounceId);
            this._debounceId = 0;
        }
        for (const { monitor, monitorId } of this._monitors || []) {
            if (monitorId)
                monitor.disconnect(monitorId);
            monitor.cancel();
        }
        this._monitors = [];
        for (const cell of this._cells || [])
            cell.box.destroy();
        this._cells = [];
        super.destroy();
    }
});

class Extension {
    constructor(uuid) {
        this._uuid = uuid;
        this._indicator = null;
    }

    enable() {
        this._indicator = new AiIndicator();
        // 時計（dateMenu）のすぐ右に置く
        Main.panel.addToStatusArea(this._uuid, this._indicator, 1, 'center');
    }

    disable() {
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }
}

function init(meta) {
    return new Extension(meta.uuid);
}
