// accessible.js - the screen reader page (accessible.html).
//
// A second front end on the same server: the same WebSocket transport
// (transport/websocket-transport.js), the same JSON commands and messages,
// the same RX jitter buffer (rx-jitter.js) and the same TX audio frames as
// index.html. Only the presentation differs: plain HTML controls, text for
// everything that index.html draws, and announcements through two live
// regions. Nothing here changes how index.html behaves.
//
// Scope of this first version: connection and Shared Station sign-in and
// seat, frequency, tuning, VFO A/B and split, mode, filter, transmit, RX audio
// and microphone, the main level controls and the meters. ACCESSIBILITY.md
// lists what the standard page has that this one does not have yet.
//
// When the protocol changes (a message field renamed, a command added), the
// handlers below follow index.html: search for the same `case` there.
(function () {
    'use strict';

    // ------------------------------------------------------------------
    // Small helpers
    // ------------------------------------------------------------------
    function $(id) { return document.getElementById(id); }

    // Two live regions: polite for news, assertive for transmit state and
    // errors. The text is cleared first and set a moment later, so that the
    // same sentence twice in a row is spoken twice; sentences that arrive in
    // that moment are joined, not lost.
    var announceTimers = {}, announcePending = {};
    function announce(text, urgent) {
        var el = $(urgent ? 'a11yAlert' : 'a11yPolite');
        var key = urgent ? 'a' : 'p';
        if (announceTimers[key]) {
            clearTimeout(announceTimers[key]);
            if (announcePending[key] && announcePending[key] !== text) text = announcePending[key] + '. ' + text;
        }
        announcePending[key] = text;
        el.textContent = '';
        announceTimers[key] = setTimeout(function () {
            announceTimers[key] = null; announcePending[key] = '';
            el.textContent = text;
        }, 80);
    }

    // 14074000 -> "14.074 MHz", 14074500 -> "14.0745 MHz",
    // 145212500 -> "145.2125 MHz". At least three decimals, never trailing
    // zeros beyond them: short to listen to, exact to the hertz.
    function formatFreq(hz) {
        if (!(hz > 0)) return 'unknown';
        var mhz = (hz / 1e6).toFixed(6).replace(/0+$/, '');
        var dot = mhz.indexOf('.');
        while (mhz.length - dot - 1 < 3) mhz += '0';
        return mhz + ' MHz';
    }

    // What the operator typed, to hertz. Under 1000 is megahertz (14.074),
    // under a million is kilohertz (14074, 146520), anything larger is hertz.
    // A unit typed after the number (k, khz, m, mhz, hz) wins.
    function parseFreq(text) {
        var t = String(text).trim().toLowerCase().replace(/\s+/g, '').replace(',', '.');
        var unit = null;
        var m = t.match(/^([0-9.]+)(mhz|khz|hz|m|k)?$/);
        if (!m) return 0;
        var v = parseFloat(m[1]);
        if (!(v > 0)) return 0;
        unit = m[2] || '';
        if (unit === 'mhz' || unit === 'm') return Math.round(v * 1e6);
        if (unit === 'khz' || unit === 'k') return Math.round(v * 1e3);
        if (unit === 'hz') return Math.round(v);
        if (v < 1000) return Math.round(v * 1e6);
        if (v < 1e6) return Math.round(v * 1e3);
        return Math.round(v);
    }

    // sMeter is dB relative to S9; one S unit is 6 dB, S0 is -54 (REST_API.md).
    function formatSMeter(db) {
        if (db === null || db === undefined || isNaN(db)) return 'no reading';
        if (db <= 0) return 'S' + Math.max(0, Math.min(9, Math.round((db + 54) / 6)));
        return 'S9 plus ' + Math.round(Math.min(60, db)) + ' dB';
    }

    // A level's raw range on the wire: 0..255 unless the rig file says
    // otherwise (rigInfo.levelRanges). RF power in watts (rfPowerUnit "W",
    // Yaesu and Kenwood) is shown and sent as watts, not a percent.
    var levelRange = {};
    var powerInWatts = false;
    function rangeOf(id) { return levelRange[id] || { min: 0, max: 255 }; }
    function inWatts(id) { return id === 'rfPower' && powerInWatts; }
    function pctOf(raw, id) {
        var r = rangeOf(id);
        var p = Math.round(((raw || 0) - r.min) / (r.max - r.min) * 100);
        return Math.max(0, Math.min(100, p));
    }
    function rawOf(pct, id) {
        var r = rangeOf(id);
        return Math.round(r.min + pct / 100 * (r.max - r.min));
    }
    function levelText(id, v) { return v + (inWatts(id) ? ' watts' : ' percent'); }

    // ------------------------------------------------------------------
    // State, as the server last told it
    // ------------------------------------------------------------------
    var S = {
        connected: false, everConnected: false, rigUp: false, model: '', name: '',
        freq: 0, vfoA: 0, vfoB: 0, vfo: 'A', mode: '', modes: [], filter: null, filters: [], width: null,
        split: false, tx: false, sMeter: null, power: null, swr: null, powerOn: true,
        audioAvailable: false, audioRate: 48000, audioOn: false, txAudioAvailable: false
    };
    var access = { shared: false, user: null, can: { control: true, tx: true, admin: true }, denied: {}, needsSeat: {} };
    var seat = {};
    var authSetup = false;

    // ------------------------------------------------------------------
    // Transport and sending
    // ------------------------------------------------------------------
    var transport = new window.WebSocketRigTransport();
    var reconnectTimer = null;
    var pttSentHere = false;
    var closedForSignIn = false;

    // Shared Station: the server refuses what this account or the seat does
    // not allow; saying so here, in words, is the difference between a
    // control that seems dead and one that explains itself.
    // Why the server would refuse this command for us, in words, or ''.
    function refusal(cmd) {
        if (!transport.isOpen()) return 'Not connected to the server';
        if (!access.shared) return '';
        if (access.denied[cmd]) return 'Your account cannot do that: ' + access.denied[cmd] + ' access is needed';
        if (seat.enabled && !seat.mine && access.needsSeat[cmd]) {
            return seat.holder ? seat.holder.name + ' has the seat. Use Ask for the seat, in the Seat section.'
                               : 'Take the seat first, in the Seat section.';
        }
        return '';
    }
    function send(obj) {
        if (!transport.isOpen()) { announce('Not connected to the server', true); return false; }
        var ownKeyUp = (obj.cmd === 'setPTT' && obj.value === false && pttSentHere) ||
                       (obj.cmd === 'enableMic' && obj.value === false);
        var why = ownKeyUp ? '' : refusal(obj.cmd);
        if (why) { announce(why, true); return false; }
        if (obj.cmd === 'setPTT') pttSentHere = obj.value === true;
        transport.sendCommand(obj);
        return true;
    }

    // A slider dragged with arrow keys sends at most every 120 ms.
    var throttles = {};
    function throttledSend(key, obj) {
        if (throttles[key]) clearTimeout(throttles[key]);
        throttles[key] = setTimeout(function () { throttles[key] = null; send(obj); }, 120);
    }

    function connect() {
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        transport.connect();
    }
    function scheduleReconnect() {
        if (!$('loginSection').hidden) return;      // the sign-in form reconnects
        if (!reconnectTimer) reconnectTimer = setTimeout(connect, 3000);
    }

    transport.addEventListener('open', function () {
        S.connected = true;
        send({ cmd: 'getStatus' });
        // A visitor who signed in kept their audio across the new socket.
        if (S.audioOn) transport.sendCommand({ cmd: 'enableAudio', value: true });
        if (S.everConnected && !closedForSignIn) announce('Connected to the server again');
        closedForSignIn = false;
        S.everConnected = true;
        renderConnection();
    });
    transport.addEventListener('close', function (e) {
        // A socket we replaced ourselves (a visitor signing in: connect()
        // closes the old one) is not the connection going away.
        if (e && e.detail && e.detail.target && e.detail.target !== transport.ws) return;
        var code = e && e.detail && e.detail.code;
        var was = S.connected;
        S.connected = false; S.rigUp = false;
        pttSentHere = false;
        stopTxTimer();
        if (micOn || micStarting) stopMic();
        if (S.audioOn) stopAudio(true);
        S.audioAvailable = false; S.txAudioAvailable = false;
        // 4401: the server wants a session first (Shared Station). That is
        // the sign-in form, not a lost connection.
        closedForSignIn = code === 4401;
        if (code === 4401) { if ($('loginSection').hidden) showLogin('Please sign in.'); }
        else if (was) announce('Connection to the server lost. Trying again.', true);
        renderConnection(); renderAudio(); renderTx();
        scheduleReconnect();
    });
    transport.addEventListener('message', function (e) { handleMessage(e.detail); });
    transport.addEventListener('binary', function (e) { handleBinary(e.detail); });

    // ------------------------------------------------------------------
    // Messages from the server (the same cases as index.html handleMessage)
    // ------------------------------------------------------------------
    function applyCaps(msg) {
        if (msg.model) S.model = msg.model;
        if (msg.modes) { S.modes = msg.modes.slice(); renderModes(); }
        if (msg.filters) { S.filters = msg.filters.slice(); renderFilters(); }
        if (msg.levelRanges !== undefined) applyLevelRanges(msg);
        if (msg.audioAvailable) { S.audioAvailable = true; S.audioRate = msg.audioSampleRate || 48000; }
        if (msg.txAudioAvailable !== undefined) S.txAudioAvailable = !!msg.txAudioAvailable;
        renderAudio();
        applyRigCaps(msg);
    }

    function applyVfo(msg) {
        if (msg.vfoAFrequency !== undefined) S.vfoA = msg.vfoAFrequency;
        if (msg.vfoBFrequency !== undefined) S.vfoB = msg.vfoBFrequency;
        if (msg.selectedVfo === 'A' || msg.selectedVfo === 'B' || msg.selectedVfo === 'MEM') {
            if (S.vfo !== msg.selectedVfo && S.everConnected && S.freq) announce('VFO ' + msg.selectedVfo);
            S.vfo = msg.selectedVfo;
        }
        var f = 0;
        if (S.vfo === 'MEM') { if (msg.frequency !== undefined) f = msg.frequency; }
        else if (msg.vfoAFrequency !== undefined || msg.vfoBFrequency !== undefined) f = S.vfo === 'A' ? S.vfoA : S.vfoB;
        else if (msg.frequency !== undefined) f = msg.frequency;
        if (f > 0) setFreq(f);
        renderVfo();
    }

    function handleMessage(msg) {
        switch (msg.type) {
        case 'rigInfo':
            applyCwInfo(msg);
            if (msg.name !== undefined) S.name = msg.name || '';
            if (msg.connected) { S.rigUp = true; applyCaps(msg); }
            else if (msg.connected === false) { S.rigUp = false; }
            renderConnection();
            sayConnectionOnce();
            break;
        case 'rigConnected':
            applyCwInfo(msg);
            S.rigUp = true;
            applyCaps(msg);
            renderConnection();
            announce('Radio connected' + (S.model ? ': ' + S.model : ''));
            setTimeout(function () { send({ cmd: 'getStatus' }); }, 1500);
            break;
        case 'status':
            // A tab opened before a server upgrade reloads to get the page
            // that matches the new server (the same guard as index.html).
            if (msg.buildId !== undefined) {
                if (window._srvBuildId && window._srvBuildId !== msg.buildId) { location.reload(); return; }
                window._srvBuildId = msg.buildId;
            }
            applyRadio(msg);
            break;
        case 'update':
            applyRadio(msg);
            if (msg.powerState !== undefined) {
                if (S.powerOn !== !!msg.powerState) announce(msg.powerState ? 'Radio is on' : 'Radio is off');
                S.powerOn = !!msg.powerState;
                renderConnection();
                renderPower();
            }
            break;
        case 'meters':
            applyMeters(msg);
            if (msg.transmitting !== undefined) setTx(!!msg.transmitting);
            break;
        case 'audioAvailable':
            if (msg.available) { S.audioAvailable = true; S.audioRate = msg.sampleRate || 48000; }
            else { S.audioAvailable = false; if (S.audioOn) stopAudio(true); }
            if (msg.txAudioAvailable !== undefined) S.txAudioAvailable = !!msg.txAudioAvailable;
            renderAudio();
            break;
        case 'audioStatus':
            if (msg.enabled && msg.sampleRate) S.audioRate = msg.sampleRate;
            break;
        case 'audioError':
            announce('Audio problem on the server: ' + (msg.reason || 'unknown'), true);
            break;
        case 'access':
            applyAccess(msg);
            break;
        case 'authRequired':
            authSetup = !!msg.setupRequired;
            showLogin(msg.reason || '');
            break;
        case 'stationFull':
            announce('The station is full (' + msg.max + ' connections). Reload the page to try again.', true);
            break;
        case 'seat':
            seat = msg || {};
            renderSeat();
            break;
        case 'seatLost':
            pttSentHere = false;
            stopTxTimer();
            if (micOn || micStarting) stopMic();
            announce('You lost the seat' + (msg.to ? ' to ' + msg.to : '') + (msg.reason ? ': ' + msg.reason : ''), true);
            break;
        case 'cwMacrosChanged':
            adoptCwMacros(msg.macros, msg.labels);
            break;
        case 'stationChanged':
            setMyCall(msg.callsign || '');
            break;
        case 'seatNotice':
            if (msg.text) announce(msg.text);
            break;
        case 'denied':
            announce(msg.reason || ('That needs ' + msg.need + ' access'), true);
            if (msg.cmd === 'setPTT') { pttSentHere = false; stopTxTimer(); renderTx(); }
            if (msg.cmd === 'enableMic' && (micOn || micStarting)) stopMic();
            break;
        case 'error':
            if (msg.message) console.error('Server error:', msg.message);
            break;
        }
    }

    function applyRadio(msg) {
        applyVfo(msg);
        if (msg.mode !== undefined) setMode(msg.mode);
        if (msg.filter !== undefined) setFilter(msg.filter);
        if (msg.filterWidth !== undefined) setWidth(msg.filterWidth);
        if (msg.split !== undefined) { S.split = !!msg.split; renderVfo(); }
        if (msg.transmitting !== undefined) setTx(!!msg.transmitting);
        ['afGain', 'rfGain', 'squelch', 'rfPower', 'micGain'].forEach(function (k) {
            if (msg[k] !== undefined) setLevel(k, msg[k]);
        });
        applyMeters(msg);
        applyRigSettings(msg);
    }

    function applyMeters(msg) {
        if (msg.sMeter !== undefined) S.sMeter = msg.sMeter;
        if (msg.powerMeter !== undefined) S.power = msg.powerMeter;
        if (msg.swrMeter !== undefined) S.swr = msg.swrMeter;
        renderMeterThrottled();
    }

    function applyAccess(msg) {
        access.shared = !!msg.shared;
        access.anonymous = access.shared && !!msg.anonymous;
        access.role = msg.role || '';
        if (access.anonymous) authSetup = !!msg.setupRequired;
        if (!access.shared) {
            access = { shared: false, user: null, can: { control: true, tx: true, admin: true }, denied: {}, needsSeat: {} };
        } else {
            access.user = msg.user || null;
            access.can = msg.can || { control: false, tx: false, admin: false };
            access.denied = msg.denied || {};
            access.needsSeat = msg.needsSeat || {};
        }
        renderConnection();
        renderSeat();
        renderAccount();
    }

    // ------------------------------------------------------------------
    // Frequency
    // ------------------------------------------------------------------
    var freqAnnounceTimer = null;
    function setFreq(hz) {
        if (hz === S.freq) return;
        var first = !S.freq;
        S.freq = hz;
        $('freqText').textContent = formatFreq(hz);
        // The knob sends a stream of updates: speak where it stopped. The
        // first reading after the page opens is shown, not spoken.
        if (!first && $('optFreq').checked) {
            if (freqAnnounceTimer) clearTimeout(freqAnnounceTimer);
            freqAnnounceTimer = setTimeout(function () {
                freqAnnounceTimer = null;
                announce(formatFreq(S.freq));
            }, 700);
        }
    }

    function tune(dir) {
        if (!(S.freq > 0)) { announce('The frequency is not known yet'); return; }
        var step = parseInt($('stepSel').value, 10) || 1000;
        // Steps of 1 kHz and up land on the step grid, like index.html's
        // arrow keys; smaller steps move from where the VFO is.
        var f = step >= 1000
            ? (dir > 0 ? Math.floor(S.freq / step) * step + step : Math.ceil(S.freq / step) * step - step)
            : S.freq + dir * step;
        if (f > 0) send({ cmd: 'setFrequency', value: f });
    }

    $('freqForm').addEventListener('submit', function (ev) {
        ev.preventDefault();
        var hz = parseFreq($('freqInput').value);
        if (!hz) { announce('That is not a frequency. Try 14.074 or 7074.', true); return; }
        if (send({ cmd: 'setFrequency', value: hz })) {
            $('freqInput').value = '';
            if (!$('optFreq').checked) announce('Going to ' + formatFreq(hz));
        }
    });
    $('tuneUpBtn').addEventListener('click', function () { tune(1); });
    $('tuneDownBtn').addEventListener('click', function () { tune(-1); });

    // ------------------------------------------------------------------
    // VFO and split
    // ------------------------------------------------------------------
    function renderVfo() {
        var other = S.vfo === 'A' ? S.vfoB : S.vfoA;
        var t = S.vfo === 'MEM' ? 'Memory mode.' : 'VFO ' + S.vfo + '.';
        if (S.vfo !== 'MEM' && other > 0) t += ' VFO ' + (S.vfo === 'A' ? 'B' : 'A') + ' is ' + formatFreq(other) + '.';
        if (S.split) t += ' Split is on.';
        $('vfoText').textContent = t;
        $('vfoABtn').setAttribute('aria-pressed', String(S.vfo === 'A'));
        $('vfoBBtn').setAttribute('aria-pressed', String(S.vfo === 'B'));
        $('splitBtn').setAttribute('aria-pressed', String(S.split));
    }
    $('vfoABtn').addEventListener('click', function () { send({ cmd: 'selectVFO', value: 'A' }); });
    $('vfoBBtn').addEventListener('click', function () { send({ cmd: 'selectVFO', value: 'B' }); });
    $('swapBtn').addEventListener('click', function () { if (send({ cmd: 'swapVFO' })) announce('Swapped A and B'); });
    $('equalBtn').addEventListener('click', function () { if (send({ cmd: 'equalizeVFO' })) announce('Copied A to B'); });
    $('splitBtn').addEventListener('click', function () {
        if (send({ cmd: 'setSplit', value: !S.split })) announce(S.split ? 'Split off' : 'Split on');
    });

    // ------------------------------------------------------------------
    // Mode and filter
    // ------------------------------------------------------------------
    function renderModes() {
        var sel = $('modeSel');
        sel.innerHTML = '';
        var list = S.modes.slice();
        if (S.mode && list.indexOf(S.mode) < 0) list.unshift(S.mode);
        list.forEach(function (m) {
            var o = document.createElement('option');
            o.value = m; o.textContent = m;
            sel.appendChild(o);
        });
        sel.value = S.mode;
    }
    function setMode(mode) {
        if (mode === null) mode = '';
        if (mode === S.mode) return;
        var had = S.mode;
        S.mode = mode;
        if (S.modes.indexOf(mode) < 0) renderModes();
        if (document.activeElement !== $('modeSel')) $('modeSel').value = mode;
        if (had && mode && $('optMode').checked) announce('Mode ' + mode);
        renderCwMode();
    }
    $('modeSel').addEventListener('change', function () {
        var v = $('modeSel').value;
        if (v && v !== S.mode) send({ cmd: 'setMode', value: v });
    });

    function filterName(num) {
        for (var i = 0; i < S.filters.length; i++) if (S.filters[i].num === num) return S.filters[i].name || ('Filter ' + num);
        return 'Filter ' + num;
    }
    // A radio with no filter list in its rig file (the Yaesus) reports the
    // passband width instead: show that, read-only, rather than FIL1-3 the
    // radio does not have.
    function setWidth(hz) {
        hz = hz | 0;
        var had = S.width;
        S.width = hz > 0 ? hz : null;
        renderWidth();
        if (had && S.width && had !== S.width && $('optMode').checked) announce('Width ' + S.width + ' hertz');
    }
    function renderWidth() {
        var byWidth = !S.filters.length && !!S.width;
        $('filterField').hidden = byWidth;
        $('widthField').hidden = !byWidth;
        if (S.width) $('widthText').textContent = S.width + ' Hz';
    }
    function renderFilters() {
        renderWidth();
        var sel = $('filterSel');
        sel.innerHTML = '';
        var list = S.filters.length ? S.filters : [{ num: 1, name: 'FIL1' }, { num: 2, name: 'FIL2' }, { num: 3, name: 'FIL3' }];
        list.forEach(function (f) {
            var o = document.createElement('option');
            o.value = String(f.num); o.textContent = f.name || ('Filter ' + f.num);
            sel.appendChild(o);
        });
        if (S.filter !== null) sel.value = String(S.filter);
    }
    function setFilter(num) {
        if (num === S.filter) return;
        var had = S.filter;
        S.filter = num;
        if (!$('filterSel').options.length) renderFilters();
        if (document.activeElement !== $('filterSel')) $('filterSel').value = num === null ? '' : String(num);
        if (had !== null && num !== null && $('optMode').checked) announce(filterName(num));
    }
    $('filterSel').addEventListener('change', function () {
        var v = parseInt($('filterSel').value, 10);
        if (v && v !== S.filter) send({ cmd: 'setFilter', value: v });
    });

    // ------------------------------------------------------------------
    // Levels: 0-255 on the wire, percent on the page
    // ------------------------------------------------------------------
    var levelTouched = {};
    function applyLevelRanges(msg) {
        levelRange = {};
        Object.keys(msg.levelRanges || {}).forEach(function (k) {
            var r = msg.levelRanges[k];
            if (r && r.max > r.min) levelRange[k] = { min: r.min | 0, max: r.max | 0 };
        });
        powerInWatts = msg.rfPowerUnit === 'W' && !!levelRange.rfPower;
        var el = $('rfPower');
        if (powerInWatts) {
            // The slider is the radio's own watts: arrows step 1 W, Page Up/Down 10 W.
            el.min = levelRange.rfPower.min; el.max = levelRange.rfPower.max;
        } else {
            el.min = 0; el.max = 100;
        }
        el.setAttribute('aria-valuetext', levelText('rfPower', el.value));
    }
    function setLevel(id, raw) {
        var el = $(id);
        if (!el) return;
        // Leave a slider alone while the operator is moving it.
        if (document.activeElement === el && Date.now() - (levelTouched[id] || 0) < 1500) return;
        var v = inWatts(id) ? raw : pctOf(raw, id);
        el.value = v;
        el.setAttribute('aria-valuetext', levelText(id, el.value));
    }
    ['afGain', 'rfGain', 'squelch', 'rfPower', 'micGain'].forEach(function (id) {
        var el = $(id);
        el.setAttribute('aria-valuetext', levelText(id, el.value));
        el.addEventListener('input', function () {
            levelTouched[id] = Date.now();
            el.setAttribute('aria-valuetext', levelText(id, el.value));
            var v = parseInt(el.value, 10);
            throttledSend(id, { cmd: el.dataset.cmd, value: inWatts(id) ? v : rawOf(v, id) });
        });
    });

    // ------------------------------------------------------------------
    // Meters
    // ------------------------------------------------------------------
    function meterSentence() {
        if (S.tx) {
            var p = S.power !== null ? Math.round(S.power) + ' watts' : 'power not known';
            var w = S.swr !== null ? ', SWR ' + (Math.round(S.swr * 10) / 10) : '';
            return 'Transmitting, ' + p + w;
        }
        return 'S-meter ' + formatSMeter(S.sMeter);
    }
    var meterRenderPending = false;
    function renderMeterThrottled() {
        // Meters arrive many times a second; the text follows at 2 Hz and is
        // not a live region, so it is read only when asked for.
        if (meterRenderPending) return;
        meterRenderPending = true;
        setTimeout(function () { meterRenderPending = false; $('meterText').textContent = meterSentence(); }, 500);
    }
    $('readMeterBtn').addEventListener('click', function () { announce(meterSentence()); });

    // ------------------------------------------------------------------
    // Transmit
    // ------------------------------------------------------------------
    var TX_LIMIT_MS = 180000;   // the same three minutes as index.html's PTT latch
    var txTimer = null;
    function startTxTimer() {
        stopTxTimer();
        txTimer = setTimeout(function () {
            txTimer = null;
            unkey();
            announce('Transmit time limit reached. Back to receive.', true);
        }, TX_LIMIT_MS);
    }
    function stopTxTimer() { if (txTimer) { clearTimeout(txTimer); txTimer = null; } }

    // Any CW mode the radio names: Icom CW / CW-R, Yaesu CW-U / CW-L, Kenwood CW-R.
    function isCwName(m) { return /^CW(-[A-Z]+)?$/.test(m || ''); }
    function isCw() { return isCwName(S.mode); }

    function key() {
        if (S.tx || pttSentHere) return;
        if (!isCw()) {
            if (S.audioAvailable && !S.audioOn) { announce('Turn on Receive audio first, in the Audio section.', true); return; }
            if (S.txAudioAvailable && window.isSecureContext && !micOn) { announce('Turn on the Microphone first, in the Audio section.', true); return; }
        }
        flushRx();
        if (send({ cmd: 'setPTT', value: true })) startTxTimer();
        renderTx();
    }
    var releaseTimer = null;
    function unkey() {
        stopTxTimer();
        if (!pttSentHere && !S.tx) return;
        // 300 ms for the last of the TX audio to reach the radio (index.html).
        if (releaseTimer) clearTimeout(releaseTimer);
        releaseTimer = setTimeout(function () {
            releaseTimer = null;
            send({ cmd: 'setPTT', value: false });
            renderTx();
        }, 300);
    }
    function togglePtt() { if (S.tx || pttSentHere) unkey(); else key(); }

    // Alt+Shift+X: stop everything this page is sending. It reaches the page
    // from inside a text box, where a screen reader in focus mode keeps the
    // first Escape for itself (NVDA, on a real FT-991A: the radio stayed on
    // transmit until a second Escape). It stops only this page's own
    // transmission, so it needs no seat.
    var stopHooks = [];         // more senders add a function returning true if it stopped something
    // It does every part that applies: cuts what a sender is sending, then
    // unkeys. While the radio's keyer sends CW the radio reports transmit, so
    // both are true then; one sentence says it all, and the "Receiving" that
    // follows the radio's own key-up is not said a second time.
    var quietRxUntil = 0;
    var stopNote = '';   // a hook's word on what it could not stop at once
    function stopAll(silentIfNothing) {
        var stopped = false;
        stopNote = '';
        stopHooks.forEach(function (f) { if (f()) stopped = true; });
        var keyed = S.tx || pttSentHere;
        if (keyed) unkey();
        if (stopped && stopNote) {
            // The radio is still sending the part it has: say so, and let
            // setTx say "Receiving" when it really ends.
            announce(stopNote, true);
        } else if (stopped) {
            quietRxUntil = Date.now() + 3000;
            announce('Stopped sending. Receiving.', true);
        } else if (keyed) {
            // setTx says "Receiving" when the radio reports it
        } else if (!silentIfNothing) {
            announce('Nothing to stop. Receiving.', true);
        }
    }

    var rxSayTimer = null;   // CW text: "Receiving" waits out a break-in gap
    var txByPtt = false;     // this key-down came from the Transmit button / Alt+Shift+T
    var cwTextAt = 0;        // when CW text last went to the radio
    function setTx(tx) {
        if (tx === S.tx) return;
        S.tx = tx;
        var byPtt = txByPtt;
        if (tx) txByPtt = pttSentHere;
        if (!tx) { stopTxTimer(); pttSentHere = false; }
        var quiet = !tx && Date.now() <= quietRxUntil;
        if (!tx) quietRxUntil = 0;
        if (tx && rxSayTimer) {
            // Back on the air within a break-in gap between words: "Receiving"
            // was never said, so neither is "Transmitting" again.
            clearTimeout(rxSayTimer); rxSayTimer = null;
        } else if (tx) {
            // In CW the gate lets a key through without audio or a microphone
            // (the radio's keyer makes the signal), so say why it keyed.
            announce(isCw() ? 'Transmitting, CW' : 'Transmitting', true);
        } else if (!quiet && isCw() && !byPtt && Date.now() - cwTextAt < 120000) {
            if (rxSayTimer) clearTimeout(rxSayTimer);
            rxSayTimer = setTimeout(function () { rxSayTimer = null; if (!S.tx) announce('Receiving', true); }, 900);
        } else if (!quiet) {
            announce('Receiving', true);
        }
        renderTx();
        $('meterText').textContent = meterSentence();
    }
    function renderTx() {
        var on = S.tx || pttSentHere;
        // Write only what changed: a needless DOM write near an announcement
        // was a suspect for NVDA reading the stop twice.
        var t = S.tx ? 'Transmitting' : 'Receiving';
        if ($('txState').textContent !== t) $('txState').textContent = t;
        $('txState').className = S.tx ? 'on' : '';
        if ($('pttBtn').getAttribute('aria-pressed') !== String(on)) $('pttBtn').setAttribute('aria-pressed', String(on));
    }
    $('pttBtn').addEventListener('click', togglePtt);
    window.addEventListener('pagehide', function () { if (pttSentHere) transport.sendCommand({ cmd: 'setPTT', value: false }); });

    // ------------------------------------------------------------------
    // RX audio: the same worklet and jitter buffer as index.html
    // ------------------------------------------------------------------
    var audioCtx = null, gainNode = null, workletNode = null, scriptNode = null, jb = null, useWorklet = false;

    function savedVolume() {
        try { var v = parseInt(localStorage.getItem('wfA11yVolume'), 10); return isNaN(v) ? 100 : v; } catch (e) { return 100; }
    }
    function volumeGain() { var v = parseInt($('volSlider').value, 10) / 100; return v * v; }

    function startAudio() {
        if (!S.audioAvailable) { announce('This server has no receive audio from the radio', true); return; }
        if (audioCtx) stopAudio(true);
        audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: S.audioRate });
        audioCtx.resume().catch(function () {});
        gainNode = audioCtx.createGain();
        gainNode.gain.value = volumeGain();
        gainNode.connect(audioCtx.destination);
        var opts = { lockMs: 0, targetMs: 0 };
        if (audioCtx.audioWorklet && window.isSecureContext) {
            var url = window.wfRxWorkletUrl();
            audioCtx.audioWorklet.addModule(url).then(function () {
                URL.revokeObjectURL(url);
                if (!audioCtx) return;
                workletNode = new AudioWorkletNode(audioCtx, 'wfweb-audio-processor', { processorOptions: opts });
                workletNode.connect(gainNode);
                useWorklet = true;
                audioStarted();
            }).catch(function () { URL.revokeObjectURL(url); startScriptProcessor(opts); });
        } else {
            startScriptProcessor(opts);
        }
    }
    function startScriptProcessor(opts) {
        if (!audioCtx) return;
        jb = new window.WfJitterBuffer(audioCtx.sampleRate, opts);
        scriptNode = audioCtx.createScriptProcessor(4096, 0, 1);
        scriptNode.onaudioprocess = function (e) { jb.pull(e.outputBuffer.getChannelData(0)); };
        scriptNode.connect(gainNode);
        useWorklet = false;
        audioStarted();
    }
    function audioStarted() {
        if (send({ cmd: 'enableAudio', value: true })) {
            S.audioOn = true;
            announce('Receive audio on');
        } else {
            stopAudio(true);
        }
        renderAudio();
    }
    function stopAudio(quiet) {
        if (S.audioOn && transport.isOpen()) transport.sendCommand({ cmd: 'enableAudio', value: false });
        S.audioOn = false;
        if (workletNode) { workletNode.disconnect(); workletNode = null; }
        if (scriptNode) { scriptNode.disconnect(); scriptNode = null; }
        if (gainNode) { gainNode.disconnect(); gainNode = null; }
        jb = null; useWorklet = false;
        if (audioCtx) { audioCtx.close(); audioCtx = null; }
        if (!quiet) announce('Receive audio off');
        renderAudio();
    }
    function flushRx() {
        if (useWorklet && workletNode) workletNode.port.postMessage('flush');
        else if (jb) jb.flush();
    }
    function handleBinary(buf) {
        if (buf.byteLength < 8) return;
        if (new DataView(buf).getUint8(0) !== 0x02 || !S.audioOn) return;   // 0x02: RX audio
        if (audioCtx && audioCtx.state !== 'running') audioCtx.resume().catch(function () {});
        var pcm = new Int16Array(buf, 6);
        var f = new Float32Array(pcm.length);
        for (var i = 0; i < pcm.length; i++) f[i] = pcm[i] / 32768;
        if (cwDec.on) cwFeed(f, S.audioRate);   // the rate index.html uses (handleAudioData)
        if (useWorklet && workletNode) workletNode.port.postMessage(f, [f.buffer]);
        else if (jb) jb.push(f);
    }
    $('rxAudioBtn').addEventListener('click', function () { if (S.audioOn) stopAudio(false); else startAudio(); });
    $('volSlider').value = savedVolume();
    $('volSlider').setAttribute('aria-valuetext', $('volSlider').value + ' percent');
    $('volSlider').addEventListener('input', function () {
        var v = $('volSlider').value;
        $('volSlider').setAttribute('aria-valuetext', v + ' percent');
        if (gainNode) gainNode.gain.value = volumeGain();
        try { localStorage.setItem('wfA11yVolume', v); } catch (e) {}
    });

    // ------------------------------------------------------------------
    // Microphone: 48 kHz Int16 frames of type 0x03, as index.html sends them
    // ------------------------------------------------------------------
    var micOn = false, micStarting = false, micStream = null, micCtx = null, micNode = null, micSeq = 0;
    var CAPTURE_SRC = [
        'class WfwebCaptureProcessor extends AudioWorkletProcessor {',
        '  process(inputs) {',
        '    var input = inputs[0]; if (!input || !input[0] || input[0].length === 0) return true;',
        '    var s = input[0], o = new Int16Array(s.length);',
        '    for (var i = 0; i < s.length; i++) { var v = Math.max(-1, Math.min(1, s[i])); o[i] = v < 0 ? v * 32768 : v * 32767; }',
        '    this.port.postMessage(o.buffer, [o.buffer]); return true;',
        '  }',
        '}',
        'registerProcessor("wfweb-capture-processor", WfwebCaptureProcessor);'
    ].join('\n');

    function startMic() {
        if (micOn || micStarting) return;
        if (!window.isSecureContext || !navigator.mediaDevices) {
            announce('The microphone needs the secure address of this server, the one starting with https.', true);
            return;
        }
        if (!S.txAudioAvailable) { announce('This server has no transmit audio to the radio', true); return; }
        micStarting = true;
        navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } })
        .then(function (stream) {
            micStream = stream;
            micCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
            var src = micCtx.createMediaStreamSource(stream);
            var url = URL.createObjectURL(new Blob([CAPTURE_SRC], { type: 'application/javascript' }));
            return micCtx.audioWorklet.addModule(url).then(function () {
                URL.revokeObjectURL(url);
                micNode = new AudioWorkletNode(micCtx, 'wfweb-capture-processor');
                src.connect(micNode);
                micNode.port.onmessage = function (e) {
                    if (!micOn || !transport.isOpen()) return;
                    var pcm = e.data, frame = new ArrayBuffer(6 + pcm.byteLength), v = new DataView(frame);
                    v.setUint8(0, 0x03); v.setUint8(1, 0);
                    v.setUint16(2, micSeq++ & 0xffff, true); v.setUint16(4, 0, true);
                    new Uint8Array(frame, 6).set(new Uint8Array(pcm));
                    transport.sendAudioFrame(frame);
                };
                micStarting = false;
                var t = stream.getAudioTracks()[0];
                if (send({ cmd: 'enableMic', value: true, device: t ? (t.label || '') : '' })) {
                    micOn = true;
                    announce('Microphone on');
                } else {
                    stopMic(true);
                }
                renderAudio();
            });
        })
        .catch(function (err) {
            micStarting = false;
            stopMic(true);
            announce('The microphone could not start: ' + (err && err.message ? err.message : err), true);
        });
    }
    function stopMic(quiet) {
        if (micOn && transport.isOpen()) send({ cmd: 'enableMic', value: false });
        var was = micOn;
        micOn = false; micStarting = false; micSeq = 0;
        if (micNode) { micNode.disconnect(); micNode = null; }
        if (micStream) { micStream.getTracks().forEach(function (t) { t.stop(); }); micStream = null; }
        if (micCtx) { micCtx.close(); micCtx = null; }
        if (was && !quiet) announce('Microphone off');
        renderAudio();
    }
    $('micBtn').addEventListener('click', function () { if (micOn) { unkey(); stopMic(false); } else startMic(); });

    function renderAudio() {
        $('rxAudioBtn').setAttribute('aria-pressed', String(S.audioOn));
        $('micBtn').setAttribute('aria-pressed', String(micOn));
        var t = [];
        if (S.connected && S.rigUp) {
            if (!S.audioAvailable) t.push('This server has no receive audio from the radio.');
            if (!S.txAudioAvailable) t.push('This server has no transmit audio to the radio.');
            else if (!window.isSecureContext) t.push('The microphone needs the https address of this server.');
        }
        $('audioText').textContent = t.join(' ');
        renderCwDec();
    }

    // ------------------------------------------------------------------
    // Connection line
    // ------------------------------------------------------------------
    // Say once, a moment after the first rigInfo, whether the radio is there.
    // The line under the heading is read only if NVDA's reading of the page
    // starts at the top, which it often does not (it began at the links below
    // the line in a run on Windows, 2026-12-20).
    var connSpoken = false;
    function sayConnectionOnce() {
        if (connSpoken) return;
        connSpoken = true;
        setTimeout(function () { announce($('connText').textContent); }, 1000);
    }

    function renderConnection() {
        var t;
        if (!S.connected) t = 'Not connected to the server. Trying again every few seconds.';
        else if (!S.rigUp) t = 'Connected to the server. The radio is not connected.';
        else if (!S.powerOn) t = 'Connected. The radio is switched off.';
        else t = 'Connected to ' + (S.model || 'the radio') + '.';
        if (access.shared && access.user) t += ' Signed in as ' + access.user.name + '.';
        $('connText').textContent = t;
        $('rigName').textContent = S.name ? '- ' + S.name : (S.model ? '- ' + S.model : '');
        renderPower();
        document.title = 'wfweb' + (S.name || S.model ? ' - ' + (S.name || S.model) : '') + ' - accessible page';
    }

    // ------------------------------------------------------------------
    // Shared Station: sign-in and the seat
    // ------------------------------------------------------------------
    var signingOut = false;
    // asVisitor: opened by a visitor's Sign in button, who may put it away
    // again (Cancel) and go on listening. The server asking (authRequired)
    // has no Cancel: there is nothing to go back to.
    function showLogin(reason, asVisitor) {
        // Our own Sign out comes back as authRequired + close 4401 ("logged
        // out"): say it in words, once, and put the form up.
        if (signingOut) { signingOut = false; reason = 'You are signed out.'; announce('Signed out', true); }
        $('accountSection').hidden = true;
        hidePasswordForm();
        $('loginSection').hidden = false;
        $('loginCancelBtn').hidden = !asVisitor;
        $('loginReason').textContent = reason || 'This station asks you to sign in.';
        $('loginSetupNote').hidden = !authSetup;
        $('loginError').textContent = '';
        $('loginUser').focus();
    }
    function hideLogin() {
        $('loginSection').hidden = true;
        $('loginCancelBtn').hidden = true;
        $('loginPass').value = '';
        $('loginError').textContent = '';
    }
    $('loginCancelBtn').addEventListener('click', function () {
        hideLogin();
        renderAccount();
        if (!$('accountSection').hidden) $('signInBtn').focus();
        if (!S.connected) scheduleReconnect();   // held while the form was up
    });
    $('signInBtn').addEventListener('click', function () {
        showLogin('Sign in with your account to do more than a visitor can.', true);
    });

    $('loginForm').addEventListener('submit', function (ev) {
        ev.preventDefault();
        $('loginBtn').disabled = true;
        $('loginError').textContent = '';
        fetch('/api/v1/auth/login', {
            method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: $('loginUser').value.trim(), password: $('loginPass').value })
        }).then(function (r) {
            return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, status: r.status, body: j }; });
        }).then(function (res) {
            $('loginBtn').disabled = false;
            if (!res.ok) {
                var text = res.body.error || ('Sign-in failed (' + res.status + ')');
                if (res.status === 429 && res.body.retryAfter) text += '. Try again in ' + res.body.retryAfter + ' seconds.';
                $('loginError').textContent = text;
                return;
            }
            hideLogin();
            announce('Signed in');
            $('freqHead').focus();
            // A fresh socket carries the new session cookie. A visitor's open
            // one is replaced (connect() closes it): no "lost" or "connected
            // again" for that.
            closedForSignIn = true;
            connect();
        }).catch(function (err) {
            $('loginBtn').disabled = false;
            $('loginError').textContent = 'Sign-in failed: ' + err;
        });
    });

    // ------------------------------------------------------------------
    // Shared Station: the signed-in account (change password, sign out),
    // or a visitor's Sign in
    // ------------------------------------------------------------------
    function visitorText(role) {
        if (role === 'control') return 'You are a visitor: you can listen and tune the radio, but not transmit.';
        if (role === 'listen') return 'You are a visitor: you can listen, but not operate.';
        return 'You are a visitor.';
    }
    function renderAccount() {
        var u = access.shared ? access.user : null;
        var visitor = access.shared && access.anonymous;
        // Not while the sign-in form is up: it stands in for this section.
        $('accountSection').hidden = !(u || visitor) || !$('loginSection').hidden;
        $('visitorButtons').hidden = !visitor;
        $('memberButtons').hidden = !u;
        if (!u) hidePasswordForm();
        if (visitor) {
            $('accountText').textContent = visitorText(access.role) + ' Sign in to do more.';
        } else if (u) {
            $('accountText').textContent = 'Signed in as ' + u.name + ', ' + u.role +
                (u.callsign ? ', callsign ' + u.callsign : '') + '.';
        }
    }

    function hidePasswordForm() {
        $('pwForm').hidden = true;
        $('pwOpenBtn').setAttribute('aria-expanded', 'false');
        ['pwCurrent', 'pwNew', 'pwRepeat'].forEach(function (id) { $(id).value = ''; });
        $('pwError').textContent = '';
        $('pwSaveBtn').disabled = false;
    }

    $('pwOpenBtn').addEventListener('click', function () {
        if (!$('pwForm').hidden) { hidePasswordForm(); return; }
        hidePasswordForm();
        $('pwForm').hidden = false;
        $('pwOpenBtn').setAttribute('aria-expanded', 'true');
        $('pwCurrent').focus();
    });
    $('pwCancelBtn').addEventListener('click', function () {
        hidePasswordForm();
        $('pwOpenBtn').focus();
    });
    $('pwForm').addEventListener('submit', function (ev) {
        ev.preventDefault();
        var cur = $('pwCurrent').value, next = $('pwNew').value;
        // Cleared first, so the same message made twice is read again.
        function fail(text, field) {
            $('pwError').textContent = '';
            if (field) $(field).focus();
            setTimeout(function () { $('pwError').textContent = text; }, 50);
        }
        if (!cur) return fail('Type your current password.', 'pwCurrent');
        if (next.length < 8) return fail('The new password needs at least 8 characters.', 'pwNew');
        if (next !== $('pwRepeat').value) return fail('The two new passwords are different. Type them again.', 'pwRepeat');
        $('pwError').textContent = '';
        $('pwSaveBtn').disabled = true;
        fetch('/api/v1/auth/password', {
            method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ current: cur, password: next })
        }).then(function (r) {
            return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, status: r.status, body: j }; });
        }).then(function (res) {
            $('pwSaveBtn').disabled = false;
            if (res.ok) {
                hidePasswordForm();
                announce('Password changed. Other devices signed in to this account are signed out.', true);
                $('pwOpenBtn').focus();
                return;
            }
            if (res.status === 403 && /current password/.test(res.body.error || ''))
                return fail('The current password is wrong.', 'pwCurrent');
            if (res.status === 429)
                return fail('Too many wrong passwords.' + (res.body.retryAfter
                    ? ' Try again in ' + res.body.retryAfter + ' seconds.' : ' Try again later.'));
            fail('The password was not changed: ' + (res.body.error || ('error ' + res.status)) + '.');
        }).catch(function (err) {
            $('pwSaveBtn').disabled = false;
            fail('The password was not changed: ' + err + '.');
        });
    });

    // The server ends the session and closes the socket with 4401; the
    // sign-in form comes up from that (showLogin).
    $('signOutBtn').addEventListener('click', function () {
        signingOut = true;
        fetch('/api/v1/auth/logout', { method: 'POST', credentials: 'same-origin' })
            .then(function (r) { if (!r.ok) throw new Error('error ' + r.status); })
            .catch(function (err) { signingOut = false; announce('Sign out failed: ' + err.message, true); });
    });

    function seatButton(label, cmd, extra) {
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.dataset.key = cmd + (extra && extra.accept !== undefined ? ':' + extra.accept : '');
        b.addEventListener('click', function () {
            var o = extra || {};
            o.cmd = cmd;
            transport.sendCommand(o);   // seat commands are never refused locally
        });
        return b;
    }
    var lastSeatText = '';
    function renderSeat() {
        var on = access.shared && seat.enabled;
        $('seatSection').hidden = !on;
        if (!on) return;
        var h = seat.holder, box = $('seatButtons'), t;
        var canAsk = access.can.control;
        // The buttons are rebuilt on every seat message. A screen reader
        // user on one of them (say, just after Take the seat) must not be
        // dropped onto the page body: focus goes to the button with the
        // same command, else the first one, else the seat text.
        var had = box.contains(document.activeElement) ? document.activeElement.dataset.key : null;
        box.innerHTML = '';
        if (seat.mine) {
            t = 'You have the seat.';
            box.appendChild(seatButton('Release the seat', 'seatRelease'));
            if (seat.request) {
                t += ' ' + seat.request.name + ' asks for the seat.';
                box.appendChild(seatButton('Hand over', 'seatHandover', { accept: true }));
                box.appendChild(seatButton('Decline', 'seatHandover', { accept: false }));
            }
        } else if (seat.offer) {
            t = 'The seat is free for you for ' + seat.offer.secs + ' seconds.';
            box.appendChild(seatButton('Take the seat', 'seatAccept'));
            box.appendChild(seatButton('Pass', 'seatCancel'));
        } else if (h) {
            if (seat.requested) { t = 'You asked ' + h.name + ' for the seat.'; box.appendChild(seatButton('Withdraw the request', 'seatCancel')); }
            else if (seat.position) { t = h.name + ' has the seat. You are number ' + seat.position + ' in line.'; box.appendChild(seatButton('Leave the line', 'seatCancel')); }
            else {
                t = h.name + ' has the seat.';
                var r = seat.reservation;
                if (canAsk && r && r.mine) box.appendChild(seatButton('Take the seat (your reserved time)', 'seatTake'));
                else if (canAsk) box.appendChild(seatButton('Ask for the seat', 'seatTake'));
            }
        } else if (seat.grace) {
            t = 'The seat is kept for ' + seat.grace.name + ', who dropped off.';
        } else if (seat.reservation && !seat.reservation.mine) {
            t = 'The seat is reserved for ' + seat.reservation.name + '.';
        } else {
            t = 'Nobody has the seat.';
            if (canAsk) box.appendChild(seatButton('Take the seat', 'seatTake'));
        }
        if (!canAsk && !seat.mine) t += ' Your account can listen but not operate.';
        $('seatText').textContent = t;
        if (had !== null) {
            var next = box.querySelector('button[data-key="' + had + '"]') || box.querySelector('button');
            if (next) next.focus();
            else { $('seatText').setAttribute('tabindex', '-1'); $('seatText').focus(); }
        }
        // Speak changes of who has the seat, not the seconds ticking down.
        var spoken = t.replace(/ for \d+ seconds/, '');
        if (spoken !== lastSeatText) { lastSeatText = spoken; announce(spoken); }
    }

    // ------------------------------------------------------------------
    // Band, receive and transmit settings, radio power (index.html's BAND
    // picker and FUNC tiles: the same commands and status fields)
    // ------------------------------------------------------------------
    var R = {
        bands: [], bsrReg: {}, bandLast: {}, preamps: [], atts: [], agcModes: [],
        hasTuner: false, hasCompressor: false, hasPowerControl: false,
        preamp: null, att: null, agc: null, tuner: null,
        toggles: { nbChk: null, nrChk: null, anfChk: null, compChk: null, monChk: null }
    };
    var TOGGLE_FIELD = { nbChk: 'nb', nrChk: 'nr', anfChk: 'autoNotch', compChk: 'compressor', monChk: 'monitor' };

    function applyRigCaps(msg) {
        if (msg.bands) {
            R.bands = msg.bands.filter(function (b) { return b.end > b.start && b.name !== 'Gen'; })
                .sort(function (a, b) { return a.start - b.start; });
            renderBands();
        }
        if (msg.preamps) R.preamps = msg.preamps.slice();
        if (msg.attenuators) R.atts = msg.attenuators.slice();
        if (msg.hasAgc !== undefined) R.agcModes = (msg.hasAgc && msg.agcModes) ? msg.agcModes.slice() : [];
        if (msg.hasTuner !== undefined) R.hasTuner = !!msg.hasTuner;
        if (msg.hasCompressor !== undefined) R.hasCompressor = !!msg.hasCompressor;
        if (msg.hasPowerControl !== undefined) R.hasPowerControl = !!msg.hasPowerControl;
        renderRxSettings(); renderTxSettings(); renderPower();
    }

    // A change the operator did not make here (the knob, another browser,
    // the rig refusing) is spoken; one made with the focused control is
    // already spoken by the screen reader.
    function sayChange(el, text) { if (document.activeElement !== el) announce(text); }

    function applyRigSettings(msg) {
        if (msg.preamp !== undefined) {
            var hadP = R.preamp; R.preamp = msg.preamp; renderRxSettings();
            if (hadP !== null && hadP !== R.preamp) sayChange($('preampSel'), 'Preamp ' + entryName(R.preamps, R.preamp));
        }
        if (msg.attenuator !== undefined) {
            var hadA = R.att; R.att = msg.attenuator; renderRxSettings();
            if (hadA !== null && hadA !== R.att) sayChange($('attSel'), 'Attenuator ' + entryName(R.atts, R.att));
        }
        if (msg.agc !== undefined) {
            var hadG = R.agc; R.agc = msg.agc; renderRxSettings();
            if (hadG !== null && hadG !== R.agc) sayChange($('agcSel'), 'AGC ' + entryName(R.agcModes, R.agc));
        }
        Object.keys(TOGGLE_FIELD).forEach(function (id) {
            var f = TOGGLE_FIELD[id];
            if (msg[f] === undefined) return;
            var had = R.toggles[id], now = !!msg[f];
            R.toggles[id] = now;
            $(id).checked = now;
            if (had !== null && had !== now) sayChange($(id), $(id).dataset.name + (now ? ' on' : ' off'));
        });
        // The server says hasTuner in updates too: a value proves the tuner,
        // a read the rig keeps refusing (IC-705 without the AH-705) takes it away.
        if (msg.hasTuner !== undefined && R.hasTuner !== !!msg.hasTuner) { R.hasTuner = !!msg.hasTuner; renderTxSettings(); }
        if (msg.tuner !== undefined) {
            var hadT = R.tuner; R.tuner = msg.tuner;
            renderTxSettings();
            if (hadT !== null && hadT !== R.tuner) {
                if (R.tuner === 2) announce('Tuning');
                else if (hadT === 2) announce('Tune finished, tuner ' + (R.tuner ? 'on' : 'off'));
                else sayChange($('tunerChk'), 'Antenna tuner ' + (R.tuner ? 'on' : 'off'));
            }
        }
        if (msg.frequency !== undefined || msg.vfoAFrequency !== undefined || msg.vfoBFrequency !== undefined) {
            var here = bandOf(S.freq);
            if (here) R.bandLast[here.num] = S.freq;
            renderBandSelection();
            renderRxSettings();
        }
    }

    function entryName(list, num) {
        for (var i = 0; i < list.length; i++) if (list[i].num === num) return list[i].name;
        return String(num);
    }
    // Preamp and attenuator lists can depend on the band (IC-705 above 74.8 MHz).
    function entriesHere(list) {
        return list.filter(function (e) {
            return !(e.minFreq && S.freq < e.minFreq) && !(e.maxFreq && S.freq >= e.maxFreq);
        });
    }
    function fillSelect(sel, list, value, nameOf, force) {
        var sig = list.map(function (e) { return e.num + ':' + e.name; }).join(',');
        if (sel.dataset.sig !== sig) {
            sel.innerHTML = '';
            list.forEach(function (e) {
                var o = document.createElement('option');
                o.value = String(e.num); o.textContent = nameOf ? nameOf(e) : e.name;
                sel.appendChild(o);
            });
            sel.dataset.sig = sig;
        }
        if (value !== null && (force || document.activeElement !== sel)) sel.value = String(value);
    }

    // ---- Band
    function bandOf(hz) {
        for (var i = 0; i < R.bands.length; i++) if (hz >= R.bands[i].start && hz < R.bands[i].end) return R.bands[i];
        return null;
    }
    function bandLabel(b) {
        return b.name + ' (' + formatFreq(b.start).replace(' MHz', '') + ' to ' + formatFreq(b.end) + ')';
    }
    function renderBands() {
        var sel = $('bandSel');
        sel.innerHTML = '';
        R.bands.forEach(function (b) {
            var o = document.createElement('option');
            o.value = String(b.num); o.textContent = bandLabel(b);
            sel.appendChild(o);
        });
        $('bandGoBtn').disabled = !R.bands.length;
        renderBandSelection();
    }
    function renderBandSelection() {
        var sel = $('bandSel');
        if (document.activeElement === sel || document.activeElement === $('bandGoBtn')) return;
        var b = bandOf(S.freq);
        if (b) sel.value = String(b.num);
    }
    $('bandForm').addEventListener('submit', function (e) {
        e.preventDefault();
        var num = parseInt($('bandSel').value, 10), band = null;
        R.bands.forEach(function (b) { if (b.num === num) band = b; });
        if (!band) return;
        if (band.bsr) {
            // The rig's band stacking register, as its BAND key: the band's
            // last frequency, mode and filter; the band you are on steps to
            // its next register. `save` stores where you are leaving first.
            var cur = bandOf(S.freq);
            var reg = (cur === band) ? (R.bsrReg[band.num] || 1) % 3 + 1 : (R.bsrReg[band.num] || 1);
            var msg = { cmd: 'setBand', bsr: band.bsr, reg: reg };
            if (cur && cur.bsr) msg.save = { bsr: cur.bsr, reg: R.bsrReg[cur.num] || 1 };
            if (send(msg) !== false) R.bsrReg[band.num] = reg;
        } else {
            send({ cmd: 'setFrequency', value: Math.max(band.start, Math.min(band.end - 1, R.bandLast[band.num] || band.start)) });
        }
    });

    // ---- Receive settings
    // force: put a refused choice back even in the focused list.
    function renderRxSettings(force) {
        var pres = entriesHere(R.preamps), atts = entriesHere(R.atts);
        $('preampField').hidden = pres.length < 2;
        $('attField').hidden = atts.length < 2;
        $('agcField').hidden = !R.agcModes.length;
        // Level 0 is "Off" unless the rig file names it otherwise (Yaesu: IPO),
        // so the list says what the announcement says.
        var offName = function (e) { return e.num || !e.name || /^(off|0 dB)$/i.test(e.name) ? (e.num ? e.name : 'Off') : e.name; };
        fillSelect($('preampSel'), pres, R.preamp, offName, force);
        fillSelect($('attSel'), atts, R.att, offName, force);
        fillSelect($('agcSel'), R.agcModes, R.agc, null, force);
    }
    // Preamp and attenuator are one or the other on Icom radios. The FT-991A
    // keeps AMP 1 with ATT on (read back over CAT, 2026-12-20), so a Yaesu
    // keeps both as set.
    function rxExclusive() { return cw.keyerType === 'icom' || S.manufacturer !== 'Yaesu'; }
    $('preampSel').addEventListener('change', function () {
        var v = parseInt($('preampSel').value, 10);
        if (v === R.preamp) return;
        if (v > 0 && R.att > 0 && rxExclusive() && send({ cmd: 'setAttenuator', value: 0 }) === false) { renderRxSettings(true); return; }
        if (send({ cmd: 'setPreamp', value: v }) === false) renderRxSettings(true);
    });
    $('attSel').addEventListener('change', function () {
        var v = parseInt($('attSel').value, 10);
        if (v === R.att) return;
        if (v > 0 && R.preamp > 0 && rxExclusive() && send({ cmd: 'setPreamp', value: 0 }) === false) { renderRxSettings(true); return; }
        if (send({ cmd: 'setAttenuator', value: v }) === false) renderRxSettings(true);
    });
    $('agcSel').addEventListener('change', function () {
        var v = parseInt($('agcSel').value, 10);
        if (v !== R.agc && send({ cmd: 'setAGC', value: v }) === false) renderRxSettings(true);
    });
    Object.keys(TOGGLE_FIELD).forEach(function (id) {
        $(id).addEventListener('change', function () {
            var want = $(id).checked;
            if (send({ cmd: $(id).dataset.cmd, value: want }) === false) $(id).checked = !want;
            // The rig echoes most of these; monitor it may not, so keep ours.
            else if (id === 'monChk') R.toggles[id] = want;
        });
    });

    // ---- Transmit settings
    function renderTxSettings() {
        $('compRow').hidden = !R.hasCompressor;
        $('tunerBox').hidden = !R.hasTuner;
        if (R.tuner !== null) $('tunerChk').checked = R.tuner > 0;
        $('tuneAtuBtn').textContent = R.tuner === 2 ? 'Tuning' : 'Start a tune';
    }
    $('tunerChk').addEventListener('change', function () {
        var want = $('tunerChk').checked;
        if (send({ cmd: 'setTuner', value: want ? 1 : 0 }) === false) $('tunerChk').checked = !want;
    });
    $('tuneAtuBtn').addEventListener('click', function () {
        if (send({ cmd: 'setTuner', value: 2 }) !== false) announce('Starting a tune');
    });

    // ---- Radio power
    function renderPower() {
        $('powerSection').hidden = !R.hasPowerControl || !S.rigUp;
        $('powerText').textContent = S.powerOn ? 'The radio is on.' : 'The radio is off.';
        $('powerBtn').textContent = S.powerOn ? 'Turn the radio off' : 'Turn the radio on';
        if (!S.powerOn) $('powerConfirm').hidden = true;
    }
    $('powerBtn').addEventListener('click', function () {
        if (!S.powerOn) {
            if (send({ cmd: 'setPower', value: true }) !== false) announce('Turning the radio on. This can take a few seconds.');
            return;
        }
        $('powerConfirm').hidden = false;
        $('powerYesBtn').focus();
    });
    $('powerYesBtn').addEventListener('click', function () {
        $('powerConfirm').hidden = true;
        $('powerBtn').focus();
        if (send({ cmd: 'setPower', value: false }) !== false) announce('Turning the radio off');
    });
    $('powerNoBtn').addEventListener('click', function () {
        $('powerConfirm').hidden = true;
        $('powerBtn').focus();
    });

    // ------------------------------------------------------------------
    // CW: the radio's keyer (sendCW / stopCW / setCWSpeed), paced by the
    // same WfCwKeyer model as the CW bar of index.html, the CW bar's macros
    // ([CW] Macro1..10 on the server), and the DeepCW decoder fed from the
    // receive audio (cw-decoder-worker.js, ggmorse when it cannot run).
    // ------------------------------------------------------------------
    var cw = {
        speed: 20, range: { min: 6, max: 48 }, keyerType: 'ideal', speedSent: false,
        macros: {}, labels: {}, myCall: '', wasBusy: false,
        // From rigInfo: whether the radio can send CW text at all, and whether a
        // stop lets the part the radio already has play out (FT-991A message memory).
        canSend: true, playsOut: false
    };
    try { var savedWpm = parseInt(localStorage.getItem('wfA11yCwSpeed'), 10); if (savedWpm > 0) cw.speed = savedWpm; } catch (e) {}
    var cwKeyer = new window.WfCwKeyer({
        wpm: function () { return cw.speed; },
        keyer: function () { return cw.keyerType; },
        send: function (text) { send({ cmd: 'sendCW', text: text }); },
        stopRig: function () { send({ cmd: 'stopCW' }); },
        onChange: function () { renderCwState(); }
    });
    function isCwMode() { return isCw(); }
    function cwBusy() {
        for (var i = 0; i < cwKeyer.characters.length; i++) if (cwKeyer.characters[i].status !== 'sent') return true;
        return false;
    }
    function renderCwMode() { $('cwModeNote').hidden = isCwMode(); }
    function renderCwState() {
        var busy = cwBusy();
        var left = cwKeyer.pendingText().replace(/\s+/g, ' ').trim();
        $('cwState').textContent = busy ? 'Sending: ' + left : 'Idle';
        $('cwStopBtn').disabled = !busy;
        // After a cut, what the radio already had still plays out: not "Sent",
        // and not something a second stop can stop.
        if (cw.wasBusy && !busy && !cw.cut) announce('Sent');
        if (!busy) cw.cut = false;
        cw.wasBusy = busy && !cw.cut;
    }
    function applyCwInfo(msg) {
        if (msg.manufacturer !== undefined) S.manufacturer = msg.manufacturer;
        if (msg.manufacturer !== undefined) cw.keyerType = msg.manufacturer === 'Icom' ? 'icom' : 'ideal';
        var r = msg.cwSpeedRange;
        // A max above 100 is a raw 0..255 level range from an old rig file, not WPM.
        if (r && r.max > r.min && r.max <= 100) {
            cw.range = { min: Math.max(5, r.min | 0), max: r.max | 0 };
            $('cwSpeed').min = cw.range.min; $('cwSpeed').max = cw.range.max;
            cw.speed = clampWpm(cw.speed);
        }
        $('cwSpeed').value = cw.speed;
        if (msg.hasCwSend !== undefined) cw.canSend = !!msg.hasCwSend;
        if (msg.cwStopPlaysOut !== undefined) {
            cw.playsOut = !!msg.cwStopPlaysOut;
            // Message memory: the driver takes the whole line and splits it at
            // words into the radio's 50-character messages; 20-byte frames
            // would each become a message of their own, with a gap between.
            cwKeyer.frameChars = cw.playsOut ? 400 : 20;
        }
        if (msg.cwMacros !== undefined) adoptCwMacros(msg.cwMacros, msg.cwMacroLabels);
        if (msg.stationCallsign !== undefined) setMyCall(msg.stationCallsign || '');
    }
    function clampWpm(w) { return Math.max(cw.range.min, Math.min(cw.range.max, w)); }
    function setMyCall(call) { cw.myCall = String(call || '').toUpperCase(); $('cwMyCall').value = cw.myCall || 'not set'; }

    // Hand text to the keyer; refused (wrong mode, no seat, no account
    // level) before the model takes it, so the page never shows text as
    // sending that the server dropped.
    function cwSendText(text) {
        text = String(text || '').toUpperCase().replace(/\s+/g, ' ').trim();
        if (!text) return false;
        if (!isCwMode()) { announce('Switch to CW mode first, in Mode and filter.', true); return false; }
        if (!cw.canSend) { announce("This radio can't send CW text from this page. Use a key or paddle on the radio.", true); return false; }
        var why = refusal('sendCW');
        if (why) { announce(why, true); return false; }
        if (!cw.speedSent) { send({ cmd: 'setCWSpeed', wpm: cw.speed }); cw.speedSent = true; }
        cw.cut = false;
        cwTextAt = Date.now();
        if (!cwKeyer.sendText(text + ' ')) { announce('Nothing in that line can be sent in Morse.', true); return false; }
        announce('Sending');
        return true;
    }
    var CW_PLAYS_OUT = "Can't stop the radio mid-message. Stopping after this part.";
    function cwStoppable() { return cwBusy() && !cw.cut; }
    function cwStop() {
        cw.wasBusy = false; cw.cut = true;   // stopped, not "Sent"
        cwKeyer.cut();
        announce(cw.playsOut ? CW_PLAYS_OUT : 'Stopped', true);
    }
    // A page closed or reloaded mid-line: the radio's keyer would still send
    // what it holds (up to ~26 characters) and the rest would never come, so
    // stop it, as Escape does.
    window.addEventListener('pagehide', function () { if (cwBusy()) transport.sendCommand({ cmd: 'stopCW' }); });
    $('cwForm').addEventListener('submit', function (e) {
        e.preventDefault();
        if (cwSendText($('cwText').value)) $('cwText').value = '';
    });
    $('cwStopBtn').addEventListener('click', function () { if (cwStoppable()) cwStop(); });
    // Alt+Shift+X (stopAll) cuts a CW line too; stopAll says what stopped.
    stopHooks.push(function () {
        if (!cwStoppable()) return false;
        cw.wasBusy = false; cw.cut = true;
        cwKeyer.cut();
        if (cw.playsOut) stopNote = CW_PLAYS_OUT;
        return true;
    });
    $('cwSpeed').addEventListener('change', function () {
        var w = clampWpm(parseInt($('cwSpeed').value, 10) || cw.speed);
        $('cwSpeed').value = w;
        if (w === cw.speed && cw.speedSent) return;
        cw.speed = w;
        try { localStorage.setItem('wfA11yCwSpeed', String(w)); } catch (e) {}
        if (send({ cmd: 'setCWSpeed', wpm: w }) !== false) cw.speedSent = true;
    });

    // ---- Macros
    function adoptCwMacros(macros, labels) {
        cw.macros = macros || {};
        cw.labels = labels || {};
        // A server that has never stored a CW macro: the keys as shipped.
        if (!Object.keys(cw.macros).length && window.cwDefaultMacros) {
            var d = window.cwDefaultMacros(); cw.macros = d.macros; cw.labels = d.labels;
        }
        renderCwMacros();
    }
    function macroText(slot) {
        var t = cw.macros[slot] || '';
        var theirs = $('cwTheirCall').value.trim().toUpperCase();
        if (/\[QSO\]/.test(t) && !theirs) return { error: 'Type their call first, in Their call.' };
        if (/\[CALL\]/.test(t) && !cw.myCall) return { error: 'The station has no callsign set.' };
        return { text: t.replace(/\[CALL\]/g, cw.myCall).replace(/\[QSO\]/g, theirs) };
    }
    function renderCwMacros() {
        var box = $('cwMacros');
        var had = document.activeElement && document.activeElement.parentNode === box ? document.activeElement.dataset.slot : null;
        box.innerHTML = '';
        for (var i = 1; i <= 10; i++) {
            if (!cw.macros[i]) continue;
            var b = document.createElement('button');
            b.type = 'button';
            b.dataset.slot = String(i);
            b.textContent = (cw.labels[i] || cw.macros[i]) ;
            b.setAttribute('aria-label', 'Macro ' + i + ', ' + (cw.labels[i] || cw.macros[i]));
            b.setAttribute('aria-describedby', 'cwMacroText' + i);
            var d = document.createElement('span');
            d.id = 'cwMacroText' + i; d.hidden = true; d.textContent = cw.macros[i];
            b.addEventListener('click', (function (slot) { return function () { sendCwMacro(slot); }; })(i));
            box.appendChild(b); box.appendChild(d);
        }
        if (had) { var again = box.querySelector('[data-slot="' + had + '"]'); if (again) again.focus(); }
        if (!box.children.length) box.textContent = 'No macros on this station.';
    }
    function sendCwMacro(slot) {
        if (!cw.macros[slot]) { announce('Macro ' + slot + ' is empty'); return; }
        var m = macroText(slot);
        if (m.error) { announce(m.error, true); return; }
        cwSendText(m.text);
    }

    // ---- Decoder
    var CW_RATE = 3200, CW_TICK_MS = 1000, CW_TEXT_MAX = 2000;
    var cwDec = {
        on: false, engine: null, worker: null, loaded: false, busy: false, progress: 0,
        acc: 0, accN: 0, phase: 0, chunks: [], chunkLen: 0, timer: null,
        text: '', pending: '', spokenTo: 0, sayTimer: null
    };
    function simdSupported() {
        try {
            return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));
        } catch (e) { return false; }
    }
    function renderCwDec() {
        if (!cwDec) return;   // renderAudio can run before this block has
        var t;
        if (!cwDec.on) t = 'Off';
        else if (!cwDec.loaded) t = 'Loading the decoder, ' + Math.round(cwDec.progress * 100) + ' percent';
        else if (!S.audioOn) t = 'On, waiting for receive audio';
        else t = 'On' + (cwDec.engine === 'ggmorse' ? ' (lighter decoder)' : '');
        $('cwDecState').textContent = t;
    }
    function cwDecStart() {
        cwDec.on = true; cwDec.loaded = false; cwDec.progress = 0; cwDec.busy = false;
        cwDec.chunks = []; cwDec.chunkLen = 0; cwDec.acc = 0; cwDec.accN = 0;
        var v = window.__WFWEB_V__ ? '?v=' + window.__WFWEB_V__ : '';
        if (simdSupported()) {
            cwDec.engine = 'deepcw';
            try { cwDec.worker = new Worker('cw-decoder-worker.js' + v, { type: 'module' }); }
            catch (e) { cwDec.worker = null; }
        }
        if (!cwDec.worker) {
            cwDec.engine = 'ggmorse';
            cwDec.worker = new Worker('cw-decoder-worker-ggmorse.js' + v);
        }
        var w = cwDec.worker;
        w.onmessage = function (e) { if (w === cwDec.worker) cwDecMessage(e.data); };
        w.onerror = function () { if (w === cwDec.worker) cwDecFallback(); };
        w.postMessage({ type: 'loadModel' });
        cwDec.timer = setInterval(cwDecTick, CW_TICK_MS);
        renderCwDec();
        if (!S.audioOn) announce('Decoder on. Turn on Receive audio, in the Audio section, for it to hear the radio.');
    }
    function cwDecStop() {
        cwDec.on = false;
        if (cwDec.timer) { clearInterval(cwDec.timer); cwDec.timer = null; }
        if (cwDec.worker) { cwDec.worker.terminate(); cwDec.worker = null; }
        if (cwDec.pending) { cwDec.text += cwDec.pending + ' '; cwDec.pending = ''; renderDecodedText(); }
        renderCwDec();
    }
    function cwDecFallback() {
        if (cwDec.engine === 'ggmorse') { cwDecStop(); $('cwDecChk').checked = false; announce('The CW decoder could not start in this browser.', true); return; }
        if (cwDec.worker) cwDec.worker.terminate();
        cwDec.worker = null;
        cwDec.engine = 'ggmorse'; cwDec.loaded = false; cwDec.busy = false;
        var w = new Worker('cw-decoder-worker-ggmorse.js' + (window.__WFWEB_V__ ? '?v=' + window.__WFWEB_V__ : ''));
        cwDec.worker = w;
        w.onmessage = function (e) { if (w === cwDec.worker) cwDecMessage(e.data); };
        w.onerror = function () { if (w === cwDec.worker) cwDecFallback(); };
        w.postMessage({ type: 'loadModel' });
        renderCwDec();
    }
    var lastProgressSaid = 0;
    function cwDecMessage(msg) {
        if (msg.type === 'loadProgress') {
            cwDec.progress = msg.progress || 0;
            renderCwDec();
            // Speak the download now and then, not every message.
            if (Date.now() - lastProgressSaid > 5000 && cwDec.progress < 1) {
                lastProgressSaid = Date.now();
                announce('Loading the decoder, ' + Math.round(cwDec.progress * 100) + ' percent');
            }
        } else if (msg.type === 'modelLoaded') {
            cwDec.loaded = true;
            renderCwDec();
            announce('Decoder ready');
        } else if (msg.type === 'inferenceResult') {
            cwDec.busy = false;
            var add = (msg.segments || []).map(function (sg) { return sg.text; }).join('');
            if (add) {
                cwDec.text += add;
                var over = cwDec.text.length - CW_TEXT_MAX;
                if (over > 0) { cwDec.text = cwDec.text.slice(over); cwDec.spokenTo = Math.max(0, cwDec.spokenTo - over); }
            }
            cwDec.pending = msg.pending || '';
            renderDecodedText();
            if (add) speakDecoded();
        } else if (msg.type === 'error') {
            cwDec.busy = false;
            if (!cwDec.loaded) cwDecFallback();
        }
    }
    // Receive PCM, decimated by box average to 3200 Hz like the CW bar's tap.
    function cwFeed(f, rate) {
        var df = Math.max(1, Math.round(rate / CW_RATE));
        var out = new Float32Array(Math.ceil(f.length / df) + 1), n = 0;
        for (var i = 0; i < f.length; i++) {
            cwDec.acc += f[i]; cwDec.accN++;
            if (cwDec.accN >= df) { out[n++] = cwDec.acc / df; cwDec.acc = 0; cwDec.accN = 0; }
        }
        if (!n) return;
        cwDec.chunks.push(out.subarray(0, n));
        cwDec.chunkLen += n;
        // Keep at most 12 s waiting (the worker's own window).
        while (cwDec.chunkLen > CW_RATE * 12 && cwDec.chunks.length > 1) cwDec.chunkLen -= cwDec.chunks.shift().length;
    }
    function cwDecTick() {
        if (!cwDec.on || !cwDec.loaded || cwDec.busy || !cwDec.chunkLen) return;
        var all = new Float32Array(cwDec.chunkLen), o = 0;
        cwDec.chunks.forEach(function (c) { all.set(c, o); o += c.length; });
        cwDec.chunks = []; cwDec.chunkLen = 0;
        // ggmorse answers every pass without a busy guard of its own; DeepCW
        // takes ~0.6 s of CPU per second of audio, so wait for its answer.
        cwDec.busy = cwDec.engine === 'deepcw';
        cwDec.worker.postMessage({ type: 'runInference', audioBuffer: all }, [all.buffer]);
    }
    function renderDecodedText() {
        var ta = $('cwDecText');
        var atEnd = ta.selectionStart >= ta.value.length - 1 || document.activeElement !== ta;
        var pos = ta.selectionStart;
        ta.value = cwDec.text + cwDec.pending;
        // Reading it with the arrow keys: leave the caret where it is.
        if (document.activeElement === ta && !atEnd) { ta.selectionStart = ta.selectionEnd = pos; }
        else ta.scrollTop = ta.scrollHeight;
    }
    // Committed words only (the pending tail still corrects itself), as
    // phrases: after 1.5 s with no new word, or every 4 s in a long over,
    // so back-to-back announcements do not cut each other off.
    function speakDecoded() {
        if (!$('cwDecSpeak').checked) { cwDec.spokenTo = cwDec.text.length; return; }
        if (!cwDec.firstUnsaid) cwDec.firstUnsaid = Date.now();
        if (cwDec.sayTimer) clearTimeout(cwDec.sayTimer);
        var wait = Math.max(0, Math.min(1500, 4000 - (Date.now() - cwDec.firstUnsaid)));
        cwDec.sayTimer = setTimeout(function () {
            cwDec.sayTimer = null;
            cwDec.firstUnsaid = 0;
            var t = cwDec.text.slice(cwDec.spokenTo).trim();
            cwDec.spokenTo = cwDec.text.length;
            // Not while we transmit: the decoder hears our own sidetone.
            if (t && !S.tx && !cwBusy()) announce(spellable(t));
        }, wait);
    }
    // Screen readers say "CQ" or "QRZ" as words; a space between letters
    // of a word with no vowel makes them spell it (callsigns, Q codes).
    function spellable(t) {
        return t.split(/\s+/).map(function (w) {
            return /[0-9]/.test(w) || !/[AEIOUY]/.test(w) ? w.split('').join(' ') : w;
        }).join(', ');
    }
    function readLastDecoded() {
        var all = (cwDec.text + cwDec.pending).trim();
        if (!all) { announce(cwDec.on ? 'Nothing decoded yet' : 'The CW decoder is off'); return; }
        announce(spellable(all.slice(-60).replace(/^\S*\s/, '')));
    }
    $('cwDecChk').addEventListener('change', function () { if ($('cwDecChk').checked) cwDecStart(); else cwDecStop(); });
    $('cwDecClearBtn').addEventListener('click', function () {
        cwDec.text = ''; cwDec.pending = ''; cwDec.spokenTo = 0; renderDecodedText(); announce('Cleared');
    });

    // ------------------------------------------------------------------
    // Keyboard: Alt+Shift chords, and Escape. Plain keys are left alone, so
    // screen reader browse keys and form controls work as everywhere else.
    // ------------------------------------------------------------------
    // The physical key of a chord. Keys sent by a program (an on-screen
    // keyboard, a macro tool, SendInput without a scan code) reach Chrome on
    // Windows with an empty `code`; the legacy keyCode still names the key.
    function chordKey(e) {
        if (e.code) return e.code;
        var c = e.keyCode;
        if (c >= 65 && c <= 90) return 'Key' + String.fromCharCode(c);
        if (c >= 48 && c <= 57) return 'Digit' + (c - 48);
        if (c === 38) return 'ArrowUp';
        if (c === 40) return 'ArrowDown';
        return '';
    }

    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') {
            // The same stop as Alt+Shift+X, one announcement; a stray Escape
            // (closing a list, leaving a field) with nothing going says nothing.
            if (e.repeat) return;
            if (S.tx || pttSentHere || cwStoppable()) { e.preventDefault(); stopAll(true); }
            return;
        }
        if (!(e.altKey && e.shiftKey) || e.ctrlKey || e.metaKey) return;
        var k = chordKey(e);
        // A chord held down repeats: one stop, one key, one macro per press.
        if (e.repeat && /^(KeyX|KeyT|Digit)/.test(k)) { e.preventDefault(); e.stopPropagation(); return; }
        var handled = true;
        if (k === 'KeyF') announce(formatFreq(S.freq) + ', ' + (S.mode || 'mode unknown') + ', ' + (S.vfo === 'MEM' ? 'memory' : 'VFO ' + S.vfo) + (S.split ? ', split' : ''));
        else if (k === 'KeyS') announce(meterSentence());
        else if (k === 'KeyG') $('freqInput').focus();
        else if (k === 'KeyB') $('bandSel').focus();
        else if (k === 'KeyC') $('cwText').focus();
        else if (k === 'KeyR') readLastDecoded();
        else if (/^Digit[0-9]$/.test(k)) sendCwMacro(k === 'Digit0' ? 10 : parseInt(k.charAt(5), 10));
        else if (k === 'KeyT') togglePtt();
        else if (k === 'KeyX') stopAll();
        else if (k === 'ArrowUp') tune(1);
        else if (k === 'ArrowDown') tune(-1);
        else handled = false;
        if (handled) e.preventDefault();
    });

    // ------------------------------------------------------------------
    // Start
    // ------------------------------------------------------------------
    $('freqHead').tabIndex = -1;
    renderModes(); renderFilters(); renderVfo(); renderTx(); renderAudio(); renderConnection();
    renderBands(); renderRxSettings(); renderTxSettings(); renderPower();
    renderCwMode(); renderCwMacros(); renderCwState(); renderCwDec();
    connect();
})();
