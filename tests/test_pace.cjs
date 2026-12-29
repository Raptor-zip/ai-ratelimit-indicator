const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {test} = require('node:test');

const now = 1_800_000_000;
class Actor { add_child() {} set_position() {} }
const context = vm.createContext({
    global: {stage: {}},
    Date: class extends Date { static now() { return now * 1000; } },
    imports: {
        gi: {
            GLib: {build_filenamev: parts => parts.join('/'), get_home_dir: () => '', get_user_cache_dir: () => ''},
            GObject: {registerClass: cls => cls},
            Clutter: {ActorAlign: {}, FixedLayout: class {}},
            St: {BoxLayout: Actor, Label: Actor, Widget: Actor, ThemeContext: {get_for_stage: () => ({scale_factor: 1})}},
        },
        ui: {main: {}, panelMenu: {Button: class {}}, popupMenu: {}},
        misc: {extensionUtils: {getCurrentExtension: () => ({})}},
    },
});
const source = fs.readFileSync(path.join(__dirname, '../extension/ai-ratelimit@raptor-zip.github.io/extension.js'), 'utf8');
vm.runInContext(source + '\nglobalThis.api = {idealUsagePct, paceDelta, formatPace, paceClass, formatPct, currentPct, formatStatus, statusClass, ProviderCell, AiIndicator, forecastLine, forecastLabel, formatJstDateTime};', context);
const {idealUsagePct, paceDelta, formatPace, paceClass, formatPct, currentPct, formatStatus, statusClass, ProviderCell, AiIndicator, forecastLine, forecastLabel, formatJstDateTime} = context.api;

test('equal usage has opposite pace meaning early and late in a window', () => {
    for (const window of [18000, 604800]) {
        const early = paceDelta(50, idealUsagePct(now + window * 0.75, window));
        const late = paceDelta(50, idealUsagePct(now + window * 0.25, window));
        assert.equal(formatPace(early), '+25.0');
        assert.equal(paceClass(early), 'ai-usage-crit');
        assert.equal(formatPace(late), '−25.0');
        assert.equal(paceClass(late), 'ai-usage-ahead');
    }
});

test('unknown and expired resets never imply spare capacity', () => {
    for (const reset of [null, NaN, now, now - 1]) {
        const delta = paceDelta(25, idealUsagePct(reset, 18000));
        assert.equal(delta, null);
        assert.equal(formatPace(delta), '--');
        assert.equal(paceClass(delta), '');
    }
    assert.equal(paceDelta(null, 50), null);
    assert.equal(formatPace(-0.01), '0.0');
    assert.equal(paceClass(-0.1), '');
    assert.equal(paceClass(1), 'ai-usage-warn');
});

test('providers are colored independently and hidden providers leave no panel entry', () => {
    const labels = new Map(['claude', 'codex', 'kimi'].map(id => [id, {}]));
    const state = delta => ({fiveDelta: null, sevenDelta: delta, fetchedAt: now});
    const indicator = {
        _cells: [
            {provider: {id: 'claude', short: 'Cl'}, render: () => state(25)},
            {provider: {id: 'codex', short: 'Cx'}, render: () => state(-25)},
            {provider: {id: 'kimi', short: 'Km'}, render: () => null},
        ],
        _panelLabels: labels, _label: {}, _statusLabel: {},
        _reflowGrid(cells) { this.visibleCount = cells.length; },
    };
    AiIndicator.prototype._render.call(indicator);
    assert.equal(labels.get('claude').text, 'Cl --/+25.0');
    assert.match(labels.get('claude').style_class, /ai-usage-crit/);
    assert.equal(labels.get('codex').text, 'Cx --/−25.0');
    assert.match(labels.get('codex').style_class, /ai-usage-ahead/);
    assert.equal(labels.get('kimi').visible, false);
    assert.equal(indicator.visibleCount, 2);
});

test('logging out hides retained successful data', () => {
    const cell = {box: {}};
    assert.equal(ProviderCell.prototype.render.call(cell, {
        ok: false, error: 'no_credentials', fetched_at: now,
        five_hour: {pct: 25, resets_at: now + 9000},
    }), null);
    assert.equal(cell.box.visible, false);
});

test('providers without current usage are hidden, including HTTP errors', () => {
    for (const data of [
        {ok: false, error: 'http_error', error_message: 'HTTP 400'},
        {ok: true, fetched_at: now},
        {ok: false, error: 'http_error', fetched_at: now - 3600,
            five_hour: {pct: 25, resets_at: now - 1}},
    ]) {
        const cell = {box: {visible: true}};
        assert.equal(ProviderCell.prototype.render.call(cell, data), null);
        assert.equal(cell.box.visible, false);
    }
});

