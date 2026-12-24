const SENSOR_KEYS = [
    "boiler_coil_in",
    "dhw_out",
    "heating_return",
    "heating_supply",
    "floor_return"
];

const sensorState = {};
SENSOR_KEYS.forEach((key) => {
    sensorState[key] = { lastValid: null, errorSince: null };
});

// Настройки звука и состояния тревоги
let soundEnabled = localStorage.getItem("soundEnabled") !== "false";
let audioCtx = null;
let lastAlertSoundTime = 0;
let currentFaviconState = null;

// Состояние управления котлом (Home Assistant)
let lastBoilerState = null;
let isUserDraggingSlider = false;

function getTempClass(temp) {
    if (temp >= 60) return "hot";
    if (temp >= 40) return "warm";
    return "cool";
}

// 1. Динамический Favicon (встраиваемый SVG без внешних файлов)
function updateFavicon(isError) {
    const targetState = isError ? "err" : "ok";
    if (currentFaviconState === targetState) return;
    currentFaviconState = targetState;

    document.querySelectorAll("link[rel*='icon']").forEach((el) => el.remove());

    const link = document.createElement("link");
    link.rel = "icon";
    link.type = "image/svg+xml";

    const ns = ["http:/", "www.w3.org", "2000", "svg"].join("/");

    const svgOk = `<svg xmlns="${ns}" viewBox="0 0 32 32">
        <rect width="32" height="32" rx="8" fill="#0f172a"/>
        <circle cx="16" cy="21" r="5" fill="#ef4444"/>
        <rect x="14" y="6" width="4" height="14" rx="2" fill="#ef4444"/>
        <rect x="13" y="5" width="6" height="17" rx="3" fill="none" stroke="#f8fafc" stroke-width="2"/>
    </svg>`;

    const svgErr = `<svg xmlns="${ns}" viewBox="0 0 32 32">
        <path d="M16 2 L31 29 H1 Z" fill="#facc15" stroke="#422006" stroke-width="1.5"/>
        <rect x="14.5" y="10" width="3" height="10" rx="1" fill="#0f172a"/>
        <circle cx="16" cy="24.5" r="2" fill="#0f172a"/>
    </svg>`;

    const svg = isError ? svgErr : svgOk;
    link.href = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    document.head.appendChild(link);
}

// 2. Звуковое оповещение через Web Audio API
function initAudio() {
    if (!audioCtx) {
        const AudioContext = window.AudioContext || window.webkitAudioContext;
        if (AudioContext) {
            audioCtx = new AudioContext();
        }
    }
    if (audioCtx && audioCtx.state === "suspended") {
        audioCtx.resume();
    }
}

function playAlertBeep() {
    if (!soundEnabled) return;
    initAudio();
    if (!audioCtx || audioCtx.state !== "running") return;

    const now = audioCtx.currentTime;
    [880, 660].forEach((freq, idx) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();

        osc.type = "triangle";
        osc.frequency.setValueAtTime(freq, now + idx * 0.22);

        gain.gain.setValueAtTime(0.001, now + idx * 0.22);
        gain.gain.exponentialRampToValueAtTime(0.25, now + idx * 0.22 + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.22 + 0.2);

        osc.connect(gain);
        gain.connect(audioCtx.destination);

        osc.start(now + idx * 0.22);
        osc.stop(now + idx * 0.22 + 0.21);
    });
}

// 3. Кнопка управления звуком в шапке дашборда
function setupHeaderControls() {
    const header = document.querySelector("header");
    const statusEl = document.getElementById("status");
    if (!header || !statusEl || document.getElementById("sound-toggle-btn")) return;

    const controlsWrapper = document.createElement("div");
    controlsWrapper.className = "header-controls";

    const btn = document.createElement("button");
    btn.id = "sound-toggle-btn";
    btn.type = "button";
    btn.className = `sound-btn ${soundEnabled ? "active" : ""}`;
    btn.title = "Включить или отключить звуковое оповещение при аварии";

    const updateBtnText = () => {
        btn.textContent = soundEnabled ? "🔊 Звук" : "🔇 Без звука";
        btn.classList.toggle("active", soundEnabled);
    };
    updateBtnText();

    btn.addEventListener("click", () => {
        soundEnabled = !soundEnabled;
        localStorage.setItem("soundEnabled", soundEnabled);
        updateBtnText();
        if (soundEnabled) {
            initAudio();
            playAlertBeep();
        }
    });

    header.insertBefore(controlsWrapper, statusEl);
    controlsWrapper.appendChild(btn);
    controlsWrapper.appendChild(statusEl);
}

