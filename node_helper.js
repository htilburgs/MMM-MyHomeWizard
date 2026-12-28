const NodeHelper = require('node_helper');
const fs = require('fs');
const path = require('path');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const GRAPH_POINTS = 240;        // Maximum number of points in the power graph
const GAS_KEEP = 7 * 24 * HOUR;  // Gas usage per hour is kept for a week
const QUARTER = 15 * MINUTE;
const QUARTER_KEEP = 25 * HOUR;  // Covers the longest power graph (24 hours)
const GRAPH_SAVE_INTERVAL = 5 * MINUTE;

module.exports = NodeHelper.create({

    start: function () {
        console.log(`Starting node_helper for: ${this.name}`);

        this.MHW_P1 = null;
        this.MHW_WM = null;

        this.firstSnapshotSaved = false;
        this.justRestarted = true;

        // Default retry count
        this.retryCount = 5;

        this.graphs = null;      // Graph data per P1 meter url, loaded on first use
        this.graphsSavedAt = Date.now();

        this.scheduleNightlySave();
    },

    stop: function () {
        this.saveGraphs();
    },

    loadGraphs: function () {
        this.graphs = {};
        const graphFile = path.join(this.path, 'graph_data.json');
        if (!fs.existsSync(graphFile)) return;
        try {
            const stored = JSON.parse(fs.readFileSync(graphFile, 'utf8'));
            for (const [url, graph] of Object.entries(stored)) {
                if (Array.isArray(graph?.power) && graph.gas) this.graphs[url] = graph;
            }
        } catch (err) {
            console.error("Failed to read graph_data.json:", err.message);
        }
    },

    saveGraphs: function () {
        if (!this.graphs) return;
        this.graphsSavedAt = Date.now();
        const graphFile = path.join(this.path, 'graph_data.json');
        try {
            // Write and rename, so a power cut never leaves a half written file
            fs.writeFileSync(`${graphFile}.tmp`, JSON.stringify(this.graphs));
            fs.renameSync(`${graphFile}.tmp`, graphFile);
        } catch (err) {
            console.error("Failed to write graph_data.json:", err.message);
        }
    },

    updateGraph: function (url, data, minutes = 60, now = Date.now()) {
        if (!this.graphs) this.loadGraphs();
        const graph = this.graphs[url] ??= { power: [], gas: {}, gasLast: null, gasRate: null };

        this.addQuarterSample(graph, data.active_power_w, now);
        this.addPowerSample(graph, data.active_power_w, minutes * MINUTE, now);
        this.addGasReading(graph, data, now);
        if (now - this.graphsSavedAt >= GRAPH_SAVE_INTERVAL) this.saveGraphs();

        const gasIsRecent = graph.gasLast && now - graph.gasLast.time < 3 * HOUR;
        this.sendSocketNotification('MHWP1_GRAPH', {
            url,
            now,
            power: graph.power.map(([, sum, count, last]) => [last, sum / count]),
            quarters: Object.entries(graph.quarters)
                .map(([start, [sum, count]]) => [Number(start), sum / count])
                .sort((a, b) => a[0] - b[0]),
            gas: Object.entries(graph.gas).map(([hour, m3]) => [Number(hour), m3]),
            gasRate: gasIsRecent ? graph.gasRate : null
        });
    },

    // Samples are averaged in fixed time slots: [slot, sum, count, time of last sample]
    addPowerSample: function (graph, watt, span, now) {
        graph.power = graph.power.filter(([, , , last]) => last >= now - span && last <= now);
        if (!Number.isFinite(watt)) return;

        const slotSize = span / GRAPH_POINTS;
        const slot = Math.floor(now / slotSize) * slotSize;
        const latest = graph.power[graph.power.length - 1];
        if (latest && latest[0] === slot) {
            latest[1] += watt;
            latest[2] += 1;
            latest[3] = now;
        } else {
            graph.power.push([slot, watt, 1, now]);
        }
    },

    // Average consumption per quarter of an hour, on the clock (:00, :15, :30, :45).
    // Injection counts as zero, because the capacity tariff only looks at consumption.
    // Must run before addPowerSample, so a new sample is not counted twice.
    addQuarterSample: function (graph, watt, now) {
        const add = (time, sum, count) => {
            const quarter = graph.quarters[Math.floor(time / QUARTER) * QUARTER] ??= [0, 0];
            quarter[0] += Math.max(0, sum);
            quarter[1] += count;
        };

        if (!graph.quarters) {
            // Data saved by an older version: start from the points in the power graph
            graph.quarters = {};
            graph.power.forEach(([, sum, count, last]) => add(last, sum, count));
        }
        if (Number.isFinite(watt)) add(now, watt, 1);

        for (const start of Object.keys(graph.quarters)) {
            if (Number(start) < now - QUARTER_KEEP || Number(start) > now) delete graph.quarters[start];
        }
    },

    // The gas meter only reports every 5 minutes or every hour, so usage is the
    // difference between two readings, added to the hour in which it was measured.
    addGasReading: function (graph, data, now) {
        for (const hour of Object.keys(graph.gas)) {
            if (Number(hour) < now - GAS_KEEP) delete graph.gas[hour];
        }

        const total = data.total_gas_m3;
        if (!Number.isFinite(total)) return;

        const stamp = data.gas_timestamp || Math.floor(now / (5 * MINUTE));
        const previous = graph.gasLast;
        if (previous && previous.stamp === stamp) return;

        const time = this.parseGasTime(data.gas_timestamp, now);
        graph.gasLast = { stamp, time, total };
        graph.gasRate = null;
        if (!previous) return;

        // After a longer interruption it is unknown in which hour the gas was used
        const elapsed = time - previous.time;
        const used = total - previous.total;
        if (elapsed <= 0 || elapsed > 1.5 * HOUR || used < 0) return;

        const hour = Math.floor((time - 1) / HOUR) * HOUR;
        graph.gas[hour] = Number(((graph.gas[hour] || 0) + used).toFixed(3));
        graph.gasRate = used / (elapsed / HOUR);
    },

    // gas_timestamp is local time formatted as YYMMDDhhmmss
    parseGasTime: function (stamp, now) {
        const parts = String(stamp ?? "").padStart(12, "0").match(/^(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/);
        if (!parts) return now;
        const [year, month, day, hour, minute, second] = parts.slice(1).map(Number);
        const time = new Date(2000 + year, month - 1, day, hour, minute, second).getTime();
        // Ignore the meter clock when it does not match ours
        return time > now + 10 * MINUTE || time < now - 3 * HOUR ? now : time;
    },

    scheduleNightlySave: function () {
        const now = new Date();
        const millisTillMidnight = new Date(
            now.getFullYear(),
            now.getMonth(),
            now.getDate(),
            23, 59, 0, 0
        ) - now;

        setTimeout(() => {
            this.saveDailyData(true); // Force nightly save
            setInterval(() => this.saveDailyData(true), 24 * 60 * 60 * 1000); // Every 24h
        }, millisTillMidnight);
    },

    saveDailyData: function (force = false) {
        if (!this.MHW_P1 || !this.MHW_WM) return;

        const historyFile = path.join(this.path, 'history_data.json');
        let history = [];

        if (fs.existsSync(historyFile)) {
            try {
                history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
            } catch (err) {
                console.error("Failed to read history_data.json:", err.message);
            }
        }

        const today = new Date().toISOString().split('T')[0];
        const todayExists = history.some(h => h.date === today);

        if (this.justRestarted && !force) {
            console.log("Restart detected — storing baseline snapshot without delta.");
            history = history.filter(h => h.date !== today);
            this.justRestarted = false;
        } else if (todayExists && !force) {
            console.log("Snapshot for today already exists, skipping normal save.");
            return;
        }

        const snapshot = {
            date: today,
            P1: {
                total_power_import_kwh: this.MHW_P1.total_power_import_kwh,
                total_power_export_kwh: this.MHW_P1.total_power_export_kwh,
                total_gas_m3: this.MHW_P1.total_gas_m3
            },
            WM: {
                total_m3: this.MHW_WM.total_liter_m3,
                total_liters: this.MHW_WM.total_liter_m3 * 1000
            }
        };

        if (history.length > 0) {
            const last = history[history.length - 1];
            const deltaWM = snapshot.WM.total_m3 - last.WM.total_m3;
            if (deltaWM < 0 || deltaWM > 5) {
                console.warn("WM snapshot ignored due to unrealistic delta:", deltaWM);
                return;
            }
        }

        if (force) history = history.filter(h => h.date !== today);

        history.push(snapshot);
        if (history.length > 30) history = history.slice(-30);

        try {
            fs.writeFileSync(historyFile, JSON.stringify(history, null, 2));
            console.log("Daily MyHomeWizard snapshot saved to history_data.json");
            this.firstSnapshotSaved = true;
        } catch (err) {
            console.error("Failed to write history_data.json:", err.message);
        }
    },

    async getMHW_P1({ url, retry, graphMinutes }) {
        retry = retry ?? this.retryCount; // fallback if not provided
        try {
            const result = await this.fetchWithTimeout(url);
            this.MHW_P1 = result;
            this.updateGraph(url, result, graphMinutes);
            this.sendSocketNotification('MHWP1_RESULT', result);

            if (!this.firstSnapshotSaved && this.MHW_WM) this.saveDailyData();
        } catch (error) {
            console.error("MMM-MyHomeWizard P1 Error:", error.message);
            if (retry > 0) {
                const delay = this.getBackoffDelay(retry);
                console.log(`Retrying P1 in ${delay}ms (${retry} retries left)`);
                setTimeout(() => this.getMHW_P1({ url, retry: retry - 1, graphMinutes }), delay);
            } else {
                this.sendSocketNotification('MHWP1_ERROR', { error: error.message, retry: 0 });
            }
        }
    },

    async getMHW_WM({ url, retry }) {
        retry = retry ?? this.retryCount; // fallback if not provided
        try {
            const result = await this.fetchWithTimeout(url);
            this.MHW_WM = result;
            this.sendSocketNotification('MHWWM_RESULT', result);

            if (!this.firstSnapshotSaved && this.MHW_P1) this.saveDailyData();
        } catch (error) {
            console.error("MMM-MyHomeWizard WM Error:", error.message);
            if (retry > 0) {
                const delay = this.getBackoffDelay(retry);
                console.log(`Retrying WM in ${delay}ms (${retry} retries left)`);
                setTimeout(() => this.getMHW_WM({ url, retry: retry - 1 }), delay);
            } else {
                this.sendSocketNotification('MHWWM_ERROR', { error: error.message, retry: 0 });
            }
        }
    },

    getBackoffDelay: function (retry) {
        // Exponential backoff: 2^(retryCount - remainingRetry) * 1000ms
        return Math.pow(2, this.retryCount - retry) * 1000;
    },

    async fetchWithTimeout(url, timeout = 5000) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);

        try {
            const response = await fetch(url, { signal: controller.signal });
            if (!response.ok) throw new Error(`Network response was not ok (${response.status})`);
            return response.json();
        } finally {
            clearTimeout(timer);
        }
    },

    socketNotificationReceived: function (notification, payload) {
        switch (notification) {
            case 'GET_MHWP1':
                this.getMHW_P1(payload);
                break;
            case 'GET_MHWWM':
                this.getMHW_WM(payload);
                break;
            case 'GET_LAST_UPDATE':
                this.sendLastUpdate();
                break;
        }
    },

    sendLastUpdate: function () {
        const historyFile = path.join(this.path, 'history_data.json');
        let history = [];
        let lastSnapshot = null;
        let previousSnapshot = null;

        if (fs.existsSync(historyFile)) {
            try {
                history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
                if (history.length > 0) lastSnapshot = history[history.length - 1];
                if (history.length > 1) previousSnapshot = history[history.length - 2];
            } catch (err) {
                console.error("Failed to read history_data.json:", err.message);
            }
        }

        if (lastSnapshot && previousSnapshot && lastSnapshot.date === previousSnapshot.date) {
            console.warn("Delta ignored due to identical snapshot dates (restart safeguard).");
            previousSnapshot = null;
        }

        this.sendSocketNotification("LAST_UPDATE_RESULT", {
            lastDate: lastSnapshot ? lastSnapshot.date : null,
            deltaP1: previousSnapshot && lastSnapshot ? {
                total_power_import_kwh: lastSnapshot.P1.total_power_import_kwh - previousSnapshot.P1.total_power_import_kwh,
                total_power_export_kwh: lastSnapshot.P1.total_power_export_kwh - previousSnapshot.P1.total_power_export_kwh,
                total_gas_m3: lastSnapshot.P1.total_gas_m3 - previousSnapshot.P1.total_gas_m3
            } : null,
            deltaWM: previousSnapshot && lastSnapshot ? {
                total_liter_m3: lastSnapshot.WM.total_m3 - previousSnapshot.WM.total_m3,
                total_liters: lastSnapshot.WM.total_liters - previousSnapshot.WM.total_liters
            } : null
        });
    }

});
