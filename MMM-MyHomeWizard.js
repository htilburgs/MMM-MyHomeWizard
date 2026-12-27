Module.register('MMM-MyHomeWizard', {

    defaults: {
        P1_IP: null,
        WM_IP: null,
        maxWidth: "500px",
        extraInfo: false,
        showFooter: false,
        showGas: true,
        showFeedback: true,
        currentPower: true,
        currentWater: true,
        currentVoltage: true,
        initialLoadDelay: 1000,
        updateInterval: 10000,
        fetchTimeout: 5000,
        retryCount: 2,
        showLastUpdate: true,
        showDeltaPower: true,
        showDeltaGas: true,
        showDeltaWater: true,
        showPowerGraph: true,       // Live electricity graph (consumption / injection)
        showGasGraph: true,         // Gas graph, usage per hour
        powerGraphMinutes: 60,      // Time span of the electricity graph
        showQuarterPower: true,     // Average power per quarter of an hour in the electricity graph
        quarterPowerLimit: 4.5,     // Warn in orange above this quarter average (kW), 0 = no warning
        gasGraphHours: 24,          // Time span of the gas graph
        showDetails: false          // Show the P1 text rows (totals, deltas, voltage, wifi)
    },

    getStyles: () => ["MMM-MyHomeWizard.css"],

    getTranslations: function () {
        const translations = {
            nl: "translations/nl.json",
            en: "translations/en.json",
            de: "translations/de.json",
            fr: "translations/fr.json"
        };
        return (config?.language && translations[config.language])
            ? translations
            : { en: translations.en };
    },

    start: function () {
        Log.info(`Starting module: ${this.name}`);
        this.requiresVersion = "2.9.0";

        this.urlP1 = this.config.P1_IP
            ? `http://${this.config.P1_IP}/api/v1/data/`
            : "https://dummyjson.com/c/f8b2-91c3-400b-8709";

        this.urlWM = this.config.WM_IP
            ? `http://${this.config.WM_IP}/api/v1/data/`
            : "https://dummyjson.com/c/704a-9a96-4845-bc72";

        this.MHW_P1 = {};
        this.MHW_WM = {};
        this.loadedP1 = false;
        this.loadedWM = false;
        this.errorP1 = false;
        this.errorWM = false;

        this.lastUpdateDate = null;
        this.deltaP1 = null;
        this.deltaWM = null;
        this.graph = null;

        this.scheduleUpdate();
    },

    scheduleUpdate: function () {
        this.updateIntervalId = setInterval(() => {
            this.getMHW_P1();
            this.getMHW_WM();
        }, this.config.updateInterval);

        setTimeout(() => {
            this.getMHW_P1();
            this.getMHW_WM();
        }, this.config.initialLoadDelay);
    },

    stop: function () {
        if (this.updateIntervalId) clearInterval(this.updateIntervalId);
    },

    formatNumber: function (number, options) {
        const lang = this.config.language || config?.language || 'en';
        try {
            return new Intl.NumberFormat(lang, options).format(number);
        } catch {
            return new Intl.NumberFormat('en-GB', options).format(number);
        }
    },

    getDom: function () {
        const wrapper = document.createElement("div");
        wrapper.className = "wrapper";
        wrapper.style.maxWidth = this.config.maxWidth;

        if (this.config.P1_IP && this.errorP1) {
            wrapper.innerHTML = '<span class="error">P1 Meter offline</span>';
            return wrapper;
        }

        if (this.config.WM_IP && this.errorWM) {
            wrapper.innerHTML = '<span class="error">Water Meter offline</span>';
            return wrapper;
        }

        if ((!this.loadedP1 && this.config.P1_IP) || (!this.loadedWM && this.config.WM_IP)) {
            wrapper.innerHTML = "Loading....";
            wrapper.classList.add("bright", "light", "small");
            return wrapper;
        }

        if (this.config.P1_IP) this.addGraphs(wrapper, this.MHW_P1);

        const table = document.createElement("table");
        table.className = "small";

        if (this.config.P1_IP && this.config.showDetails) this.addPowerRows(table, this.MHW_P1);
        if (this.config.WM_IP) this.addWaterRows(table, this.MHW_WM);

        if (this.config.extraInfo) {
            this.addWiFiRows(
                table,
                this.config.P1_IP && this.config.showDetails ? this.MHW_P1 : null,
                this.config.WM_IP ? this.MHW_WM : null
            );
        }

        if (this.config.showFooter && this.MHW_P1?.meter_model) {
            const row = document.createElement("tr");
            const cell = document.createElement("td");
            cell.setAttribute("colspan", "2");
            cell.className = "footer";
            cell.innerHTML = `<i class="fa-solid fa-charging-station"></i>&nbsp;${this.MHW_P1.meter_model}`;
            row.appendChild(cell);
            table.appendChild(row);
        }

        wrapper.appendChild(table);

        if (this.config.showLastUpdate && this.lastUpdateDate) {
            const updateRow = document.createElement("div");
            updateRow.className = "last-update small light";
            updateRow.style.marginTop = "5px";
            updateRow.innerHTML = `${this.translate("Last_Update")}: ${this.lastUpdateDate}`;
            wrapper.appendChild(updateRow);
        }

        return wrapper;
    },

    createCell: function (content, className) {
        const cell = document.createElement("td");
        cell.className = `normal ${className}`;
        cell.innerHTML = content;
        return cell;
    },

    addGraphs: function (wrapper, data) {
        const showPower = this.config.showPowerGraph;
        const showGas = this.config.showGas && this.config.showGasGraph && Number.isFinite(data.total_gas_m3);
        if (!showPower && !showGas) return;

        const container = document.createElement("div");
        container.className = "mhw-graphs";
        container.style.width = this.config.maxWidth;
        if (showPower) container.appendChild(this.createPowerGraph(data));
        if (showGas) container.appendChild(this.createGasGraph());
        wrapper.appendChild(container);
    },

    createGraphBlock: function ({ type, icon, title, value, unit, state, legend, svg }) {
        const block = document.createElement("div");
        block.className = `mhw-graph mhw-graph-${type}`;
        block.innerHTML = `
            <div class="mhw-graph-head">
                <span class="mhw-graph-title"><i class="fa-solid ${icon}"></i>&nbsp;${title}</span>
                <span class="mhw-graph-now">${state || ""}<span class="mhw-graph-value">${value}</span> ${unit}</span>
            </div>
            ${svg}
            <div class="mhw-graph-legend">${legend}</div>`;
        return block;
    },

    createPowerGraph: function (data) {
        const power = data.active_power_w;
        const known = Number.isFinite(power);
        const injecting = known && Math.round(power) < 0;
        const minutes = this.getGraphSpan().minutes;
        const quarter = this.getQuarters().find(({ start, end }) => this.graph.now >= start && this.graph.now < end);

        return this.createGraphBlock({
            type: "power",
            icon: "fa-bolt-lightning",
            title: this.translate("Graph_Power"),
            value: known ? this.formatNumber(Math.abs(Math.round(power))) : "–",
            unit: "W",
            state: !known ? "" : `<span class="mhw-state ${injecting ? "mhw-state-export" : "mhw-state-import"}">`
                + `<i class="fa-solid ${injecting ? "fa-arrow-right-from-bracket" : "fa-arrow-right-to-bracket"}"></i>&nbsp;`
                + `${this.translate(injecting ? "Graph_Export" : "Graph_Import")}</span>`,
            legend: `<span><i class="mhw-key mhw-key-import"></i>${this.translate("Graph_Import")}</span>`
                + `<span><i class="mhw-key mhw-key-export"></i>${this.translate("Graph_Export")}</span>`
                + (!this.config.showQuarterPower ? "" : `<span class="${quarter?.over ? "mhw-quarter-over" : ""}"><i class="mhw-key mhw-key-quarter"></i>`
                    + `${this.translate("Graph_Quarter")}${quarter ? ` ${this.formatNumber(quarter.watt / 1000, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} kW` : ""}</span>`)
                + `<span class="mhw-graph-span">${minutes} min</span>`,
            svg: this.drawPowerSvg(minutes * 60 * 1000)
        });
    },

    createGasGraph: function () {
        const rate = this.graph ? this.graph.gasRate : null;
        const hours = this.getGraphSpan().hours;

        return this.createGraphBlock({
            type: "gas",
            icon: "fa-fire",
            title: this.translate("Graph_Gas"),
            value: Number.isFinite(rate) ? this.formatNumber(rate, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "–",
            unit: "m³/h",
            legend: `<span>${this.translate("Graph_Gas_Per_Hour")}</span><span class="mhw-graph-span">${hours} h</span>`,
            svg: this.drawGasSvg(hours)
        });
    },

    // Limit for the quarter average in watt, or Infinity when there is no limit
    getQuarterLimit: function () {
        const limit = Number(this.config.quarterPowerLimit) * 1000;
        return limit > 0 ? limit : Infinity;
    },

    // Average power per quarter of an hour; the current quarter is the average so far
    getQuarters: function () {
        if (!this.config.showQuarterPower || !this.graph?.quarters) return [];
        const limit = this.getQuarterLimit();
        return this.graph.quarters.map(([start, watt]) => ({ start, end: start + 15 * 60 * 1000, watt, over: watt > limit }));
    },

    // Graph time spans from the config, limited to sane values
    getGraphSpan: function () {
        const clamp = (value, min, max, fallback) =>
            Math.min(max, Math.max(min, Math.round(Number(value)) || fallback));
        return {
            minutes: clamp(this.config.powerGraphMinutes, 5, 1440, 60),
            hours: clamp(this.config.gasGraphHours, 2, 168, 24)
        };
    },

    // Plot area in pixels; the SVG scales along when the module is narrower
    getGraphFrame: function () {
        const maxWidth = String(this.config.maxWidth);
        const width = /^\d+(px)?$/.test(maxWidth) ? Math.max(200, parseInt(maxWidth, 10)) : 500;
        return { width, height: 150, left: 52, right: width - 8, top: 8, bottom: 126 };
    },

    // Round axis values that cover min..max, always including zero
    getTicks: function (min, max, minRange) {
        const low = Math.min(0, min);
        const high = Math.max(low + minRange, max, 0);
        const rough = (high - low) / 3;
        const magnitude = Math.pow(10, Math.floor(Math.log10(rough)));
        const step = [1, 2, 2.5, 5, 10].map(n => n * magnitude).find(n => n >= rough * 0.999);
        const ticks = [];
        for (let i = Math.floor(low / step + 1e-9); i <= Math.ceil(high / step - 1e-9); i++) ticks.push(i * step);
        return ticks;
    },

    formatTime: function (time) {
        const options = { hour: "2-digit", minute: "2-digit", hour12: config?.timeFormat === 12 };
        try {
            return new Date(time).toLocaleTimeString(config?.language || "en", options);
        } catch {
            return new Date(time).toLocaleTimeString("en-GB", options);
        }
    },

    drawAxes: function (frame, ticks, y, format, timeLabels) {
        const grid = ticks.map(tick => {
            const zero = Math.abs(tick) < 1e-9;
            return `<line class="${zero ? "mhw-zero" : "mhw-grid"}" x1="${frame.left}" x2="${frame.right}" y1="${y(tick)}" y2="${y(tick)}"/>`
                + `<text class="mhw-axis" x="${frame.left - 8}" y="${y(tick) + 4}" text-anchor="end">${format(zero ? 0 : tick)}</text>`;
        }).join("");
        const times = timeLabels.map((label, i) => {
            const x = frame.left + (frame.right - frame.left) * i / (timeLabels.length - 1);
            const anchor = i === 0 ? "start" : i === timeLabels.length - 1 ? "end" : "middle";
            return `<text class="mhw-axis" x="${x}" y="${frame.height - 4}" text-anchor="${anchor}">${label}</text>`;
        }).join("");
        return grid + times;
    },

    wrapSvg: function (frame, content, empty) {
        const message = empty
            ? `<text class="mhw-empty" x="${(frame.left + frame.right) / 2}" y="${(frame.top + frame.bottom) / 2 - 8}" text-anchor="middle">${this.translate("Graph_Collecting")}</text>`
            : "";
        return `<svg class="mhw-svg" viewBox="0 0 ${frame.width} ${frame.height}" xmlns="http://www.w3.org/2000/svg">${content}${message}</svg>`;
    },

    drawPowerSvg: function (span) {
        const frame = this.getGraphFrame();
        const end = this.graph ? this.graph.now : Date.now();
        const start = end - span;
        const points = (this.graph ? this.graph.power : []).filter(([time]) => time >= start);
        const quarters = this.getQuarters()
            .filter(quarter => quarter.end > start && quarter.start < end)
            .map(quarter => ({ ...quarter, start: Math.max(start, quarter.start), end: Math.min(end, quarter.end) }));

        const values = [...points, ...quarters.map(({ start, watt }) => [start, watt])].map(([, watt]) => watt);
        const ticks = this.getTicks(Math.min(0, ...values), Math.max(0, ...values), 100);
        const low = ticks[0];
        const high = ticks[ticks.length - 1];
        const x = time => frame.left + (frame.right - frame.left) * (time - start) / span;
        const y = watt => frame.bottom - (frame.bottom - frame.top) * (watt - low) / (high - low);
        const axes = this.drawAxes(frame, ticks, y, tick => this.formatNumber(tick),
            [start, start + span / 2, end].map(time => this.formatTime(time)));

        // Interrupt the line where measurements are missing
        const maxGap = Math.max(60000, 3 * this.config.updateInterval, 3 * span / 240);
        const segments = [];
        points.forEach((point, i) => {
            if (i === 0 || point[0] - points[i - 1][0] > maxGap) segments.push([]);
            segments[segments.length - 1].push(point);
        });

        const zero = y(0);
        let line = "";
        let area = "";
        segments.forEach(segment => {
            const path = segment.map(([time, watt]) => `${x(time).toFixed(1)},${y(watt).toFixed(1)}`).join("L");
            line += `M${path}${segment.length === 1 ? "h0" : ""}`;
            area += `M${x(segment[0][0]).toFixed(1)},${zero}L${path}L${x(segment[segment.length - 1][0]).toFixed(1)},${zero}Z`;
        });

        // Split the width in parts with a quarter average below and above the limit
        const normal = [];
        const over = [];
        let edge = 0;
        quarters.filter(quarter => quarter.over).forEach(quarter => {
            const right = quarter.end === end ? frame.width : x(quarter.end);
            normal.push([edge, x(quarter.start)]);
            over.push([x(quarter.start), right]);
            edge = right;
        });
        normal.push([edge, frame.width]);

        // The same line is drawn more than once, each time clipped to another part of the graph:
        // above zero (import), above zero in a quarter over the limit (over) and below zero (injection)
        const half = (name, top, height, parts = [[0, frame.width]]) => `
            <clipPath id="${this.identifier}-${name}">${parts.map(([left, right]) =>
                `<rect x="${left}" y="${top}" width="${Math.max(0, right - left)}" height="${Math.max(0, height)}"/>`).join("")}</clipPath>
            <g class="mhw-${name}" clip-path="url(#${this.identifier}-${name})"><path class="mhw-area" d="${area}"/><path class="mhw-line" d="${line}"/></g>`;

        let marks = "";
        if (points.length > 0) {
            const [time, watt] = points[points.length - 1];
            const top = zero + (low === 0 ? 2 : 0);
            const dot = watt < 0 ? "export" : over.length > 0 && edge === frame.width ? "over" : "import";
            marks = half("import", 0, top, normal)
                + (over.length > 0 ? half("over", 0, top, over) : "")
                + half("export", zero, frame.height - zero)
                + this.drawQuarters(frame, quarters, high, x, y)
                + `<circle class="mhw-dot mhw-dot-${dot}" cx="${x(time)}" cy="${y(watt)}" r="5"/>`;
        }
        return this.wrapSvg(frame, axes + marks, points.length === 0);
    },

    // Stepped line with the quarter averages, and the limit as soon as it fits in the graph
    drawQuarters: function (frame, quarters, high, x, y) {
        const limit = this.getQuarterLimit();
        const line = quarters.map(({ start, end, watt }, i) => {
            const connected = i > 0 && quarters[i - 1].end === start;
            return `${connected ? "L" : "M"}${x(start).toFixed(1)},${y(watt).toFixed(1)}H${x(end).toFixed(1)}`;
        }).join("");
        return (quarters.length > 0 && limit <= high
            ? `<line class="mhw-limit" x1="${frame.left}" x2="${frame.right}" y1="${y(limit)}" y2="${y(limit)}"/>` : "")
            + (line ? `<path class="mhw-quarter" d="${line}"/>` : "");
    },

    drawGasSvg: function (hours) {
        const frame = this.getGraphFrame();
        const hour = 60 * 60 * 1000;
        const currentHour = Math.floor((this.graph ? this.graph.now : Date.now()) / hour) * hour;
        const start = currentHour - (hours - 1) * hour;
        const bars = (this.graph ? this.graph.gas : []).filter(([time]) => time >= start && time <= currentHour);

        const ticks = this.getTicks(0, Math.max(0, ...bars.map(([, m3]) => m3)), 0.1);
        const high = ticks[ticks.length - 1];
        const slot = (frame.right - frame.left) / hours;
        const barWidth = Math.min(24, Math.max(1, slot - 2));
        const y = m3 => frame.bottom - (frame.bottom - frame.top) * m3 / high;
        const axes = this.drawAxes(frame, ticks, y, tick => this.formatNumber(tick, { maximumFractionDigits: 3 }),
            [start, start + hours * hour / 2, currentHour + hour].map(time => this.formatTime(time)));

        const marks = bars.filter(([, m3]) => m3 > 0).map(([time, m3]) => {
            const left = frame.left + slot * (time - start) / hour + (slot - barWidth) / 2;
            const height = frame.bottom - y(m3);
            const radius = Math.min(4, barWidth / 2, height);
            return `<path class="mhw-bar" d="M${left},${frame.bottom}v${radius - height}q0,${-radius} ${radius},${-radius}`
                + `h${barWidth - 2 * radius}q${radius},0 ${radius},${radius}v${height - radius}z"/>`;
        }).join("");
        return this.wrapSvg(frame, axes + marks, bars.length === 0);
    },

    addPowerRows: function (table, data) {
        if (this.config.currentPower) {
            const row = document.createElement("tr");
            row.className = "current-power-row";
            row.appendChild(this.createCell(
                `<i class="fa-solid fa-bolt-lightning"></i>&nbsp;${this.translate("Current_Pwr")}`,
                "currentpowertextcell"
            ));
            row.appendChild(this.createCell(
                `${this.formatNumber(Math.round(data.active_power_w))} Watt`,
                "currentpowerdatacell"
            ));
            table.appendChild(row);
        }

        const totalRow = document.createElement("tr");
        totalRow.className = "total-power-row";
        totalRow.appendChild(this.createCell(
            `<i class="fa-solid fa-plug-circle-bolt"></i>&nbsp;${this.translate("Total_Pwr")}`,
            "totalpowertextcell"
        ));
        totalRow.appendChild(this.createCell(
            `${this.formatNumber(Math.round(data.total_power_import_kwh))} kWh`,
            "totalpowerdatacell"
        ));
        table.appendChild(totalRow);

        if (this.config.showFeedback) {
            const feedbackRow = document.createElement("tr");
            feedbackRow.className = "total-feedback-row";
            feedbackRow.appendChild(this.createCell(
                `<i class="fa-solid fa-plug-circle-plus"></i>&nbsp;${this.translate("Total_Feedback")}`,
                "totalfeedbacktextcell"
            ));
            feedbackRow.appendChild(this.createCell(
                `${this.formatNumber(Math.round(data.total_power_export_kwh))} kWh`,
                "totalfeedbackdatacell"
            ));
            table.appendChild(feedbackRow);
        }

        if (this.deltaP1 && this.config.showDeltaPower) {
            const row = document.createElement("tr");
            row.className = "total-power-row";
            row.appendChild(this.createCell(
                `<i class="fa-solid fa-arrow-up"></i>&nbsp;${this.translate("Delta_Pwr")}`,
                "totalpowertextcell"
            ));
            row.appendChild(this.createCell(
                `${this.formatNumber(Math.round(this.deltaP1.total_power_import_kwh || 0))} kWh / ${this.formatNumber(Math.round(this.deltaP1.total_power_export_kwh || 0))} kWh`,
                "totalpowerdatacell"
            ));
            table.appendChild(row);
        }

        if (this.config.showGas) {
            const gasRow = document.createElement("tr");
            gasRow.className = "total-gas-row";
            gasRow.appendChild(this.createCell(
                `<i class="fa-solid fa-fire"></i>&nbsp;${this.translate("Total_Gas")}`,
                "totalgastextcell"
            ));
            gasRow.appendChild(this.createCell(
                `${this.formatNumber(Math.round(data.total_gas_m3))} m³`,
                "totalgasdatacell"
            ));
            table.appendChild(gasRow);

            if (this.deltaP1 && this.config.showDeltaGas) {
                const deltaGasRow = document.createElement("tr");
                deltaGasRow.className = "total-gas-row";
                deltaGasRow.appendChild(this.createCell(
                    `<i class="fa-solid fa-arrow-up"></i>&nbsp;${this.translate("Delta_Gas")}`,
                    "totalgastextcell"
                ));
                deltaGasRow.appendChild(this.createCell(
                    `${this.formatNumber(Math.round(this.deltaP1.total_gas_m3 || 0))} m³`,
                    "totalgasdatacell"
                ));
                table.appendChild(deltaGasRow);
            }
        }

        if (this.config.currentVoltage) {
            const v1 = Math.round(data.active_voltage_l1_v || 0);
            const v2 = Math.round(data.active_voltage_l2_v || 0);
            const v3 = Math.round(data.active_voltage_l3_v || 0);
            const voltages = [];
            if (v1 > 0) voltages.push(this.formatNumber(v1));
            if (v2 > 0) voltages.push(this.formatNumber(v2));
            if (v3 > 0) voltages.push(this.formatNumber(v3));

            if (voltages.length > 0) {
                const row = document.createElement("tr");
                row.className = "voltage-compact-row";
                row.appendChild(this.createCell(
                    `<i class="fa-solid fa-bolt"></i>&nbsp;${this.translate("Voltage")}`,
                    "voltagetextcell"
                ));
                row.appendChild(this.createCell(
                    `${voltages.join(" / ")} V`,
                    "voltagedatacell"
                ));
                table.appendChild(row);
            }
        }

        if (data.any_power_fail_count !== undefined) {
            const failRow = document.createElement("tr");
            failRow.className = "failure-row";
            failRow.appendChild(this.createCell(
                `<i class="fa-solid fa-plug-circle-exclamation"></i>&nbsp;${this.translate("Fail_Pwr")}`,
                "failuretextcell"
            ));
            failRow.appendChild(this.createCell(
                data.any_power_fail_count,
                "failuredatacell"
            ));
            table.appendChild(failRow);
        }
    },

    addWaterRows: function (table, data) {
        if (!data) return;

        if (this.config.currentWater) {
            const spacer = document.createElement("tr");
            spacer.innerHTML = "<td colspan='2'>&nbsp;</td>";
            table.appendChild(spacer);

            const row = document.createElement("tr");
            row.className = "current-water-row";
            row.appendChild(this.createCell(
                `<i class="fa-solid fa-water"></i>&nbsp;${this.translate("Current_Wtr")}`,
                "currentwatertextcell"
            ));
            row.appendChild(this.createCell(
                `${this.formatNumber(Math.round(data.active_liter_lpm))} Lpm`,
                "currentwaterdatacell"
            ));
            table.appendChild(row);
        }

        const totalLiters = data.total_liter_m3 * 1000;
        const row = document.createElement("tr");
        row.className = "total-water-row";
        row.appendChild(this.createCell(
            `<i class="fa-solid fa-droplet"></i>&nbsp;${this.translate("Total_Wtr")}`,
            "totalwatertextcell"
        ));
        row.appendChild(this.createCell(
            `${this.formatNumber(Math.round(data.total_liter_m3))} m³ (${this.formatNumber(Math.round(totalLiters))} L)`,
            "totalwaterdatacell"
        ));
        table.appendChild(row);

        if (this.deltaWM && this.config.showDeltaWater) {
            const deltaRow = document.createElement("tr");
            deltaRow.className = "total-water-row";
            deltaRow.appendChild(this.createCell(
                `<i class="fa-solid fa-arrow-up"></i>&nbsp;${this.translate("Delta_Wtr")}`,
                "totalwatertextcell"
            ));
            deltaRow.appendChild(this.createCell(
                `${this.formatNumber(Math.round(this.deltaWM.total_liter_m3 || 0))} m³ (${this.formatNumber(Math.round(this.deltaWM.total_liters || 0))} L)`,
                "totalwaterdatacell"
            ));
            table.appendChild(deltaRow);
        }

        const spacerAfterDelta = document.createElement("tr");
        spacerAfterDelta.innerHTML = "<td colspan='2'>&nbsp;</td>";
        table.appendChild(spacerAfterDelta);
    },

    addWiFiRows: function (table, P1data, WMdata) {
        // P1 WiFi is independent
        if (P1data) {
            const wifiP1Row = document.createElement("tr");
            wifiP1Row.className = "wifi-row-p1";
            wifiP1Row.appendChild(this.createCell(
                `<i class="fa-solid fa-wifi"></i>&nbsp;${this.translate("Wifi_P1")}`,
                "wifitextcellP1"
            ));
            wifiP1Row.appendChild(this.createCell(
                `${P1data.wifi_strength || 0} %`,
                "wifidatacellP1"
            ));
            table.appendChild(wifiP1Row);
        }

        // WM WiFi only if WM exists
        if (WMdata) {
            const wifiWMRow = document.createElement("tr");
            wifiWMRow.className = "wifi-row-wm";
            wifiWMRow.appendChild(this.createCell(
                `<i class="fa-solid fa-wifi"></i>&nbsp;${this.translate("Wifi_WM")}`,
                "wifitextcellWM"
            ));
            wifiWMRow.appendChild(this.createCell(
                `${WMdata.wifi_strength || 0} %`,
                "wifidatacellWM"
            ));
            table.appendChild(wifiWMRow);
        }
    },

    getMHW_P1: function (retry = this.config.retryCount) {
        this.sendSocketNotification('GET_MHWP1', { url: this.urlP1, retry, graphMinutes: this.getGraphSpan().minutes });
    },

    getMHW_WM: function (retry = this.config.retryCount) {
        this.sendSocketNotification('GET_MHWWM', { url: this.urlWM, retry });
    },

    processMHW_P1: function (data) {
        this.MHW_P1 = data;
        this.loadedP1 = true;
        this.errorP1 = false;
        this.updateDomAfterLoad();
    },

    processMHW_WM: function (data) {
        this.MHW_WM = data;
        this.loadedWM = true;
        this.errorWM = false;
        this.updateDomAfterLoad();
    },

    updateDomAfterLoad: function () {
        if ((this.config.P1_IP ? this.loadedP1 : true) &&
            (this.config.WM_IP ? this.loadedWM : true)) {
            // Always request deltas
            this.sendSocketNotification("GET_LAST_UPDATE");
        }
    },

    socketNotificationReceived: function (notification, payload) {
        switch (notification) {
            case "MHWP1_GRAPH":
                // Drawn on the DOM update that follows MHWP1_RESULT
                if (payload.url === this.urlP1) this.graph = payload;
                break;
            case "MHWP1_RESULT":
                this.processMHW_P1(payload);
                break;
            case "MHWWM_RESULT":
                this.processMHW_WM(payload);
                break;
            case "LAST_UPDATE_RESULT":
                // Always set deltas
                this.deltaP1 = payload.deltaP1;
                this.deltaWM = payload.deltaWM;

                if (this.config.showLastUpdate) {
                    this.lastUpdateDate = payload.lastDate;
                }
                this.updateDom();
                break;
            case "MHWP1_ERROR":
                console.error("MMM-MyHomeWizard P1 Error:", payload.error);
                payload.retry > 0
                    ? this.getMHW_P1(payload.retry - 1)
                    : (() => { this.errorP1 = true; this.updateDom(this.config.initialLoadDelay); })();
                break;
            case "MHWWM_ERROR":
                console.error("MMM-MyHomeWizard WM Error:", payload.error);
                payload.retry > 0
                    ? this.getMHW_WM(payload.retry - 1)
                    : (() => { this.errorWM = true; this.updateDom(this.config.initialLoadDelay); })();
                break;
        }
    }

});