document.addEventListener("click", initAudio, { once: true });

function ensureGlobalWarningOverlay() {
    let overlay = document.getElementById("global-sensor-warning");
    if (!overlay) {
        overlay = document.createElement("div");
        overlay.id = "global-sensor-warning";
        overlay.className = "global-warning-overlay hidden";
        overlay.innerHTML = `
            <svg viewBox="0 0 24 24" class="global-warning-icon">
                <path d="M12 2L1 21h22L12 2zm0 4.5l7.5 13h-15L12 6.5zM11 10v5h2v-5h-2zm0 6.5v2h2v-2h-2z"/>
            </svg>
        `;
        document.body.appendChild(overlay);
    }
    return overlay;
}

// Управление визуализацией горелки и скоростью/остановкой пунктирных линий
function updateBoilerVisuals(state) {
    if (!state) return;

    const isSummer = state.season_mode === "Летний";
    const isHeatingStopped = isSummer || state.heating_mode === "off";
    // Ускоряем циркуляцию при включённой горелке (или при появлении датчика насоса pump_on)
    const isFastFlow = Boolean(state.burner_on || state.pump_on);

    // 1. Все 3 языка пламени в окне котла
    document.querySelectorAll(".flame").forEach((flameEl) => {
        flameEl.classList.toggle("flame-on", Boolean(state.burner_on));
        flameEl.classList.toggle("flame-off", !state.burner_on);
    });

    // 2. Пунктирные линии потоков по контурам (data-loop)
    document.querySelectorAll(".flow-line").forEach((line) => {
        const loopType = line.dataset.loop || "heating";

        if (loopType === "heating") {
            // В летнем режиме линии отопления НЕ исчезают, а останавливаются
            line.classList.toggle("flow-paused", isHeatingStopped);
            line.classList.toggle("flow-fast", !isHeatingStopped && isFastFlow);
        } else if (loopType === "dhw") {
            line.classList.remove("flow-paused");
            line.classList.toggle("flow-fast", isFastFlow);
        } else {
            // Контур водопровода ХВС/ГВС (water) работает в обычном режиме
            line.classList.remove("flow-paused", "flow-fast");
        }
    });
}

async function sendBoilerCommand(action, value) {
    try {
        const resp = await fetch("/api/boiler/control", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action, value })
        });
        if (!resp.ok) {
            const msg = await resp.text();
            throw new Error(msg || `HTTP ${resp.status}`);
        }
        setTimeout(fetchBoilerState, 900);
    } catch (err) {
        console.error("Ошибка управления котлом:", err);
        alert("Не удалось выполнить команду: " + err.message);
    }
}