test('forecast line distinguishes running out from outlasting the window', () => {
    const line = (limitAt, resetsAt) => forecastLine('5h', {forecast: {limit_at: limitAt}, resets_at: resetsAt});
    assert.equal(forecastLine('5h', {pct: 10}), null);
    assert.equal(line(now + 3600, now - 1), null);
    assert.equal(line(now + 7200, now + 3600).reaches, false);
    assert.match(line(now + 7200, now + 3600).text, /リセットまで持つ/);
    const reaches = line(now + 4200, now + 7200);
    assert.equal(reaches.reaches, true);
    assert.match(reaches.text, /^5h 上限 .*（あと1時間10分）$/);
    assert.equal(line(now - 10, now + 7200).text, '5h まもなく上限');
    assert.equal(line(now + 4200, null).reaches, true);
    assert.equal(line(now + 59, now + 7200).text, '5h まもなく上限');
    assert.equal(forecastLabel('Claude/GPT 5h', 16), 'Claude/GPT 5h');
    assert.equal(forecastLabel('GPT-5.3-Codex-Spark 7d', 16), 'GPT-5.3-Code… 7d');
    assert.equal(forecastLabel('Fable', 16), 'Fable');
});

test('scoped bar rows are inserted above the sub line and forecast', () => {
    const calls = [];
    const sandbox = {_sub: 'sub', box: {insert_child_below: (row, sibling) => calls.push(sibling), add_child: () => calls.push('end')}};
    ProviderCell.prototype._makeBarRow.call(sandbox, '', 0);
    assert.deepEqual(calls, ['sub']);
});

test('an earlier Codex reset deadline changes weekly pace in the menu and panel', () => {
    const day = 86400;
    const cell = {
        provider: {name: 'Codex'},
        box: {}, _nameLabel: {}, _sub: {}, _weeklyReset: {}, _creditDeadline: {},
        _forecast: {destroy_all_children() {}},
        _fiveRow: {}, _sevenRow: {},
        _setBarRow(row, usage, ideal) { row.ideal = ideal; },
        _updateScopedRows() {},
    };
    const data = {
        fetched_at: now,
        five_hour: {pct: 45, resets_at: now + 9000},
        seven_day: {pct: 70, resets_at: now + 5 * day},
    };
    const render = expirations => ProviderCell.prototype.render.call(cell, {
        ...data, reset_credit_expirations: expirations,
    });
    const earlyGoal = render([now - 1, now + day, now + 2 * day]);
    assert.equal(formatPace(earlyGoal.sevenDelta), '+3.3');
    assert.equal(formatPace(earlyGoal.fiveDelta), '−5.0');
    assert.equal(formatPace(paceDelta(70, cell._sevenRow.ideal)), '+3.3');
    assert.equal(cell._creditDeadline.visible, true);
    assert.equal(cell._creditDeadline.text, '無料リセット期限 1/16 17:00 JST（ペース目標）');
    assert.equal(cell._weeklyReset.text, '週間リセット 1/20 17:00 JST（あと5日0時間）');

    for (const expirations of [undefined, [], [now], [now + 6 * day], [now + 7 * day]]) {
        assert.equal(formatPace(render(expirations).sevenDelta), '+41.4');
        assert.equal(cell._creditDeadline.visible, false);
        assert.match(cell._weeklyReset.text, /週間リセット .*JST（あと5日0時間）/);
    }

    data.seven_day.resets_at = now + 8 * day;
    assert.equal(render([now + 7 * day]).sevenDelta, 70);
    assert.match(cell._weeklyReset.text, /週間リセット .*JST（あと8日0時間）/);
});

test('a UTC deadline after 15:00 is on the next day in JST', () => {
    const deadline = Date.parse('2026-12-12T22:40:10.026Z') / 1000;
    const line = forecastLine('7d', {forecast: {limit_at: now + 86400}});
    assert.match(line.text, /1\/16 17:00 JST/);
    assert.equal(formatJstDateTime(deadline), '12/13 07:40 JST');
});

test('used-up and nearly used-up windows replace the pace deviation', () => {
    assert.equal(formatPct(17.0853), '17.1%');
    assert.equal(formatStatus(100, 33), 'full');
    assert.equal(formatStatus(104, null), 'full');
    assert.equal(statusClass(100, -1), 'ai-usage-crit');
    assert.equal(formatStatus(96, 33), '残り4.0%');
    assert.equal(formatStatus(99.99, 33), '残り0.1%');
    assert.equal(statusClass(96, 33), 'ai-usage-crit');
    assert.equal(statusClass(96, -2), 'ai-usage-warn');
    assert.equal(formatStatus(95, 33.04), '+33.0');
    assert.equal(formatStatus(null, null), '--');
    // 前の枠を使い切った値は、リセット後の状態として扱わない。
    assert.equal(currentPct({pct: 100, resets_at: now - 1}), null);
    assert.equal(currentPct({pct: 100, resets_at: null}), 100);
    assert.equal(forecastLine('5h', {pct: 100, forecast: {limit_at: now + 60}}), null);

    const label = {};
    AiIndicator.prototype._render.call({
        _cells: [{provider: {id: 'claude', short: 'Cl'}, render: () => ({
            fivePct: 100, sevenPct: 96, fiveDelta: 33, sevenDelta: -2, fetchedAt: now})}],
        _panelLabels: new Map([['claude', label]]), _label: {}, _statusLabel: {}, _reflowGrid() {},
    });
    assert.equal(label.text, 'Cl full/残り4.0%');
    assert.match(label.style_class, /ai-usage-crit/);
});