function renderBoilerPanel(state) {
    const container = document.getElementById("boiler-control-panel");
    if (!container || !state) return;

    if (!container.dataset.initialized) {
        container.dataset.initialized = "true";
        container.innerHTML = `
            <div class="boiler-group">
                <div class="boiler-group-header">
                    <span>Режим котла</span>
                    <span id="ui-burner-badge" class="burner-pill">Горелка: —</span>
                </div>
                <div class="boiler-controls-row">
                    <button type="button" id="btn-season-winter" class="boiler-mode-btn">❄️ Зима</button>
                    <button type="button" id="btn-season-summer" class="boiler-mode-btn">☀️ Лето</button>
                    <button type="button" id="btn-heating-power" class="boiler-mode-btn">Отопл.</button>
                </div>
            </div>

            <div class="boiler-group">
                <div class="boiler-group-header">
                    <span>Отопление (<span id="ui-heat-cur">--</span>°C)</span>
                    <strong><span id="ui-heat-target">--</span> °C</strong>
                </div>
                <div class="boiler-controls-row">
                    <button type="button" class="boiler-step-btn" id="btn-heat-minus">−</button>
                    <input type="range" id="slider-heat-target" min="30" max="65" step="1" value="50">
                    <button type="button" class="boiler-step-btn" id="btn-heat-plus">+</button>
                </div>
            </div>

            <div class="boiler-group">
                <div class="boiler-group-header">
                    <span>Бойлер ГВС (<span id="ui-dhw-cur">--</span>°C)</span>
                    <strong><span id="ui-dhw-target">--</span> °C</strong>
                </div>
                <div class="boiler-controls-row">
                    <button type="button" class="boiler-step-btn" id="btn-dhw-minus">−</button>
                    <input type="range" id="slider-dhw-target" min="30" max="60" step="1" value="50">
                    <button type="button" class="boiler-step-btn" id="btn-dhw-plus">+</button>
                </div>
            </div>
        `;

        document.getElementById("btn-season-winter").addEventListener("click", () => {
            sendBoilerCommand("season_mode", "Зимний");
        });
        document.getElementById("btn-season-summer").addEventListener("click", () => {
            sendBoilerCommand("season_mode", "Летний");
        });
        document.getElementById("btn-heating-power").addEventListener("click", () => {
            if (!lastBoilerState) return;
            const nextMode = lastBoilerState.heating_mode === "heat" ? "off" : "heat";
            sendBoilerCommand("heating_mode", nextMode);
        });

        const heatSlider = document.getElementById("slider-heat-target");
        heatSlider.addEventListener("input", () => {
            isUserDraggingSlider = true;
            document.getElementById("ui-heat-target").textContent = heatSlider.value;
        });
        heatSlider.addEventListener("change", () => {
            isUserDraggingSlider = false;
            sendBoilerCommand("heating_temp", Number(heatSlider.value));
        });
        document.getElementById("btn-heat-minus").addEventListener("click", () => {
            const next = Math.max(30, Number(heatSlider.value) - 1);
            heatSlider.value = next;
            document.getElementById("ui-heat-target").textContent = next;
            sendBoilerCommand("heating_temp", next);
        });
        document.getElementById("btn-heat-plus").addEventListener("click", () => {
            const max = Number(heatSlider.max) || 65;
            const next = Math.min(max, Number(heatSlider.value) + 1);
            heatSlider.value = next;
            document.getElementById("ui-heat-target").textContent = next;
            sendBoilerCommand("heating_temp", next);
        });

        const dhwSlider = document.getElementById("slider-dhw-target");
        dhwSlider.addEventListener("input", () => {
            isUserDraggingSlider = true;
            document.getElementById("ui-dhw-target").textContent = dhwSlider.value;
        });
        dhwSlider.addEventListener("change", () => {
            isUserDraggingSlider = false;
            sendBoilerCommand("dhw_temp", Number(dhwSlider.value));
        });
        document.getElementById("btn-dhw-minus").addEventListener("click", () => {
            const next = Math.max(30, Number(dhwSlider.value) - 1);
            dhwSlider.value = next;
            document.getElementById("ui-dhw-target").textContent = next;
            sendBoilerCommand("dhw_temp", next);
        });
        document.getElementById("btn-dhw-plus").addEventListener("click", () => {
            const next = Math.min(60, Number(dhwSlider.value) + 1);
            dhwSlider.value = next;
            document.getElementById("ui-dhw-target").textContent = next;
            sendBoilerCommand("dhw_temp", next);
        });
    }

    const burnerBadge = document.getElementById("ui-burner-badge");
    burnerBadge.textContent = state.burner_on ? "🔥 ВКЛ" : "ВЫКЛ";
    burnerBadge.classList.toggle("on", Boolean(state.burner_on));

    const isWinter = state.season_mode === "Зимний";
    document.getElementById("btn-season-winter").classList.toggle("active-winter", isWinter);
    document.getElementById("btn-season-summer").classList.toggle("active-summer", !isWinter);

    const powerBtn = document.getElementById("btn-heating-power");
    const isHeatOn = state.heating_mode === "heat";
    powerBtn.textContent = isHeatOn ? "Отопл: ВКЛ" : "Отопл: ВЫКЛ";
    powerBtn.classList.toggle("active-heat", isHeatOn);

    document.getElementById("ui-heat-cur").textContent = state.heating_supply ?? "--";
    document.getElementById("ui-dhw-cur").textContent = state.dhw_temp ?? "--";

    if (!isUserDraggingSlider) {
        const heatSlider = document.getElementById("slider-heat-target");
        if (state.heating_max_limit >= 30 && state.heating_max_limit <= 85) {
            heatSlider.max = state.heating_max_limit;
        }
        if (state.heating_target) {
            heatSlider.value = state.heating_target;
            document.getElementById("ui-heat-target").textContent = state.heating_target;
        }

        const dhwSlider = document.getElementById("slider-dhw-target");
        if (state.dhw_target) {
            dhwSlider.value = state.dhw_target;
            document.getElementById("ui-dhw-target").textContent = state.dhw_target;
        }
    }
}

async function fetchBoilerState() {
    try {
        const resp = await fetch("/api/boiler/state");
        if (!resp.ok) return;
        const state = await resp.json();
        lastBoilerState = state;
        updateBoilerVisuals(state);
        renderBoilerPanel(state);
    } catch (err) {
        console.debug("Нет ответа от /api/boiler/state:", err);
    }
}

async function fetchTemperatures() {
    setupHeaderControls();
    const statusEl = document.getElementById("status");
    const overlay = ensureGlobalWarningOverlay();

    try {
        const response = await fetch("/api/temps");
        if (!response.ok) throw new Error("HTTP " + response.status);

        const data = await response.json();
        let hasAnyCriticalError = false;

        SENSOR_KEYS.forEach((key) => {
            const rawVal = Number(data[key]);
            const state = sensorState[key];
            const svgText = document.getElementById(`val-${key}`);
            const cardText = document.getElementById(`card-${key}`);
            const badge = document.querySelector(`.sensor-badge[data-key="${key}"]`);

            let isError = false;
            let displayVal = rawVal;

            if (!isNaN(rawVal) && Math.abs(rawVal - (-127.0)) < 0.01) {
                if (!state.errorSince) {
                    state.errorSince = Date.now();
                }
                if (Date.now() - state.errorSince >= 60000 || state.lastValid === null) {
                    isError = true;
                    hasAnyCriticalError = true;
                } else {
                    displayVal = state.lastValid;
                }
            } else if (!isNaN(rawVal)) {
                state.errorSince = null;
                state.lastValid = rawVal;
            }

            if (isError) {
                if (svgText) svgText.textContent = "⚠ ERR";
                if (cardText) {
                    cardText.innerHTML = `<span class="err-inline"><span class="warn-tri">⚠</span> ERR</span>`;
                }
                if (badge) {
                    badge.classList.remove("hot", "warm", "cool");
                    badge.classList.add("err");
                }
            } else {
                const formatted = isNaN(displayVal) ? "--.- °C" : `${displayVal.toFixed(1)} °C`;
                if (svgText) svgText.textContent = formatted;
                if (cardText) cardText.textContent = formatted;

                if (badge && !isNaN(displayVal)) {
                    badge.classList.remove("hot", "warm", "cool", "err");
                    badge.classList.add(getTempClass(displayVal));
                }
            }
        });

        if (hasAnyCriticalError) {
            overlay.classList.remove("hidden");
            updateFavicon(true);

            if (Date.now() - lastAlertSoundTime >= 15000) {
                playAlertBeep();
                lastAlertSoundTime = Date.now();
            }
        } else {
            overlay.classList.add("hidden");
            updateFavicon(false);
            lastAlertSoundTime = 0;
        }

        const now = new Date().toLocaleTimeString("ru-RU");
        statusEl.textContent = `Обновлено в ${now}`;
        statusEl.className = "status ok";
    } catch (err) {
        statusEl.textContent = "Ошибка чтения temp.json";
        statusEl.className = "status err";
    }
}

updateFavicon(false);
fetchTemperatures();
fetchBoilerState();
setInterval(fetchTemperatures, 2000);
setInterval(fetchBoilerState, 2000);
