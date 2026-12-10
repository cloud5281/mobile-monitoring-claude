import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import { getDatabase, ref, onValue, onChildAdded, onChildChanged, onChildRemoved, set, get, update, push, remove, runTransaction } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-database.js";
import { Chart, registerables } from 'https://cdn.jsdelivr.net/npm/chart.js@4.4.1/+esm';
import zoomPlugin from 'https://cdn.jsdelivr.net/npm/chartjs-plugin-zoom@2.0.1/+esm';

Chart.register(...registerables, zoomPlugin);

// ---- 共用工具 ----
function escapeHtml(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const byTime = (a, b) => (a.timestamp < b.timestamp ? -1 : (a.timestamp > b.timestamp ? 1 : 0));
const SWITCH_TTL_MS = 120000;   // 專案切換旗標有效時間，逾時自動解除，避免卡死
function isSwitching() {
    const v = localStorage.getItem('is_switching');
    if (!v) return false;
    const t = parseInt(v);
    if (isNaN(t) || Date.now() - t > SWITCH_TTL_MS) {
        localStorage.removeItem('is_switching');
        return false;
    }
    return true;
}
function isValidProjectName(name) {
    return !!name && !/[.#$\[\]\/\\]/.test(name);
}

// P0-06: concentrations in ppb and mg/m³ are not interchangeable.
const UNIT_BY_INSTRUMENT = { PID: 'ppb', TSI: 'mg/m³' };
function normalizeMeasurementUnit(unit) {
    if (typeof unit !== 'string') return null;
    const v = unit.trim().toLowerCase();
    if (v === 'ppb') return 'ppb';
    if (['mg/m³', 'mg/m3', 'mg/m^3'].includes(v)) return 'mg/m³';
    return null;
}
function instrumentForUnit(unit) {
    return unit === 'ppb' ? 'PID' : unit === 'mg/m³' ? 'TSI' : null;
}
function historyMeasurementUnit(history, locked = null) {
    const units = new Set();
    if (locked !== null && locked !== undefined) {
        const unit = normalizeMeasurementUnit(locked);
        if (!unit) throw new Error('專案濃度單位設定無效，請先確認原始資料。');
        units.add(unit);
    }
    for (const row of Object.values(history || {})) {
        if (!row || row.status === 'Unmatched' || row.conc == null) continue;
        const unit = normalizeMeasurementUnit(row.conc_unit);
        if (!unit) throw new Error('濃度單位缺漏或未知，請確認原始資料（PID: ppb；TSI: mg/m³）。');
        units.add(unit);
    }
    if (units.size > 1) throw new Error('同一專案不可混用 PID (ppb) 與 TSI (mg/m³)；請先分開資料。');
    return units.size ? [...units][0] : null;
}
async function checkProjectMeasurementUnit(db, project, wanted, claim = false) {
    const unit = normalizeMeasurementUnit(wanted);
    if (!unit) throw new Error('請選擇 PID (ppb) 或 TSI (mg/m³)。');
    const lockRef = ref(db, `${project}/settings/measurement_unit`);
    const [historySnap, lockSnap] = await Promise.all([
        get(ref(db, `${project}/history`)), get(lockRef)
    ]);
    const existing = historyMeasurementUnit(historySnap.val(), lockSnap.val());
    if (existing && existing !== unit) throw new Error(`專案「${project}」已有 ${existing} 資料，請使用其他專案名稱。`);
    if (claim) {
        const result = await runTransaction(lockRef, current =>
            current == null || normalizeMeasurementUnit(current) === unit ? unit : undefined,
            { applyLocally: false });
        if (!result.committed) throw new Error('專案已鎖定其他濃度單位，請使用其他專案名稱。');
    }
    return unit;
}

const Config = (() => {
    const urlParams = new URLSearchParams(window.location.search);
    const defaultId = "real-time-gps-84c8a";
    const firebaseId = urlParams.get('id') || defaultId; 
    const projectPath = urlParams.get('path') || "test_project";
    const initialRole = urlParams.get('role');
    let userRole = initialRole === 'admin' ? 'admin' : 'guest';

    if (initialRole === 'admin') {
        sessionStorage.setItem('user_role', 'admin');
    } else if (sessionStorage.getItem('user_role') === 'admin') {
        userRole = 'admin';
    }

    let dynamicKey = urlParams.get('key');
    if (dynamicKey) {
        localStorage.setItem('saved_api_key', dynamicKey);
    } else {
        dynamicKey = localStorage.getItem('saved_api_key');
    }
    if (!dynamicKey) {
        if (userRole === 'admin') {
            dynamicKey = prompt("未偵測到 API Key，請輸入 Firebase API Key:");
            if (dynamicKey) localStorage.setItem('saved_api_key', dynamicKey);
        } else {
            dynamicKey = "viewer_mode_dummy_key"; 
        }
    }

    let dbUrlParam = urlParams.get('db');
    const dbKey = 'saved_db_url_' + firebaseId;
    if (dbUrlParam) {
        localStorage.setItem(dbKey, dbUrlParam);
    } else {
        dbUrlParam = localStorage.getItem(dbKey);
    }

    let cleanUrl = window.location.pathname + '?path=' + encodeURIComponent(projectPath); 
    window.history.replaceState(null, '', cleanUrl);

    if (!firebaseId || !projectPath) {
        alert("網址參數錯誤");
    } 
    return {
        firebaseProjectId: firebaseId,
        apiKey: dynamicKey,
        dbRootPath: projectPath, 
        userRole: userRole,
        gpsIp: "", gpsPort: "", 
        concInstrument: "PID",
        concSerial: "",
        concIp: "", concPort: "",
        concUnit: "",
        timeDelay: 0, 
        dbURL: dbUrlParam || null,
        ZOOM_LEVEL: 17, 
        COLORS: { GREEN: '#28a745', YELLOW: '#ffe600', ORANGE: '#fd7e14', RED: '#dd0000' },
        // 新專案（雲端還沒有閾值）時使用的預設值：依儀器而定
        DEFAULT_THRESHOLDS: { PID: { a: 100, b: 500, c: 1000 }, TSI: { a: 0.5, b: 1, c: 1.5 } }
    };
})();

// ============================================================
// 地圖截圖：左邊是目前的地圖畫面（底圖 + 濃度點位；不含小人與圖釘），右邊只放「濃度閾值」與「歷史濃度趨勢圖」，輸出 PNG。
// 不使用 html2canvas：Leaflet 的圖磚與畫布都靠 CSS 位移擺放，這裡直接依畫面上的實際座標，
// 把圖磚、點位畫布畫到新的 canvas，不受平移/縮放動畫影響。
// ============================================================
const SHOT_PANEL_W = 340;     // 右側面板寬度（CSS px）
const SHOT_PAD = 16;
const SHOT_MAX_SCALE = 2;     // 高解析螢幕最多放大 2 倍，避免圖片過大
const SHOT_FONT = '"Microsoft JhengHei", "PingFang TC", "Noto Sans CJK TC", sans-serif';

class MapScreenshot {
    // 以 CORS 方式載入圖磚：不改動畫面上正在顯示的圖磚，失敗（對方不允許）回傳 null
    static loadCorsImage(src, timeoutMs = 10000) {
        return new Promise((resolve) => {
            const img = new Image();
            img.crossOrigin = 'anonymous';
            const timer = setTimeout(() => resolve(null), timeoutMs);
            img.onload = () => { clearTimeout(timer); resolve(img); };
            img.onerror = () => { clearTimeout(timer); resolve(null); };
            img.src = src;
        });
    }

    // 趨勢圖快照。面板收合時 Chart.js 的畫布可能是 0 大小，所以暫時展開、重繪、複製後立刻還原（同一個 tick，畫面不會閃）
    static snapshotChart(chart, mainPanel) {
        if (!chart || !chart.canvas) return null;
        let reopened = false;
        try {
            if (mainPanel && mainPanel.classList.contains('collapsed')) {
                mainPanel.classList.remove('collapsed');
                reopened = true;
                chart.resize();
            }
            const src = chart.canvas;
            if (!src.width || !src.height) return null;
            const snap = document.createElement('canvas');
            snap.width = src.width;
            snap.height = src.height;
            snap.getContext('2d').drawImage(src, 0, 0);
            return snap;
        } catch (err) {
            console.warn('趨勢圖快照失敗:', err);
            return null;
        } finally {
            if (reopened) mainPanel.classList.add('collapsed');
        }
    }

    static fmt(v) {
        const n = Number(v);
        return isFinite(n) ? String(parseFloat(n.toFixed(4))) : '-';
    }

    static async capture(opts) {
        const { map, thresholds, unit, colors, chart, chartTitle, maxText, mainPanel } = opts;
        const mapEl = map.getContainer();
        const mapRect = mapEl.getBoundingClientRect();
        const W = Math.max(1, Math.round(mapRect.width));
        const H = Math.max(1, Math.round(mapRect.height));
        const scale = Math.min(window.devicePixelRatio || 1, SHOT_MAX_SCALE);

        // 1) 趨勢圖快照（同步完成）
        const chartSnap = this.snapshotChart(chart, mainPanel);

        // 2) 收集畫面上的圖磚（含實際位置），以 CORS 方式載入
        const tiles = Array.from(mapEl.querySelectorAll('.leaflet-tile-pane img.leaflet-tile'))
            .filter(img => img.classList.contains('leaflet-tile-loaded') && img.naturalWidth > 0)
            .map(img => {
                const r = img.getBoundingClientRect();
                const op = parseFloat(getComputedStyle(img).opacity);
                return {
                    src: img.currentSrc || img.src,
                    x: r.left - mapRect.left, y: r.top - mapRect.top, w: r.width, h: r.height,
                    z: parseInt(img.parentElement && img.parentElement.style.zIndex, 10) || 0,
                    alpha: isNaN(op) ? 1 : op
                };
            })
            .filter(t => t.x < W && t.y < H && t.x + t.w > 0 && t.y + t.h > 0)
            .sort((a, b) => a.z - b.z);
        const cache = new Map();
        const loadOnce = (src) => {
            if (!cache.has(src)) cache.set(src, this.loadCorsImage(src));
            return cache.get(src);
        };
        const tileImgs = await Promise.all(tiles.map(t => loadOnce(t.src)));

        // 3) 版面：右側面板內容高度 → 決定輸出高度
        const innerW = SHOT_PANEL_W - SHOT_PAD * 2;
        const legendH = 22 + 10 + 4 * 30 + 8 + 13;                 // 閾值區（含分隔線）
        let chartH = 60;
        if (chartSnap) chartH = Math.min(260, Math.max(80, Math.round(innerW * chartSnap.height / chartSnap.width)));
        const trendH = 22 + (maxText ? 20 : 0) + 6 + chartH;       // 趨勢圖區
        const contentH = SHOT_PAD + legendH + trendH + SHOT_PAD;
        const outH = Math.max(H, Math.ceil(contentH));
        const outW = W + SHOT_PANEL_W;

        const canvas = document.createElement('canvas');
        canvas.width = Math.round(outW * scale);
        canvas.height = Math.round(outH * scale);
        const ctx = canvas.getContext('2d');
        ctx.scale(scale, scale);

        // ---- 左：地圖 ----
        ctx.fillStyle = '#ececec';
        ctx.fillRect(0, 0, W, outH);
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, W, H);
        ctx.clip();
        ctx.fillStyle = '#dddddd';
        ctx.fillRect(0, 0, W, H);

        let failedTiles = 0;
        tiles.forEach((t, i) => {
            const img = tileImgs[i];
            if (!img) { failedTiles++; return; }
            const x0 = Math.floor(t.x), y0 = Math.floor(t.y);
            ctx.globalAlpha = t.alpha;
            ctx.drawImage(img, x0, y0, Math.ceil(t.x + t.w) - x0, Math.ceil(t.y + t.h) - y0);
        });
        ctx.globalAlpha = 1;

        // 濃度點位（preferCanvas: 點位畫在疊加畫布上）
        mapEl.querySelectorAll('.leaflet-overlay-pane canvas').forEach(c => {
            if (!c.width || !c.height) return;
            const cs = getComputedStyle(c);
            if (cs.display === 'none' || cs.visibility === 'hidden') return;
            const r = c.getBoundingClientRect();
            ctx.drawImage(c, r.left - mapRect.left, r.top - mapRect.top, r.width, r.height);
        });

        // 小人（目前位置）與 📌 註記圖釘刻意不畫進截圖
        // 圖資來源（底圖授權要求需標示，字級很小放在右下角）
        const attrEl = mapEl.querySelector('.leaflet-control-attribution');
        if (attrEl) {
            let text = (attrEl.textContent || '').split('|').map(s => s.trim()).filter(s => s && s !== 'Leaflet').join(' | ');
            if (text) {
                let size = 11;
                ctx.font = `${size}px ${SHOT_FONT}`;
                while (ctx.measureText(text).width > W - 20 && size > 8) {
                    size--;
                    ctx.font = `${size}px ${SHOT_FONT}`;
                }
                while (ctx.measureText(text).width > W - 20 && text.length > 4) text = text.slice(0, -2);
                const tw = ctx.measureText(text).width;
                ctx.fillStyle = 'rgba(255,255,255,0.75)';
                ctx.fillRect(W - tw - 12, H - size - 10, tw + 12, size + 10);
                ctx.fillStyle = '#333333';
                ctx.textAlign = 'right';
                ctx.textBaseline = 'alphabetic';
                ctx.fillText(text, W - 6, H - 6);
            }
        }
        ctx.restore();

        // ---- 右：閾值 + 趨勢圖 ----
        const x0 = W;
        const x = x0 + SHOT_PAD;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(x0, 0, SHOT_PANEL_W, outH);
        ctx.fillStyle = '#d0d4d9';
        ctx.fillRect(x0, 0, 1, outH);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';

        let y = SHOT_PAD;
        ctx.fillStyle = '#222222';
        ctx.font = `bold 15px ${SHOT_FONT}`;
        ctx.fillText(`濃度閾值${unit ? ` (${unit})` : ''}`, x, y + 11);
        y += 22 + 10;

        const f = (v) => this.fmt(v);
        const rows = [
            { color: colors.GREEN,  label: '綠', dark: false, text: `< ${f(thresholds.a)}` },
            { color: colors.YELLOW, label: '黃', dark: true,  text: `${f(thresholds.a)} ~ ${f(thresholds.b)}` },
            { color: colors.ORANGE, label: '橙', dark: false, text: `${f(thresholds.b)} ~ ${f(thresholds.c)}` },
            { color: colors.RED,    label: '紅', dark: false, text: `\u2265 ${f(thresholds.c)}` }
        ];
        rows.forEach(r => {
            ctx.fillStyle = r.color;
            ctx.beginPath();
            ctx.arc(x + 12, y + 13, 12, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = r.dark ? '#333333' : '#ffffff';
            ctx.font = `bold 13px ${SHOT_FONT}`;
            ctx.textAlign = 'center';
            ctx.fillText(r.label, x + 12, y + 13);
            ctx.textAlign = 'left';
            ctx.fillStyle = '#333333';
            ctx.font = `15px ${SHOT_FONT}`;
            ctx.fillText(r.text, x + 34, y + 13);
            y += 30;
        });
        y += 8;
        ctx.fillStyle = '#e3e6e9';
        ctx.fillRect(x, y, innerW, 1);
        y += 13;

        ctx.fillStyle = '#222222';
        ctx.font = `bold 15px ${SHOT_FONT}`;
        ctx.fillText(chartTitle || '歷史濃度趨勢', x, y + 11);
        y += 22;
        if (maxText) {
            ctx.fillStyle = '#333333';
            ctx.font = `bold 12px ${SHOT_FONT}`;
            ctx.fillText(maxText, x, y + 8);
            y += 20;
        }
        y += 6;
        if (chartSnap) {
            ctx.drawImage(chartSnap, x, y, innerW, chartH);
        } else {
            ctx.fillStyle = '#999999';
            ctx.font = `13px ${SHOT_FONT}`;
            ctx.fillText('（目前沒有趨勢圖資料）', x, y + 20);
        }

        return { canvas, failedTiles, totalTiles: tiles.length };
    }

    static download(canvas, projectName) {
        return new Promise((resolve, reject) => {
            canvas.toBlob((blob) => {
                if (!blob) { reject(new Error('無法產生圖片')); return; }
                const d = new Date();
                const p = (n) => String(n).padStart(2, '0');
                const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
                const safe = String(projectName || 'map').replace(/[\\/:*?"<>|]/g, '_');
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `${safe}_地圖截圖_${stamp}.png`;
                document.body.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 10000);
                resolve();
            }, 'image/png');
        });
    }
}
class MapManager {
    constructor(initLat = 25.0330, initLon = 121.5654) {
        const osmLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '© OpenStreetMap contributors'
        });

        const satelliteLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
            attribution: 'Tiles &copy; Esri &mdash; Source: Esri, i-cubed, USDA, USGS, AEX, GeoEye, Getmapping, Aerogrid, IGN, IGP, UPR-EGP, and the GIS User Community'
        });

        this.map = L.map('map', {
            center: [initLat, initLon],
            zoom: Config.ZOOM_LEVEL,
            layers: [osmLayer],
            zoomControl: true,
            preferCanvas: true
        });

        this.marker = L.marker([0, 0], { opacity: 0, 
            icon: L.icon({
                iconUrl: './image/man-walking.png',
                iconSize: [40, 40], iconAnchor: [20, 38], popupAnchor: [0, -40]
            }) 
        }).addTo(this.map);
        this.historyLayer = L.layerGroup().addTo(this.map);
        this.eventLayer = L.layerGroup().addTo(this.map);

        const baseMaps = {
            "一般地圖": osmLayer,
            "衛星地圖": satelliteLayer
        };
        const overlayMaps = {
            "顯示目前位置 (小人)": this.marker,
            "顯示註記點位 (圖釘)": this.eventLayer,
            "顯示濃度點位 (軌跡)": this.historyLayer
        };

        const layerControl = L.control.layers(baseMaps, overlayMaps, { position: 'bottomleft' }).addTo(this.map);
        // 保留原本的滑桿 ID 與 UIManager 事件；放在圖層清單末端，不加入 Leaflet 的圖層勾選清單。
        const radiusTemplate = document.getElementById('layer-radius-template');
        const layersList = layerControl.getContainer().querySelector('.leaflet-control-layers-list');
        if (radiusTemplate && layersList) {
            layersList.appendChild(radiusTemplate.content.cloneNode(true));
            const radiusControl = layersList.querySelector('.layer-radius-control');
            L.DomEvent.disableClickPropagation(radiusControl);
            L.DomEvent.disableScrollPropagation(radiusControl);
            // 方向鍵用於調整滑桿，避免同時移動地圖。
            radiusControl.addEventListener('keydown', e => e.stopPropagation());
        }

        this.onScreenshotClick = null;   // 由 UIManager 設定（按下截圖按鈕時呼叫）
        this.screenshotBtn = null;
        this.addScreenshotControl();
        
        this.map.on('overlayadd overlayremove', (e) => {
            if (e.name === "顯示註記點位 (圖釘)") {
                const showEvents = e.type === 'overlayadd'; // 判斷目前是打勾還是取消
                this.allMarkers.forEach(layer => {
                    if (layer === this.lastHighlightedLayer) return; // 跳過目前正在點擊查看的高亮點
                    if (layer.concValue !== undefined) {
                        const hasEvent = showEvents && !!this.eventsByTime[layer.timestamp];
                        layer.setStyle({
                            stroke: hasEvent,
                            color: hasEvent ? '#000' : 'transparent',
                            weight: hasEvent ? 2 : 0
                        });
                    }
                });
            }
        });

        this.pathLine = L.polyline([], {color: 'blue', weight: 4}); 
        this.coordsArray = [];
        this.allMarkers = [];
        
        this.timestampToLayer = new Map();
        this.lastHighlightedLayer = null;
        this.isSwitchingPoint = false;
        
        this.selectedPointData = null; 
        this.eventsByTime = {}; 
        
        this.eventPins = new Map(); 

        this.pointRadius = 3;

        this.sharedTooltip = L.tooltip({
            direction: 'top',
            className: 'custom-tooltip',
            offset: [0, -8],
            sticky: true,
            opacity: 0.95
        });

        this.sharedPopup = L.popup({
            offset: [0, -5],
            closeButton: true,
            autoClose: true,
            closeOnClick: true,
            autoPan: false 
        });

        this.map.on('popupopen', (e) => {
            const el = e.popup.getElement();
            if (!el || el._evBound) return;
            el._evBound = true;
            el.addEventListener('click', (ev) => {
                const t = ev.target.closest && ev.target.closest('[data-ev-action]');
                if (!t) return;
                const action = t.dataset.evAction;
                // 編輯／刪除註記只有管理員(role=admin)可以；不是管理員時一律不處理（只保留看照片）
                if ((action === 'edit' || action === 'delete') && Config.userRole !== 'admin') return;
                if (action === 'lightbox') {
                    document.dispatchEvent(new CustomEvent('open-lightbox', { detail: t.getAttribute('src') }));
                } else if (action === 'edit') {
                    document.dispatchEvent(new CustomEvent('edit-event-cmd', { detail: t.dataset.ts }));
                } else if (action === 'delete') {
                    document.dispatchEvent(new CustomEvent('delete-event-cmd', { detail: t.dataset.ts }));
                }
            });
        });

        this.map.on('popupclose', () => {
            if (this.isSwitchingPoint) return;
            this._resetHighlight();
        });
    }

    renderEventPin(eventData, getHistoryRecordFn) {
        if (!Number.isFinite(eventData.lat) || !Number.isFinite(eventData.lon)) return;

        let pin = this.eventPins.get(eventData.timestamp);
        if (!pin) {
            const icon = L.divIcon({
                html: '<div style="font-size: 28px; line-height: 1; text-shadow: 2px 2px 4px rgba(0,0,0,0.5); cursor: pointer; text-align: center;">📌</div>',
                className: 'custom-event-pin',
                iconSize: [30, 30],
                iconAnchor: [15, 30],
                popupAnchor: [0, -30]
            });

            pin = L.marker([eventData.lat, eventData.lon], { icon: icon, zIndexOffset: 1000 });
            this.eventLayer.addLayer(pin);

            pin.on('click', (e) => {
                L.DomEvent.stopPropagation(e);
                const hData = getHistoryRecordFn(eventData.timestamp);
                
                // 🔥 確保跳轉的座標以「大頭針原本紀錄的精確座標」為準，避免被 Excel 截斷秒數的歷史點拉走
                const targetData = {
                    lat: eventData.lat,
                    lon: eventData.lon,
                    timestamp: eventData.timestamp,
                    conc: hData ? hData.conc : '?',
                    conc_unit: hData ? hData.conc_unit : ''
                };
                this.focusOnPoint(targetData);
            });

            this.eventPins.set(eventData.timestamp, pin);
        } else {
            pin.setLatLng([eventData.lat, eventData.lon]);
        }
    }

    removeEventPin(timestamp) {
        const pin = this.eventPins.get(timestamp);
        if (pin) {
            if (this.eventLayer.hasLayer(pin)) this.eventLayer.removeLayer(pin);
            this.eventPins.delete(timestamp);
        }
    }

    setPointRadius(radius) {
        this.pointRadius = radius;
        this.allMarkers.forEach((layer) => {
            if (layer !== this.lastHighlightedLayer) {
                if (layer.setRadius) layer.setRadius(radius);
            }
        });
        if (this.lastHighlightedLayer) {
            const highlightSize = Math.max(10, this.pointRadius + 5);
            this.lastHighlightedLayer.setRadius(highlightSize);
        }
    }

    _resetHighlight() {
        if (this.lastHighlightedLayer) {
            const showEvents = this.map.hasLayer(this.eventLayer);
            const hasEvent = showEvents && !!this.eventsByTime[this.lastHighlightedLayer.timestamp];
            
            this.lastHighlightedLayer.setStyle({
                stroke: hasEvent,
                color: hasEvent ? '#000' : 'transparent',
                weight: hasEvent ? 2 : 0,
                radius: this.pointRadius, 
                fillOpacity: 0.9
            });
            this.lastHighlightedLayer = null;
        }
        this.selectedPointData = null; 
    }

    updateCurrentPosition(lat, lon, autoCenter) {
        if (lat !== null && lon !== null && lat !== undefined && lon !== undefined) {
            const pos = L.latLng(lat, lon);
            this.marker.setLatLng(pos);
            this.marker.setOpacity(1); 
            
            if (autoCenter) {
                const panel = document.querySelector('.info-panel');
                let offsetX = 0;
                if (panel && window.innerWidth > 768) {
                    offsetX = (panel.offsetWidth / 2) + 20;
                }
                const currentZoom = this.map.getZoom();
                const targetPoint = this.map.project(pos, currentZoom);
                const newCenterPoint = targetPoint.add([offsetX, 0]);
                const newCenterLatLng = this.map.unproject(newCenterPoint, currentZoom);

                this.map.panTo(newCenterLatLng);
            }
        } else {
            this.marker.setOpacity(0.5); 
        }
    }

    forceCenter(lat, lon) {
        if (lat !== null && lon !== null && lat !== undefined && lon !== undefined) {
            const pos = L.latLng(lat, lon);
            this.marker.setLatLng(pos);
            this.marker.setOpacity(1);
            
            const panel = document.querySelector('.info-panel');
            let offsetX = 0;
            if (panel && window.innerWidth > 768) {
                offsetX = (panel.offsetWidth / 2) + 20;
            }
            const currentZoom = this.map.getZoom();
            const targetPoint = this.map.project(pos, currentZoom);
            const newCenterPoint = targetPoint.add([offsetX, 0]);
            const newCenterLatLng = this.map.unproject(newCenterPoint, currentZoom);

            this.map.setView(newCenterLatLng, currentZoom);
        }
    }

    // 地圖工具列：縮放按鈕下方的「截圖」按鈕（點擊後的動作由 UIManager 負責）
    addScreenshotControl() {
        const self = this;
        const ScreenshotControl = L.Control.extend({
            options: { position: 'topleft' },
            onAdd: function () {
                const bar = L.DomUtil.create('div', 'leaflet-bar leaflet-control leaflet-control-screenshot');
                const a = L.DomUtil.create('a', '', bar);
                a.href = '#';
                a.title = '截圖（地圖 + 閾值 + 趨勢圖），存成 PNG';
                a.setAttribute('role', 'button');
                a.setAttribute('aria-label', '截圖');
                a.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="18" height="18" fill="currentColor" style="vertical-align: middle;"><circle cx="12" cy="12" r="3.2"/><path d="M9 2L7.17 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2h-3.17L15 2H9zm3 15c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5z"/></svg>';
                L.DomEvent.disableClickPropagation(bar);
                L.DomEvent.on(a, 'click', function (e) {
                    L.DomEvent.preventDefault(e);
                    if (self.onScreenshotClick) self.onScreenshotClick();
                });
                self.screenshotBtn = a;
                return bar;
            }
        });
        new ScreenshotControl().addTo(this.map);
    }
    _formatConc(data) {
        const unit = escapeHtml(data.conc_unit || Config.concUnit || "");
        const ok = (Number.isFinite(data.conc) && data.status !== 'Conc Lost' && data.status !== 'All Lost');
        return ok ? `${escapeHtml(data.conc)} ${unit}` : `<span style="color:gray;">無訊號</span>`;
    }

    _getTooltipContent(data) {
        return `
            <div style="text-align: left; line-height: 1.5;">
                <span>⏰ 時間:</span> ${escapeHtml(data.timestamp)}<br>
                <span>📍 座標:</span> ${Number(data.lat).toFixed(6)}, ${Number(data.lon).toFixed(6)}<br>
                <span>🧪 濃度:</span> ${this._formatConc(data)}<br>
            </div>`;
    }

    _getPopupContent(data) {
        const ts = escapeHtml(data.timestamp);
        let html = `
            <div style="text-align: left; line-height: 1.5; min-width: 200px; max-width: 280px;">
                <span>⏰ 時間:</span> ${ts}<br>
                <span>📍 座標:</span> ${Number(data.lat).toFixed(6)}, ${Number(data.lon).toFixed(6)}<br>
                <span>🧪 濃度:</span> ${this._formatConc(data)}<br>
        `;

        const ev = this.eventsByTime[data.timestamp];
        const isAdmin = Config.userRole === 'admin';

        // 下半部（註記、照片、按鈕）：有內容才顯示，分隔線也一起；沒有內容就不要留下一條孤單的線
        let extra = '';
        if (ev) {
            if (ev.note && String(ev.note).trim()) extra += `<div style="margin-bottom:8px; white-space:pre-wrap; font-size:13px; color:#ddd;">${escapeHtml(ev.note)}</div>`;

            const images = (Array.isArray(ev.images) ? ev.images : (typeof ev.image === "string" ? [ev.image] : []))
                .filter(s => typeof s === 'string' && s.startsWith('data:image/'));
            if (images.length > 0) {
                extra += `<div style="display:flex; flex-wrap:wrap; gap:4px; margin-bottom:8px;">`;
                images.forEach(src => {
                    extra += `<img src="${escapeHtml(src)}" data-ev-action="lightbox" style="width: 80px; height: 80px; object-fit: cover; border-radius: 4px; cursor: pointer; border: 1px solid rgba(255,255,255,0.2);">`;
                });
                extra += `</div>`;
            }

            if (isAdmin) {
                extra += `<div style="display: flex; gap: 6px;">`;
                extra += `<button data-ev-action="edit" data-ts="${ts}" style="flex: 2; padding:6px; font-size:13px; background:#4a4a4a; color:#fff; border:none; border-radius:4px; cursor:pointer;">編輯</button>`;
                extra += `<button data-ev-action="delete" data-ts="${ts}" style="flex: 1; padding:6px; font-size:13px; background:#dc3545; color:#fff; border:none; border-radius:4px; cursor:pointer;">刪除</button>`;
                extra += `</div>`;
            }
        } else if (isAdmin) {
            extra += `<button data-ev-action="edit" data-ts="${ts}" style="width:100%; padding:6px; font-size:13px; background:#28a745; color:#fff; border:none; border-radius:4px; cursor:pointer;">新增註記</button>`;
        }

        if (extra) {
            html += `<div style="border-top: 1px solid rgba(255,255,255,0.3); margin-top: 8px; padding-top: 8px;">${extra}</div>`;
        }
        html += `</div>`;
        return html;
    }

    requestSort() {
        if (this.timeOrder) { this.sortPointsByTime(); return; }
        if (this.sortTimeout) return;
        // 防抖(Debounce)：如果短時間內加入大量點(例如載入歷史資料)，只會在最後執行一次排序，避免網頁卡頓
        this.sortTimeout = setTimeout(() => {
            if (this.timeOrder) this.sortPointsByTime();
            else this.sortPointsByConcentration();
            this.sortTimeout = null;
        }, 100);
    }
    sortPointsByTime() {
        const layers = [];
        this.historyLayer.eachLayer(layer => layers.push(layer));
        layers.sort((a,b) => String(a.timestamp).localeCompare(String(b.timestamp)));
        layers.forEach(layer => layer.bringToFront?.());
    }
    sortPointsByConcentration() {
        const layers = [];
        // 1. 抓出目前顯示在地圖上的所有點位
        this.historyLayer.eachLayer(layer => {
            if (layer.concValue !== undefined) {
                layers.push(layer);
            }
        });

        // 2. 依照濃度排序：灰點(-1)放最下層，濃度數值越大放越上面
        layers.sort((a, b) => {
            const valA = a.isConcValid ? a.concValue : -Infinity;
            const valB = b.isConcValid ? b.concValue : -Infinity;
            return valA === valB ? 0 : valA - valB;
        });

        // 3. 清空圖層再依序加回，避免逐一呼叫 bringToFront() 所引發的「萬次重繪崩潰」，Leaflet 只會重繪 1 次！
        this.historyLayer.clearLayers();
        layers.forEach(layer => {
            this.historyLayer.addLayer(layer);
        });

        // 4. 確保使用者正在點擊的高亮點，依舊保持在最最最頂層
        if (this.lastHighlightedLayer && this.historyLayer.hasLayer(this.lastHighlightedLayer)) {
            if (this.lastHighlightedLayer.bringToFront) {
                this.lastHighlightedLayer.bringToFront();
            }
        }
    }

    addHistoryPoint(data, getColorFn) {
        if (data.status === 'Unmatched') return; // CSV audit rows are never plotted
        if (data.status === 'GPS Lost' || data.status === 'All Lost' || data.status === 'V') {
            return;
        }

        if (data.lat !== undefined && data.lat !== null && data.lon !== undefined && data.lon !== null) {
            const pos = [data.lat, data.lon];
            this.coordsArray.push(pos);
            this.pathLine.setLatLngs(this.coordsArray);

            const isConcValid = Number.isFinite(data.conc) && data.status !== 'Conc Lost' && data.status !== 'All Lost';
            
            let color = '#999999';
            if (isConcValid) {
                color = getColorFn(data.conc);
            }

            const showEvents = this.map.hasLayer(this.eventLayer);
            const hasEvent = showEvents && !!this.eventsByTime[data.timestamp];
            
            const circle = L.circleMarker(pos, { 
                stroke: hasEvent, 
                color: hasEvent ? '#000' : 'transparent',
                weight: hasEvent ? 2 : 0,
                fillColor: color, 
                fillOpacity: 0.9, 
                radius: this.pointRadius
            });
            circle.concValue = data.conc;
            circle.isConcValid = isConcValid;
            circle.timestamp = data.timestamp;
            this.allMarkers.push(circle);

            if (data.timestamp) {
                this.timestampToLayer.set(data.timestamp, circle);
            }

            circle.on('mouseover', (e) => {
                if (this.map.hasLayer(this.sharedPopup)) return; 
                this.sharedTooltip.setContent(this._getTooltipContent(data));
                this.map.openTooltip(this.sharedTooltip, e.latlng);
            });

            circle.on('mouseout', () => {
                this.map.closeTooltip(this.sharedTooltip);
            });

            circle.on('click', (e) => {
                this.focusOnPoint(data);
            });

            this.historyLayer.addLayer(circle);
        }
    }

    updateVisibleHistory(cutoffTime) {
        this.allMarkers.forEach((layer) => {
            if (layer.timestamp <= cutoffTime) {
                if (!this.historyLayer.hasLayer(layer)) {
                    this.historyLayer.addLayer(layer);
                    layer.setStyle({ opacity: 1, fillOpacity: 0.9 });
                }
            } else {
                if (this.historyLayer.hasLayer(layer)) {
                    this.historyLayer.removeLayer(layer);
                }
            }
        });

        this.pathLine.setLatLngs(this.allMarkers.filter(layer => layer.timestamp <= cutoffTime).sort((a,b)=>String(a.timestamp).localeCompare(String(b.timestamp))).map(layer=>layer.getLatLng()));
        // 事件圖釘 (📌) 原本的邏輯已經是移除/新增，維持不變即可
        this.eventPins.forEach((pin, timestamp) => {
            if (timestamp <= cutoffTime) {
                if (!this.eventLayer.hasLayer(pin)) this.eventLayer.addLayer(pin);
            } else {
                if (this.eventLayer.hasLayer(pin)) this.eventLayer.removeLayer(pin);
            }
        });
    }

    refreshColors(getColorFn) {
        const showEvents = this.map.hasLayer(this.eventLayer);

        this.allMarkers.forEach((layer) => {
            if (layer.concValue !== undefined) {
                if (layer === this.lastHighlightedLayer) return; 
                const hasEvent = showEvents && !!this.eventsByTime[layer.timestamp];
                const color = (layer.isConcValid) ? getColorFn(layer.concValue) : '#999999';
                
                // 強制給定完整的 SVG 屬性，防呆 Leaflet 渲染器
                layer.setStyle({ 
                    fillColor: color,
                    fillOpacity: 0.9,
                    fill: true,
                    stroke: hasEvent,
                    color: hasEvent ? '#000' : 'transparent',
                    weight: hasEvent ? 2 : 0
                });
            }
        });
        this.requestSort();
    }

    focusOnPoint(data) {
        if (!data || data.lat == null || data.lon == null) return;
        
        this.isSwitchingPoint = true;
        this.selectedPointData = data; 

        const targetLatLng = L.latLng(data.lat, data.lon);
        const panel = document.querySelector('.info-panel');
        let offsetX = 0;
        if (panel && window.innerWidth > 768) {
            offsetX = (panel.offsetWidth / 2) + 20;
        }
        const currentZoom = this.map.getZoom();
        const targetPoint = this.map.project(targetLatLng, currentZoom);
        const newCenterPoint = targetPoint.add([offsetX, 0]);
        const newCenterLatLng = this.map.unproject(newCenterPoint, currentZoom);

        this.map.panTo(newCenterLatLng, { animate: true, duration: 0.5 });
        this.map.closeTooltip(this.sharedTooltip);

        this._resetHighlight();
        this.selectedPointData = data;

        const currentLayer = this.timestampToLayer.get(data.timestamp);
        if (currentLayer) {
            currentLayer.bringToFront();
            const highlightSize = Math.max(10, this.pointRadius + 5);
            currentLayer.setStyle({
                stroke: true,
                color: '#fff',
                weight: 3,
                radius: highlightSize,  
                fillOpacity: 1
            });
            this.lastHighlightedLayer = currentLayer;
        }

        setTimeout(() => {
            this.sharedPopup
                .setLatLng(targetLatLng)
                .setContent(this._getPopupContent(data)) 
                .openOn(this.map); 
            
            this.isSwitchingPoint = false;
        }, 100); 
    }
}

class UIManager {
    constructor(mapManager, db) {
        this.mapManager = mapManager;
        this.mapManager.onScreenshotClick = () => this.takeScreenshot();
        this.db = db;
        this.thresholds = { ...Config.DEFAULT_THRESHOLDS.PID };
        this.configLoaded = false;
        this.configInstrument = null;
        this.historyUnitReady = false;
        this.historyUnit = null;
        this.historyUnitError = false;
        this.configSynced = false;       // 是否已收到後端設定（要先知道目前是哪種儀器）
        this.thrByInst = null;           // 雲端 settings/thresholds_by_instrument：每種儀器各存一份
        this.thrByInstLoaded = false;
        this.thrActive = null;           // 雲端 settings/thresholds：目前使用中的閾值（後端相機觸發濃度讀這裡）
        this.thrActiveLoaded = false;
        this._lastPersistKey = null;     // 避免同一組值重複寫入雲端
        this.isRecording = false;
        this.captureBlockedByLastStatus = true; // wait for initial status before enabling capture
        this.chart = null; 
        this.sortedHistoryData = []; 
        this.chartTitleTextEl = null; 
        
        this.isPanning = false;
        this.lastPanX = 0;

        this.isPlaying = false;
        this.playbackInterval = null;
        this.isLiveMode = true; 

        this.eventsById = {};
        this.eventsByTime = {};
        this.currentEditEventId = null;
        this.targetLat = null;
        this.targetLon = null;
        this.targetTime = null;

        this.initDOM();
        if (isSwitching()) {
            this.setInterfaceMode('switching', "專案切換中... (約 1 分鐘)", "gray", "offline");
        } else {
            this.setInterfaceMode('offline', "未連接 Controller", "gray", "offline");
        }
        this.bindEvents();
        this.startClock();
        this.initChart();
    }

    cacheEvent(id, data) {
        this.eventsById[id] = data;
        this.eventsByTime[data.timestamp] = { id, ...data };
    }

    initDOM() {
        this.els = {
            controlBar: document.getElementById('bottom-control-bar'),
            time: document.getElementById('time'),
            path: document.getElementById('currentPath'),
            coords: document.getElementById('coords'),
            
            conc: document.getElementById('concentration'),
            
            statusDot: document.getElementById('status-dot'),
            statusText: document.getElementById('connection-text'),
            thresholdTitle: document.getElementById('threshold-title-text'),
            autoCenter: document.getElementById('autoCenter'),
            modal: document.getElementById('settings-modal'),
            btnOpenSettings: document.getElementById('btn-open-settings'),
            btnCloseModal: document.getElementById('btn-close-modal'),
            btnSaveBackend: document.getElementById('btn-save-backend'),
            backendInputs: {
                project: document.getElementById('set-project-id'),
                gps_ip: document.getElementById('set-gps-ip'),
                gps_port: document.getElementById('set-gps-port'),
                conc_instrument: document.getElementById('set-conc-instrument'),
                conc_serial: document.getElementById('set-conc-serial'),
                conc_ip: document.getElementById('set-conc-ip'),
                conc_port: document.getElementById('set-conc-port'),
                time_delay: document.getElementById('set-time-delay'),
                camera_index: document.getElementById('set-camera-index')
            },
            btnPreviewCamera: document.getElementById('btn-preview-camera'),
            btnStart: document.getElementById('btn-start'),
            btnUpload: document.getElementById('btn-upload'),
            btnDownload: document.getElementById('btn-download'),
            inputs: { a: document.getElementById('val-a'), b: document.getElementById('val-b'), c: document.getElementById('val-c') },
            displays: { a: document.getElementById('disp-a'), b: document.getElementById('disp-b'), c: document.getElementById('disp-c') },
            msgBox: document.getElementById('msg-box'),
            mainPanel: document.getElementById('main-panel'),
            toggleBtn: document.getElementById('panel-toggle-btn'),
            radiusSlider: document.getElementById('radius-slider'),
            radiusValue: document.getElementById('radius-value'),

            eventModal: document.getElementById('event-modal'),
            btnCloseEventModal: document.getElementById('btn-close-event-modal'),
            eventNote: document.getElementById('event-note'),
            eventPhoto: document.getElementById('event-photo'),
            eventPhotoPreviewContainer: document.getElementById('event-photo-preview-container'), 
            btnSaveEvent: document.getElementById('btn-save-event'),

            lightboxModal: document.getElementById('lightbox-modal'),
            lightboxImg: document.getElementById('lightbox-img'),
            btnCloseLightbox: document.getElementById('btn-close-lightbox'),

            // 🔥 新增風標相關的 DOM 元素
            windPanel: document.getElementById('wind-compass-panel'),
            windIconBtn: document.getElementById('wind-icon-btn'),
            windArrow: document.getElementById('wind-arrow'),
            windObsTime: document.getElementById('wind-obs-time'),
            windStationSpeed: document.getElementById('wind-station-speed'),
            windTempHumd: document.getElementById('wind-temp-humd'), 
            windUpdateTime: document.getElementById('wind-update-time'),
            windToggleBtn: document.getElementById('wind-toggle-btn')
        };
        
        this.eventImagesBase64 = []; 

        this.els.path.innerText = Config.dbRootPath;
        // Independent, persistent warnings; keep the sensor status dot/text unchanged.
        const makeWarning = () => {
            const el = document.createElement('div');
            el.setAttribute('role', 'status');
            el.style.cssText = 'display:none;padding:8px 12px;background:#fff4d6;color:#8a5200;font-size:12px;line-height:1.5;max-width:325px;overflow-wrap:anywhere;border-bottom:1px solid #e8c78b;';
            this.els.mainPanel.insertBefore(el, document.getElementById('panel-content'));
            return el;
        };
        this.els.backupWarning = makeWarning();
        this.els.unitWarning = makeWarning();

        const oldHint = document.querySelector('.threshold-section .section-header small');
        if (oldHint) oldHint.style.display = 'none';

        if (this.els.thresholdTitle) {
            const unitText = Config.concUnit ? ` (${escapeHtml(Config.concUnit)})` : "";
            this.els.thresholdTitle.innerHTML = 
                `濃度閾值設定${unitText} <span style="font-size: 11px; color: #999; font-weight: normal;">(Enter 儲存)</span>`;
        }

        this.updateThresholdDisplay();
        this.els.inputs.a.value = this.thresholds.a;
        this.els.inputs.b.value = this.thresholds.b;
        this.els.inputs.c.value = this.thresholds.c;
        if (this.els.autoCenter) this.els.autoCenter.checked = true;
        this.injectChartUI();

        if (this.els.radiusSlider && this.els.radiusValue) {
            this.els.radiusSlider.value = this.mapManager.pointRadius;
            this.els.radiusValue.innerText = this.mapManager.pointRadius;
        }

        if (window.innerWidth <= 768 && this.els.mainPanel) {
            this.els.mainPanel.classList.add('collapsed');
        }

        if (window.innerWidth <= 768 && this.els.windPanel) {
            this.els.windPanel.classList.add('is-collapsed');
        }
    }

    // 根據下拉選單(instrument)切換顯示/隱藏
    toggleInstrumentFields() {
        if (!this.els.backendInputs.conc_instrument) return;
        const inst = this.els.backendInputs.conc_instrument.value;
        const pidFields = document.querySelectorAll('.pid-field');
        const tsiFields = document.querySelectorAll('.tsi-field');
        
        if (inst === 'PID') {
            pidFields.forEach(el => el.classList.remove('hidden'));
            tsiFields.forEach(el => el.classList.add('hidden'));
        } else {
            pidFields.forEach(el => el.classList.add('hidden'));
            tsiFields.forEach(el => el.classList.remove('hidden'));
        }
    }

    injectChartUI() {
        const thresholdSection = document.querySelector('.threshold-section');
        if (!thresholdSection) return;

        const container = document.createElement('div');
        container.style.marginBottom = '12px'; 
        container.style.paddingBottom = '12px';
        container.style.borderBottom = '1px solid #eee'; 
        
        const headerDiv = document.createElement('div');
        headerDiv.className = 'section-header'; 
        headerDiv.style.display = 'flex';
        headerDiv.style.alignItems = 'center';
        
        const titleContainer = document.createElement('div');
        const titleSpan = document.createElement('span');
        titleSpan.innerText = "歷史濃度趨勢"; 
        this.chartTitleTextEl = titleSpan;
        titleContainer.appendChild(titleSpan);

        const noteSpan = document.createElement('span');
        noteSpan.innerText = " (點選跳轉)";
        noteSpan.style.fontSize = "11px";
        noteSpan.style.color = "#999";
        noteSpan.style.fontWeight = "normal";
        if (window.innerWidth > 768) noteSpan.title = '點選圖上的點：跳到地圖位置\n拖曳：框選縮放　滾輪：縮放\nShift + 拖曳（或滑鼠中鍵、Ctrl + 拖曳）：平移圖表';
        titleContainer.appendChild(noteSpan);

        headerDiv.appendChild(titleContainer);

        const resetBtn = document.createElement('button');
        resetBtn.className = "btn-icon"; 
        resetBtn.style.marginLeft = "auto"; 
        resetBtn.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="icon-svg">
                <path d="M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/>
            </svg>
            重置縮放比例
        `;
        resetBtn.onclick = () => {
            if (this.chart) this.chart.resetZoom();
        };
        headerDiv.appendChild(resetBtn);

        container.appendChild(headerDiv);

        const maxRowDiv = document.createElement('div');
        maxRowDiv.style.display = 'flex';
        maxRowDiv.style.alignItems = 'center';
        maxRowDiv.style.marginTop = '-4px'; 
        maxRowDiv.style.marginBottom = '8px'; 
        
        const maxSpan = document.createElement('span');
        maxSpan.id = 'conc-max';
        maxSpan.style.fontSize = '12px';
        maxSpan.style.color = '#333';
        maxSpan.style.fontWeight = 'bold'; 
        maxSpan.style.display = 'none';
        
        maxRowDiv.appendChild(maxSpan);
        container.appendChild(maxRowDiv);
        
        const canvasWrapper = document.createElement('div');
        canvasWrapper.style.position = 'relative';
        canvasWrapper.style.height = '150px'; 
        canvasWrapper.style.width = '100%';
        const canvas = document.createElement('canvas');
        canvas.id = 'concChart';
        canvasWrapper.appendChild(canvas);
        container.appendChild(canvasWrapper);

        const playbackControls = document.createElement('div');
        playbackControls.style.display = 'flex';
        playbackControls.style.alignItems = 'center';
        playbackControls.style.marginTop = '8px';
        playbackControls.style.gap = '8px';

        const playBtn = document.createElement('button');
        playBtn.id = 'btn-playback-toggle';
        playBtn.className = 'btn-icon';
        playBtn.style.minWidth = '30px';
        playBtn.style.justifyContent = 'center';
        playBtn.innerHTML = '▶'; 
        
        const slider = document.createElement('input');
        slider.type = 'range';
        slider.id = 'playback-slider';
        slider.style.flex = '1';
        slider.min = 0;
        slider.value = 0;
        slider.step = 1;
        slider.style.cursor = 'pointer';
        slider.style.height = '4px';

        const timeLabel = document.createElement('span');
        timeLabel.id = 'playback-time';
        timeLabel.style.fontSize = '12px';
        timeLabel.style.fontFamily = 'monospace';
        timeLabel.style.color = '#555';
        timeLabel.style.minWidth = '50px';
        timeLabel.style.textAlign = 'right';
        timeLabel.innerText = '-00:00';

        playbackControls.appendChild(playBtn);
        playbackControls.appendChild(slider);
        playbackControls.appendChild(timeLabel);
        
        container.appendChild(playbackControls);

        thresholdSection.insertBefore(container, thresholdSection.firstChild);
        
        this.chartCanvas = canvas;
        this.els.playbackPanel = playbackControls; 
        this.els.concMax = maxSpan; 

        this.bindPlaybackEvents(playBtn, slider, timeLabel);
    }

    bindPlaybackEvents(btn, slider, label) {
        this.els.playbackBtn = btn;
        this.els.playbackSlider = slider;
        this.els.playbackLabel = label;

        slider.addEventListener('input', (e) => {
            const idx = parseInt(e.target.value);
            this.isLiveMode = (idx >= parseInt(slider.max)); 
            this.renderPlaybackFrame(idx);
        });

        btn.addEventListener('click', () => {
            if (this.isPlaying) {
                this.stopPlayback();
            } else {
                this.startPlayback();
            }
        });
    }

    startPlayback() {
        if (!this.sortedHistoryData || this.sortedHistoryData.length === 0) return;
        
        this.isPlaying = true;
        this.mapManager.timeOrder = true;
        this.els.playbackBtn.title = "逐筆快速回放（每 0.1 秒一筆，非原始時間比例）";
        this.els.playbackBtn.innerHTML = '❚❚'; 
        this.isLiveMode = false;

        if (parseInt(this.els.playbackSlider.value) >= parseInt(this.els.playbackSlider.max)) {
            this.els.playbackSlider.value = 0;
        }

        this.playbackInterval = setInterval(() => {
            let current = parseInt(this.els.playbackSlider.value);
            let max = parseInt(this.els.playbackSlider.max);
            
            if (current < max) {
                current++;
                this.els.playbackSlider.value = current;
                this.renderPlaybackFrame(current);
            } else {
                this.isLiveMode = true;
                this.stopPlayback(); 
            }
        }, 100); 
    }

    stopPlayback() {
        this.isPlaying = false;
        this.els.playbackBtn.innerHTML = '▶';
        if (this.playbackInterval) {
            clearInterval(this.playbackInterval);
            this.playbackInterval = null;
        }
        this.mapManager.timeOrder = this.currentMode === "recording" || !this.isLiveMode;
        this.mapManager.requestSort();
    }

    renderPlaybackFrame(index) {
        if (!this.sortedHistoryData || !this.sortedHistoryData[index]) return;

        const record = this.sortedHistoryData[index];
        const lastRecord = this.sortedHistoryData[this.sortedHistoryData.length - 1];

        if (this.els.playbackLabel) {
            // YYYY-MM-DD HH:MM:SS（也容許 ISO 的 T、Excel 無秒數）轉成毫秒；無法解析時回傳 NaN
            const parseTime = (t) => new Date(String(t).trim().replace('T', ' ').replace(/-/g, '/')).getTime();
            const currentMs = parseTime(record.timestamp);
            const endMs = parseTime(lastRecord.timestamp);
            if (isNaN(currentMs) || isNaN(endMs)) {
                // 時間格式無法解析（例如上傳的 CSV 時間欄位異常）：倒數顯示 --:--，
                // 地圖、風速、圖表照常更新，不要因為這一格而中斷整個回放畫面
                this.els.playbackLabel.innerText = '--:--';
            } else {
                const diffSec = Math.max(0, Math.floor((endMs - currentMs) / 1000));
                const mm = Math.floor(diffSec / 60).toString().padStart(2, '0');
                const ss = (diffSec % 60).toString().padStart(2, '0');
                this.els.playbackLabel.innerText = `快速回放 -${mm}:${ss}`;
            }
        }
        this.mapManager.updateVisibleHistory(record.timestamp);
        
        this.mapManager.timeOrder = this.currentMode === "recording" || this.isPlaying || !this.isLiveMode;
        this.mapManager.requestSort();
        this.mapManager.updateCurrentPosition(record.lat, record.lon, this.els.autoCenter.checked);
        this.updateRealtimeData(record);

        this.updateWindCompass(record);

        if (this.chart) {
            const slicedData = this.sortedHistoryData.slice(0, index + 1);
            const values = slicedData.map(d => (Number.isFinite(d.conc) && d.status !== 'Conc Lost' && d.status !== 'All Lost') ? d.conc : null);
            
            let currentMax = -Infinity;
            let currentMaxUnit = Config.concUnit || "";
            for (let i = 0; i < slicedData.length; i++) {
                let d = slicedData[i];
                if (Number.isFinite(d.conc) && d.status !== 'Conc Lost' && d.status !== 'All Lost') {
                    if (d.conc > currentMax) {
                        currentMax = d.conc;
                        if (d.conc_unit) currentMaxUnit = d.conc_unit; // 記錄最大值當下的單位
                    } else if (currentMax === 0 && d.conc_unit) {
                        currentMaxUnit = d.conc_unit; // 若最大值還是0，先隨便備份一個有效單位
                    }
                }
            }

            if (this.els.concMax) {
                this.els.concMax.innerText = Number.isFinite(currentMax) ? `Max: ${currentMax} ${currentMaxUnit}` : "";
                this.els.concMax.style.display = Number.isFinite(currentMax) ? "block" : "none";
            }

            this.chart.data.labels = slicedData.map(d => d.timestamp.split(' ')[1]);
            this.chart.data.datasets[0].data = values;
            this.chart.update('none'); 
        }
    }

    initChart() {
        if (!this.chartCanvas) return;
        const ctx = this.chartCanvas.getContext('2d');
        const getColor = (val) => this.getColor(val);

        const isMobile = window.innerWidth <= 768;

        this.chart = new Chart(ctx, {
            type: 'line',
            data: {
                labels: [],
                datasets: [{
                    label: '濃度',
                    data: [],
                    showLine: false,
                    borderWidth: 2,
                    tension: 0.3,
                    fill: false,
                    segment: {
                        borderColor: ctx => getColor(this.sortedHistoryData[ctx.p0DataIndex]?.conc)
                    },
                    pointRadius: 3,
                    pointHitRadius: 25, 
                    pointHoverRadius: 8,
                    pointBorderColor: '#fff',
                    pointBorderWidth: 0,
                    pointBackgroundColor: (context) => {
                        const val = context.dataset.data[context.dataIndex];
                        return getColor(val);
                    }
                }]
            },
            options: {
                animation: false,
                responsive: true, 
                maintainAspectRatio: false, 
                scales: { 
                    x: { display: true, ticks: { display: true, autoSkip: true, maxTicksLimit: 6, minRotation: 25, maxRotation: 45 } }, 
                    y: { beginAtZero: true } 
                },
                interaction: { mode: 'nearest', axis: 'x', intersect: false }, 
                plugins: {
                    legend: { display: false },
                    zoom: { 
                        pan: {
                            enabled: true,
                            mode: 'x',
                            threshold: 10,
                            modifierKey: isMobile ? null : 'ctrl', 
                        },
                        zoom: { 
                            wheel: { enabled: true },
                            pinch: { enabled: true }, 
                            drag: {
                                enabled: !isMobile, 
                                backgroundColor: 'rgba(54, 162, 235, 0.3)',
                                borderColor: 'rgba(54, 162, 235, 1)',
                                borderWidth: 1,
                                mode: 'x',
                            },
                            mode: 'x', 
                        } 
                    }
                },
                onClick: (e, elements) => {
                    if (this.suppressChartClick || (e.native && e.native.shiftKey && !isMobile)) return;
                    if (elements.length > 0) {
                        const index = elements[0].index;
                        const record = this.sortedHistoryData[index];
                        if (record && record.lat) this.mapManager.focusOnPoint(record);
                    }
                }
            }
        });

        // ===== 平移圖表 =====
        // 方式一：滑鼠中鍵拖曳（原本就有）
        // 方式二：Shift + 左鍵拖曳（新增；筆電觸控板沒有中鍵）
        // 另外，縮放外掛本身已內建「Ctrl + 左鍵」拖曳平移；單純左鍵拖曳仍是框選縮放。
        this.panButton = null;
        this.panMoved = false;
        this.suppressChartClick = false;

        const startPan = (e) => {
            this.isPanning = true;
            this.panButton = e.button;
            this.panMoved = false;
            this.lastPanX = e.clientX;
            this.chartCanvas.style.cursor = 'grabbing';
        };

        this.chartCanvas.addEventListener('mousedown', (e) => {
            if (e.button === 1) {
                e.preventDefault();
                startPan(e);
            }
        });

        // Shift + 左鍵：在外層以 capture 階段先攔截，避免外掛同時啟動「框選縮放」。
        // 窄螢幕/手機模式外掛本身就能直接拖曳平移（不需要輔助鍵），這裡不重複處理；
        // 同時按著 Ctrl 時交給外掛內建的平移處理。
        const shiftPanHost = this.chartCanvas.parentElement || this.chartCanvas;
        const onShiftLeftDown = (e) => {
            if (isMobile || e.button !== 0 || !e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
            e.stopPropagation();
            if (e.type === 'mousedown') {
                e.preventDefault();      // 避免 Shift + 拖曳選取到文字
                startPan(e);
            }
        };
        shiftPanHost.addEventListener('pointerdown', onShiftLeftDown, true);
        shiftPanHost.addEventListener('mousedown', onShiftLeftDown, true);

        this.chartCanvas.addEventListener('mousemove', (e) => {
            if (this.isPanning && this.chart) {
                const deltaX = e.clientX - this.lastPanX;
                if (deltaX !== 0) this.panMoved = true;
                this.chart.pan({x: deltaX}, undefined, 'default');
                this.lastPanX = e.clientX;
            }
        });

        const stopPanning = (e) => {
            if (this.isPanning && e.button === this.panButton) {
                this.isPanning = false;
                this.panButton = null;
                this.chartCanvas.style.cursor = 'default';
                if (this.panMoved) {
                    // 拖曳結束時瀏覽器仍會送出 click，避免被當成「點選跳轉」
                    this.suppressChartClick = true;
                    setTimeout(() => { this.suppressChartClick = false; }, 0);
                }
            }
        };

        window.addEventListener('mouseup', stopPanning);
    }
    updateChart(historyData) {
        if (this.isPlaying) return;

        if (!this.chart || !historyData) return;
        
        const rawSorted = Object.values(historyData)
            .filter(d => d && d.status !== 'Unmatched')
            .sort(byTime);
        this.sortedHistoryData = rawSorted;

        const allValues = this.sortedHistoryData.map(d => (Number.isFinite(d.conc) && d.status !== 'Conc Lost' && d.status !== 'All Lost') ? d.conc : null);
        
        if (this.els.playbackSlider) {
            this.els.playbackSlider.max = Math.max(0,this.sortedHistoryData.length - 1);
            if (this.isLiveMode) {
                this.els.playbackSlider.value = Math.max(0,this.sortedHistoryData.length - 1);
                if (this.els.playbackLabel) {
                    this.els.playbackLabel.innerText = "-00:00";
                }
            }
        }

        let globalMax = -Infinity;
        let globalMaxUnit = Config.concUnit || ""; 
        for (let i = 0; i < this.sortedHistoryData.length; i++) {
            let d = this.sortedHistoryData[i];
            if (Number.isFinite(d.conc) && d.status !== 'Conc Lost' && d.status !== 'All Lost') {
                if (d.conc > globalMax) {
                    globalMax = d.conc;
                    if (d.conc_unit) globalMaxUnit = d.conc_unit; 
                } else if (globalMax === 0 && d.conc_unit) {
                    globalMaxUnit = d.conc_unit; 
                }
            }
        }
        
        this.chart.options.scales.y.suggestedMax = (globalMax > 0) ? globalMax * 1.05 : 10;
        delete this.chart.options.scales.y.max;
        delete this.chart.options.scales.y.min;
        this.chart.options.scales.y.suggestedMin = 0;

        if (this.els.concMax) {
            if (Number.isFinite(globalMax)) {
                this.els.concMax.innerText = `Max: ${globalMax} ${globalMaxUnit}`;
                this.els.concMax.style.display = "block";
            } else {
                this.els.concMax.style.display = "none";
            }
        }

        if (this.isLiveMode) {
            this.chart.data.labels = this.sortedHistoryData.map(d => d.timestamp.split(' ')[1]); 
            this.chart.data.datasets[0].data = allValues;
            this.chart.update('none');
            
            if (this.sortedHistoryData.length > 0) {
                const lastRecord = this.sortedHistoryData[this.sortedHistoryData.length - 1];
                this.mapManager.updateVisibleHistory(lastRecord.timestamp);

                if (this.currentMode !== 'recording') {
                    this.mapManager.updateCurrentPosition(lastRecord.lat,lastRecord.lon,this.els.autoCenter.checked);
                }
                
                if (this.currentMode !== 'recording') this.updateWindCompass(lastRecord);
                else if (lastRecord.status === 'GPS Lost' && this.liveSensorState === 'gps_lost' && this.isFreshMeasurement(lastRecord)) {
                    this.lastMeasurementReceived=Date.now(); this.updateRealtimeData(lastRecord); this.updateWindCompass(lastRecord);
                }

            }
        }
    }

    // 🔥 負責處理風標邏輯的方法
    updateWindCompass(data) {
        if (this.els.windPanel) {
            this.els.windPanel.classList.remove('hidden');
        }
        
        const has = (v) => v !== undefined && v !== null;
        const hasAnyWind = !!data && (has(data.wind_speed) || has(data.wind_dir) || has(data.temperature) || has(data.humidity));
        if (!data || Object.keys(data).length === 0 || data.status === 'Connecting' || !hasAnyWind) {
            if (this.els.windStationSpeed) {
                this.els.windStationSpeed.innerText = `測站：未知 ； 風速：-- m/s`;
            }
            if (this.els.windTempHumd) {
                this.els.windTempHumd.innerText = `溫度：-- °C ； 濕度：-- %`; 
            }
            if (this.els.windObsTime) {
                this.els.windObsTime.innerText = `觀測時間：--:--:--`;
            }
            if (this.els.windUpdateTime) {
                this.els.windUpdateTime.innerText = `配對紀錄時間 --:--`;
            }
            // 箭頭歸零，並降低透明度表示當前無有效資料
            if (this.els.windArrow) {
                this.els.windArrow.style.transform = `rotate(0deg)`;
                this.els.windArrow.style.opacity = '0.3'; 
            }
            return; // 提早結束，不執行下方有資料的渲染邏輯
        }

        if (this.els.windArrow) {
            this.els.windArrow.style.opacity = has(data.wind_dir) ? '1' : '0.3';
        }

        const stationName = data.station_name || "未知";
        const windSpeed = has(data.wind_speed) ? data.wind_speed : "--";
        const temp = data.temperature !== undefined && data.temperature !== null ? data.temperature : "--";
        const humd = data.humidity !== undefined && data.humidity !== null ? data.humidity : "--";
        
        if (this.els.windStationSpeed) {
            this.els.windStationSpeed.innerText = `測站: ${stationName}； 風速: ${windSpeed} m/s`;
        }

        if (this.els.windTempHumd) {
            this.els.windTempHumd.innerText = `溫度：${temp} °C ； 濕度：${humd} %`; // 新增數值寫入
        }
        
        // 【觀測時間】：對應 WindReader 抓到的氣象站觀測時間 (data.wind_time)
        let formatObsTime = "--:--:--";
        if (data.wind_time) {
            // 把 T 換成空白，並切掉 +08:00 的時區尾巴
            formatObsTime = data.wind_time.replace('T', ' ').split('+')[0];
        }
        if (this.els.windObsTime) {
            this.els.windObsTime.innerText = `觀測時間：${formatObsTime}`;
        }

        // 【更新於】：對應戳 API 的當下時間（即系統處理這筆 GPS 的 timestamp）
        let updateTime = "--:--";
        if (data.timestamp) {
            const timeMatch = data.timestamp.match(/\d{2}:\d{2}/);
            if (timeMatch) updateTime = timeMatch[0];
        }
        if (this.els.windUpdateTime) {
            this.els.windUpdateTime.innerText = `配對紀錄時間 ${updateTime}`;
        }

        // 更新風標箭頭旋轉角度
        const rotationDegree = has(data.wind_dir) ? data.wind_dir + 180 : 0;
        this.els.windArrow.style.transform = `rotate(${rotationDegree}deg)`;
    }

    setWarning(el, message) {
        if (!el) return;
        el.textContent = message || '';
        el.style.display = message ? 'block' : 'none';
    }

    syncHistoryUnit(history, locked) {
        const firstOrRecovery = !this.historyUnitReady || this.historyUnitError;
        this.historyUnitReady = true;
        let next;
        try {
            next = historyMeasurementUnit(history, locked);
        } catch (err) {
            this.historyUnitError = true;
            this.setWarning(this.els.unitWarning, `濃度圖表及點位暫停顯示：${err.message}`);
            return false;
        }
        const changed = next !== this.historyUnit;
        this.historyUnit = next;
        this.historyUnitError = false;
        this.setWarning(this.els.unitWarning, '');
        // Do not re-apply defaults on every live sample (preserve local thresholds).
        if (firstOrRecovery || changed) this.applyMeasurementUnit();
        return true;
    }

    applyMeasurementUnit() {
        if (!this.historyUnitReady || this.historyUnitError) return;
        const inst = instrumentForUnit(this.historyUnit) || this.configInstrument || 'PID';
        if (Config.concInstrument !== inst || Config.concUnit !== UNIT_BY_INSTRUMENT[inst]) {
            Config.concInstrument = inst;
            Config.concUnit = UNIT_BY_INSTRUMENT[inst];
            this.thresholds = { ...Config.DEFAULT_THRESHOLDS[inst] };
            this._lastPersistKey = null;
            for (const key of ['a','b','c']) this.els.inputs[key].value = this.thresholds[key];
            this.updateThresholdDisplay();
            this.mapManager.refreshColors(this.getColor.bind(this));
        }
        if (this.els.thresholdTitle) {
            const hint = Config.userRole === 'admin' ? '(Enter 儲存)' : '(本地端預覽)';
            this.els.thresholdTitle.textContent = `濃度閾值設定 (${Config.concUnit}) ${hint}`;
        }
        this.resolveThresholds();
    }

    syncConfigFromBackend(data) {
        this.configLoaded = true;
        if (!data) {
            this.configSynced = false;
            this.configInstrument = null;
            this.applyMeasurementUnit();
            return;
        }
        Config.gpsIp = data.gps_ip || ""; 
        Config.gpsPort = data.gps_port || ""; 

        this.configInstrument = UNIT_BY_INSTRUMENT[data.conc_instrument] ? data.conc_instrument : instrumentForUnit(normalizeMeasurementUnit(data.conc_unit));
        Config.concSerial = data.conc_serial || "";
        Config.concIp = data.conc_ip || "";
        Config.concPort = data.conc_port || "";
        this.configSynced = true;
        this.applyMeasurementUnit();

        Config.timeDelay = data.time_delay !== undefined ? data.time_delay : 0; 

        Config.cameraEnabled = data.camera_enabled !== undefined ? data.camera_enabled : false;
        Config.cameraIndex = data.camera_index !== undefined ? data.camera_index : 0;

        if (!this.els.modal.classList.contains('hidden')) this.fillSettingsInputs();
    }

    // ===== 閾值：每種儀器各存一份 =====
    // settings/thresholds_by_instrument/{PID|TSI}：各儀器自己的閾值，沒設定過就用該儀器的預設值
    // settings/thresholds：目前儀器正在使用的閾值（鏡像；後端的相機觸發濃度讀這裡）
    syncThresholdsFromBackend(data) {            // 對應 settings/thresholds
        this.thrActive = data || null;
        this.thrActiveLoaded = true;
        this.resolveThresholds();
    }

    syncThresholdsByInstrument(data) {           // 對應 settings/thresholds_by_instrument
        this.thrByInst = data || null;
        this.thrByInstLoaded = true;
        this.resolveThresholds();
    }

    normalizeThresholds(t) {
        if (!t) return null;
        const v = { a: parseFloat(t.a), b: parseFloat(t.b), c: parseFloat(t.c) };
        return (isFinite(v.a) && isFinite(v.b) && isFinite(v.c)) ? v : null;
    }

    // 決定目前儀器要用的閾值（設定、兩個雲端節點都收到後才會執行）：
    //   1) 這個儀器設定過 -> 用它自己的
    //   2) 專案還沒有分儀器儲存（舊資料）-> 沿用舊的單一閾值；
    //      但 TSI 若正好是舊版自動存入的 200/500/800，視為沒設定過
    //   3) 其他 -> 該儀器的預設值
    resolveThresholds() {
        if (!this.historyUnitReady || this.historyUnitError || !this.configLoaded ||
            !(this.historyUnit || this.configSynced) || !this.thrByInstLoaded || !this.thrActiveLoaded) return;
        const inst = Config.concInstrument;
        const def = Config.DEFAULT_THRESHOLDS[inst] || Config.DEFAULT_THRESHOLDS.PID;
        const saved = this.thrByInst ? this.normalizeThresholds(this.thrByInst[inst]) : null;
        const active = this.normalizeThresholds(this.thrActive);

        let vals, source;
        if (saved) {
            vals = saved; source = 'saved';
        } else {
            // A legacy active threshold is only trustworthy when its instrument is known.
            const legacy = this.thrByInst || this.configInstrument !== inst ? null : active;
            const oldAutoDefault = legacy && legacy.a === 200 && legacy.b === 500 && legacy.c === 800;
            if (legacy && !(inst === 'TSI' && oldAutoDefault)) { vals = legacy; source = 'legacy'; }
            else { vals = { a: def.a, b: def.b, c: def.c }; source = 'default'; }
        }

        this.thresholds = vals;
        const els = this.els.inputs;
        if (document.activeElement !== els.a && document.activeElement !== els.b && document.activeElement !== els.c) {
            els.a.value = vals.a;
            els.b.value = vals.b;
            els.c.value = vals.c;
        }
        this.updateThresholdDisplay();
        this.mapManager.refreshColors(this.getColor.bind(this));
        if (this.chart) this.chart.update('none');

        // 只有管理員會寫回雲端（觀看者只在本地顯示）
        if (Config.userRole !== 'admin') return;
        const mirrorOk = !!active && active.a === vals.a && active.b === vals.b && active.c === vals.c;
        const needSave = source !== 'saved';
        if (mirrorOk && !needSave) return;
        const key = `${inst}|${vals.a}|${vals.b}|${vals.c}|${needSave}`;
        if (this._lastPersistKey === key) return;
        this._lastPersistKey = key;
        const updates = { thresholds: vals };
        if (needSave) updates[`thresholds_by_instrument/${inst}`] = vals;
        update(ref(this.db, `${Config.dbRootPath}/settings`), updates)
            .catch(() => { this._lastPersistKey = null; });
    }
    updateThresholdDisplay() { this.els.displays.a.innerText = this.thresholds.a; this.els.displays.b.innerText = this.thresholds.b; this.els.displays.c.innerText = this.thresholds.c; }
    
    fillSettingsInputs() { 
        this.els.backendInputs.project.value = Config.dbRootPath; 
        this.els.backendInputs.gps_ip.value = Config.gpsIp; 
        this.els.backendInputs.gps_port.value = Config.gpsPort;

        if (this.els.backendInputs.conc_instrument) {
            this.els.backendInputs.conc_instrument.value = Config.concInstrument; 
            this.toggleInstrumentFields(); // 確保每次打開時，顯示的是正確儀器的欄位
        }

        if (this.els.backendInputs.conc_ip) this.els.backendInputs.conc_ip.value = Config.concIp;
        if (this.els.backendInputs.conc_port) this.els.backendInputs.conc_port.value = Config.concPort;
        if (this.els.backendInputs.time_delay) this.els.backendInputs.time_delay.value = Config.timeDelay;
        
        if (this.els.backendInputs.camera_index) {
            if (Config.cameraEnabled) {
                this.els.backendInputs.camera_index.value = Config.cameraIndex.toString();
                if (this.els.btnPreviewCamera) this.els.btnPreviewCamera.disabled = false; 
            } else {
                this.els.backendInputs.camera_index.value = "none";
                if (this.els.btnPreviewCamera) this.els.btnPreviewCamera.disabled = true;  
            }
        }

        if (this.els.backendInputs.conc_serial) {
            let exists = false;
            for (let i = 0; i < this.els.backendInputs.conc_serial.options.length; i++) {
                if (this.els.backendInputs.conc_serial.options[i].value === Config.concSerial) {
                    exists = true; 
                    break;
                }
            }
            if (exists) {
                this.els.backendInputs.conc_serial.value = Config.concSerial;
            }
            else {
                this.els.backendInputs.conc_serial.selectedIndex = 0;
            }
        }
    }

    toggleCameraFields() {
        if (!this.els.backendInputs.camera_enabled) return;
        const isEnabled = this.els.backendInputs.camera_enabled.checked;
        const fields = document.querySelectorAll('.camera-fields');
        fields.forEach(el => {
            if (isEnabled) el.classList.remove('hidden');
            else el.classList.add('hidden');
        });
    }

    renderPreviewContainer() {
        this.els.eventPhotoPreviewContainer.innerHTML = '';
        this.eventImagesBase64.forEach((b64, index) => {
            const wrapper = document.createElement('div');
            wrapper.style.position = 'relative';
            wrapper.style.width = '65px';
            wrapper.style.height = '65px';
            
            const img = document.createElement('img');
            img.src = b64;
            img.style.width = '100%';
            img.style.height = '100%';
            img.style.objectFit = 'cover';
            img.style.borderRadius = '4px';
            img.style.cursor = 'pointer';
            img.onclick = () => {
                document.dispatchEvent(new CustomEvent('open-lightbox', {detail: b64}));
            };

            const delBtn = document.createElement('div');
            delBtn.innerHTML = '×';
            delBtn.style.position = 'absolute';
            delBtn.style.top = '-5px';
            delBtn.style.right = '-5px';
            delBtn.style.background = 'red';
            delBtn.style.color = 'white';
            delBtn.style.borderRadius = '50%';
            delBtn.style.width = '20px';
            delBtn.style.height = '20px';
            delBtn.style.textAlign = 'center';
            delBtn.style.lineHeight = '18px';
            delBtn.style.cursor = 'pointer';
            delBtn.style.fontSize = '16px';
            delBtn.style.fontWeight = 'bold';
            delBtn.onclick = () => {
                this.eventImagesBase64.splice(index, 1);
                this.renderPreviewContainer();
            };

            wrapper.appendChild(img);
            wrapper.appendChild(delBtn);
            this.els.eventPhotoPreviewContainer.appendChild(wrapper);
        });
    }

    // 註記（新增、編輯、刪除）只有管理員（role=admin）可以操作；其他人只能檢視
    canEditEvents() { return Config.userRole === 'admin'; }
    openModalForEdit(id, data) {
        if (!this.canEditEvents()) return;
        this.currentEditEventId = id;
        this.els.eventNote.value = data.note || '';
        
        this.eventImagesBase64 = (Array.isArray(data.images) ? data.images : (typeof data.image === "string" ? [data.image] : [])).filter(s=>typeof s === "string" && s.startsWith("data:image/"));
        this.renderPreviewContainer();
        
        this.els.eventPhoto.value = ''; 
        
        this.els.btnSaveEvent.disabled = false;
        this.els.btnSaveEvent.innerText = `儲存變更`;
        this.els.eventModal.classList.remove('hidden');
    }

    openModalForNew(timeLabel) {
        if (!this.canEditEvents()) return;
        this.currentEditEventId = null;
        this.els.eventNote.value = '';
        this.els.eventPhoto.value = '';
        this.eventImagesBase64 = [];
        this.renderPreviewContainer();
        this.els.btnSaveEvent.disabled = false;
        
        this.els.btnSaveEvent.innerText = `儲存註記`;
        this.els.eventModal.classList.remove('hidden');
    }

    bindEvents() {
        this.els.btnOpenSettings.addEventListener('click', () => { this.fillSettingsInputs(); this.els.modal.classList.remove('hidden'); });
        this.els.btnCloseModal.addEventListener('click', () => { 
            this.els.modal.classList.add('hidden'); 
            set(ref(this.db, `${Config.dbRootPath}/control/command`), "preview_stop");
        });
        if (this.els.backendInputs.conc_instrument) {
            this.els.backendInputs.conc_instrument.addEventListener('change', () => this.toggleInstrumentFields());
        }

        // 1. 監聽下拉選單：有選擇鏡頭時才顯示 📷 圖示
        if (this.els.backendInputs.camera_index) {
            this.els.backendInputs.camera_index.addEventListener('change', (e) => {
                if (e.target.value !== "none") {
                    if (this.els.btnPreviewCamera) this.els.btnPreviewCamera.disabled = false;
                } else {
                    if (this.els.btnPreviewCamera) this.els.btnPreviewCamera.disabled = true;
                    set(ref(this.db, `${Config.dbRootPath}/control/command`), "preview_stop");
                }
            });
        }
        
        // 2. 監聽 📷 圖示點擊：發送預覽指令給 Controller
        if (this.els.btnPreviewCamera) {
            this.els.btnPreviewCamera.addEventListener('click', (e) => {
                e.preventDefault();
                const cidxVal = this.els.backendInputs.camera_index.value;
                if (cidxVal !== "none") {
                    const previewCmd = `preview_${cidxVal}`;
                    set(ref(this.db, `${Config.dbRootPath}/control/command`), previewCmd);
                }
            });
        }

        this.els.btnSaveBackend.addEventListener('click', async () => {
            set(ref(this.db, `${Config.dbRootPath}/control/command`), "preview_stop");

            const updateData = {}; 

            const p = this.els.backendInputs.project.value.trim();
            if (p && !isValidProjectName(p)) {
                alert("專案名稱不可包含 . # $ [ ] / \\ 等字元");
                return;
            } 

            const gi = this.els.backendInputs.gps_ip.value.trim(); 
            const gp = this.els.backendInputs.gps_port.value.trim(); 
            
            const inst = this.els.backendInputs.conc_instrument ? this.els.backendInputs.conc_instrument.value : "TSI"; 
            updateData.conc_instrument = inst;
            const cs = this.els.backendInputs.conc_serial ? this.els.backendInputs.conc_serial.value : "";
            const ci = this.els.backendInputs.conc_ip ? this.els.backendInputs.conc_ip.value.trim() : "";
            const cp = this.els.backendInputs.conc_port ? this.els.backendInputs.conc_port.value : "";
            
            const td = this.els.backendInputs.time_delay ? this.els.backendInputs.time_delay.value.trim() : ""; 
            
            const cidxVal = this.els.backendInputs.camera_index ? this.els.backendInputs.camera_index.value : "none";
            // 如果不是 none，代表啟用
            const ce = (cidxVal !== "none");
            // 如果啟用，就轉為數字，否則預設給 1 即可
            const cidx = ce ? parseInt(cidxVal) : 1;

            if (p) updateData.project_name = p;

            if (gi) updateData.gps_ip = gi; 
            if (gp) updateData.gps_port = gp; 
            
            if (inst) updateData.conc_instrument = inst;
            if (cs) updateData.conc_serial = cs;
            if (ci) updateData.conc_ip = ci; 
            if (cp) updateData.conc_port = cp;
            
            if (td !== "") updateData.time_delay = parseFloat(td); 

            updateData.camera_enabled = ce;
            updateData.camera_index = cidx;
            
            if (Object.keys(updateData).length === 0) { alert("未輸入變更"); return; } 
            
            const btn = this.els.btnSaveBackend; 
            const originalText = btn.innerText; 
            btn.disabled = true; 
            const isProjectChanged = (updateData.project_name && updateData.project_name !== Config.dbRootPath); 
            
            try {
                await checkProjectMeasurementUnit(this.db, p || Config.dbRootPath, UNIT_BY_INSTRUMENT[inst]);
            } catch (err) {
                alert(`無法套用設定：${err.message}`);
                btn.disabled = false; btn.innerText = originalText;
                return;
            }
            if (isProjectChanged) { 
                btn.innerText = "切換中..."; 
                this.setInterfaceMode('switching', "切換中", "gray", "offline"); 
            } else { 
                btn.innerText = "更新中..."; 
            } 
            
            set(ref(this.db, `${Config.dbRootPath}/control/config_update`), updateData).then(() => { 
                if (isProjectChanged) { 
                    const url = new URL(window.location.href); 
                    url.searchParams.set('path', updateData.project_name); 
                    if (Config.userRole === 'admin') {
                        url.searchParams.set('role', 'admin');
                    }
                    localStorage.setItem('is_switching', String(Date.now())); 
                    window.location.href = url.toString(); 
                } else { 
                    btn.innerText = "已更新"; 
                    setTimeout(() => { 
                        this.els.modal.classList.add('hidden'); 
                        btn.disabled = false; 
                        btn.innerText = originalText; 
                    }, 800); 
                } 
            }).catch((err) => { 
                alert("更新失敗: " + err); 
                btn.disabled = false; 
                btn.innerText = originalText; 
                if (isProjectChanged) this.setInterfaceMode('idle', "更新失敗", "red", "timeout"); 
            }); 
        });
        
        Object.values(this.els.inputs).forEach(input => {
            input.addEventListener('blur', () => this.saveThresholdSettings());
            input.addEventListener('keydown', (e) => { 
                if (e.key === 'Enter') { 
                    input.blur(); 
                } 
            });
        });

        if (this.els.radiusSlider) {
            this.els.radiusSlider.addEventListener('input', (e) => {
                const val = parseInt(e.target.value);
                this.els.radiusValue.innerText = val;
                this.mapManager.setPointRadius(val);
            });
        }

        Object.values(this.els.backendInputs).forEach(input => {
            if (input) {
                input.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        input.blur();
                        this.els.btnSaveBackend.click(); 
                    }
                });
            }
        });

        const requireValidApiKey = (callback) => {
            if (Config.apiKey === "viewer_mode_dummy_key") {
                const newKey = prompt("執行此操作需要權限，請輸入有效的 Firebase API Key：");
                if (newKey) {
                    localStorage.setItem('saved_api_key', newKey);
                    alert("設定已儲存，將為您重新載入頁面以套用連線。");
                    location.reload();
                }
            } else {
                // 如果已經有真的 API Key，就直接執行原本的動作
                callback();
            }
        };

        this.els.btnStart.addEventListener('click', () => this.toggleRecordingCommand());
        this.els.btnUpload.addEventListener('click', () => requireValidApiKey(() => this.triggerUploadProcess()));
        this.els.btnDownload.addEventListener('click', () => requireValidApiKey(() => this.downloadHistoryAsCSV()));

        if (this.els.toggleBtn && this.els.mainPanel) {
            this.els.toggleBtn.addEventListener('click', () => {
                this.els.mainPanel.classList.toggle('collapsed');
                setTimeout(() => {
                    if (this.mapManager && this.mapManager.map) {
                        this.mapManager.map.invalidateSize();
                    }
                }, 300);
            });
        }

        document.addEventListener('edit-event-cmd', (e) => {
            if (!this.canEditEvents()) return;
            const timestamp = e.detail;
            const historyRecord = this.sortedHistoryData.find(d => d.timestamp === timestamp);
            
            if (historyRecord) {
                this.targetLat = historyRecord.lat;
                this.targetLon = historyRecord.lon;
                this.targetTime = historyRecord.timestamp;
            } else {
                this.targetTime = timestamp;
                this.targetLat = 0;
                this.targetLon = 0;
            }

            const existingEvent = this.eventsByTime[timestamp];
            if (existingEvent) {
                this.openModalForEdit(existingEvent.id, existingEvent);
            } else {
                this.openModalForNew(timestamp);
            }
        });

        document.addEventListener('delete-event-cmd', (e) => {
            if (!this.canEditEvents()) return;
            const timestamp = e.detail;
            const existingEvent = this.eventsByTime[timestamp];
            if (existingEvent && existingEvent.id) {
                if (confirm('確定要直接刪除這筆註記嗎？刪除後無法復原。')) {
                    this.mapManager.map.closePopup(); 
                    remove(ref(this.db, `${Config.dbRootPath}/events/${existingEvent.id}`))
                        .catch(err => alert('刪除失敗: ' + err.message));
                }
            }
        });

        document.addEventListener('open-lightbox', (e) => {
            this.els.lightboxImg.src = e.detail;
            this.els.lightboxModal.classList.remove('hidden');
            this.els.lightboxModal.style.display = 'flex'; 
        });

        this.els.btnCloseLightbox.addEventListener('click', () => {
            this.els.lightboxModal.classList.add('hidden');
            this.els.lightboxModal.style.display = 'none';
        });
        this.els.lightboxModal.addEventListener('click', (e) => {
            if (e.target === this.els.lightboxModal) {
                this.els.lightboxModal.classList.add('hidden');
                this.els.lightboxModal.style.display = 'none';
            }
        });

        this.els.btnCloseEventModal.addEventListener('click', () => {
            this.els.eventModal.classList.add('hidden');
        });

        this.els.eventPhoto.addEventListener('change', (e) => this.handleEventPhoto(e));
        this.els.btnSaveEvent.addEventListener('click', () => this.saveEventMarker());
    
        if (this.els.windToggleBtn && this.els.windPanel) {
            this.els.windToggleBtn.addEventListener('click', () => {
                this.els.windPanel.classList.toggle('is-collapsed');
            });
        }
        if (this.els.windIconBtn && this.els.windPanel) {
            this.els.windIconBtn.addEventListener('click', () => {
                this.els.windPanel.classList.toggle('is-collapsed');
            });
        }
    }

    async handleEventPhoto(e) {
        const files = e.target.files;
        if (!files || files.length === 0) return;
        
        const btn = this.els.btnSaveEvent;
        const originalText = btn.innerText;
        btn.disabled = true;
        btn.innerText = '照片處理中...';

        const processFile = (file) => new Promise((resolve, reject) => {
            if (!/^image\//i.test(file.type) || file.size > 10 * 1024 * 1024) {
                reject(new Error('請選擇 10 MB 以下的圖片')); return;
            }
            const reader = new FileReader();
            reader.onerror = reader.onabort = () => reject(new Error('照片讀取失敗'));
            reader.onload = (evt) => {
                const img = new Image();
                img.onerror = () => reject(new Error('圖片無法解碼'));
                img.onload = () => {
                    try {
                        if (!img.width || !img.height) throw new Error('圖片尺寸無效');
                        const scale = Math.min(1, 1280 / Math.max(img.width, img.height));
                        const canvas = document.createElement('canvas');
                        canvas.width = Math.max(1, Math.round(img.width * scale));
                        canvas.height = Math.max(1, Math.round(img.height * scale));
                        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
                        resolve(canvas.toDataURL('image/jpeg', 0.7));
                    } catch (err) { reject(err); }
                };
                img.src = evt.target.result;
            };
            reader.readAsDataURL(file);
        });
        try {
            const newB64Images = await Promise.all(Array.from(files).map(processFile));
            this.eventImagesBase64.push(...newB64Images);
            this.renderPreviewContainer();
        } catch (err) {
            alert('照片處理失敗：' + err.message);
        } finally {
            this.els.eventPhoto.value = '';
            btn.disabled = false;
            btn.innerText = originalText;
        }
    }

    saveEventMarker() {
        if (!this.canEditEvents()) {
            this.els.eventModal.classList.add('hidden');
            return;
        }
        const note = this.els.eventNote.value.trim();
        if (!note && this.eventImagesBase64.length === 0) {
            alert('請輸入描述或至少上傳一張照片');
            return;
        }
        
        const btn = this.els.btnSaveEvent;
        const originalText = btn.innerText;
        btn.disabled = true;
        btn.innerText = '儲存中...';

        const eventData = {
            timestamp: this.targetTime,
            lat: this.targetLat,
            lon: this.targetLon,
            note: note,
            images: this.eventImagesBase64
        };

        const afterSaveAction = () => {
            this.els.eventModal.classList.add('hidden');
            const historyRecord = this.sortedHistoryData.find(d => d.timestamp === this.targetTime);
            if (historyRecord) {
                this.mapManager.focusOnPoint(historyRecord);
            } else {
                this.mapManager.focusOnPoint({ lat: this.targetLat, lon: this.targetLon, timestamp: this.targetTime, conc: '?', conc_unit: '' });
            }
        };

        if (this.currentEditEventId) {
            update(ref(this.db, `${Config.dbRootPath}/events/${this.currentEditEventId}`), eventData).then(() => {
                afterSaveAction();
            }).catch(err => {
                alert('更新失敗: ' + err.message);
                btn.disabled = false;
                btn.innerText = originalText;
            });
        } else {
            push(ref(this.db, `${Config.dbRootPath}/events`), eventData).then(() => {
                afterSaveAction();
            }).catch(err => {
                alert('建立失敗: ' + err.message);
                btn.disabled = false;
                btn.innerText = originalText;
            });
        }
    }

    isFreshMeasurement(data) {
        const ts = Date.parse(String(data?.timestamp || '').replace(' ', 'T'));
        const age = Date.now() + (this.serverTimeOffset || 0) - ts;
        const delay = Number(Config.timeDelay) || 0;
        return Number.isFinite(ts) && age >= -2000 && age <= (Math.max(0,delay)+6)*1000;
    }
    updateRealtimeData(data) {
        if (this.historyUnitError) data = {};
        if (this.els.time) { this.els.time.innerText = data?.timestamp || "-"; this.els.time.title="最後量測紀錄時間"; }
        if (!data || Object.keys(data).length === 0) {
            this.els.coords.innerText = "-";
            this.els.coords.style.color = 'black';
            this.els.conc.innerText = "-";
            this.els.conc.style.color = 'black';
            return;
        }

        const liveState = this.currentMode === 'recording' && this.isLiveMode ? this.liveSensorState : null;
        const status = ({conc_lost: 'Conc Lost', gps_lost: 'GPS Lost', all_lost: 'All Lost'})[liveState] || data.status;

        if (status === 'Connecting') {
            this.els.coords.innerText = "連線中...";
            this.els.coords.style.color = 'gray';
            this.els.conc.innerText = "連線中...";
            this.els.conc.style.color = 'gray';
            return;
        }

        if (status === 'GPS Lost' || status === 'All Lost' || status === 'V') {
            this.els.coords.innerText = "GPS 訊號中斷"; 
            this.els.coords.style.color = 'gray';
        } else if (data.lat !== undefined && data.lat !== null) {
            this.els.coords.innerText = `${data.lat.toFixed(6)}, ${data.lon.toFixed(6)}`;
            this.els.coords.style.color = 'black';
        } else {
            this.els.coords.innerText = "-";
            this.els.coords.style.color = 'black';
        }

        if (status === 'Conc Lost' || status === 'All Lost') {
            this.els.conc.innerText = "Conc 訊號中斷";
            this.els.conc.style.color = 'gray';
        } else if (data.conc !== undefined && data.conc !== null) {
            const unit = data.conc_unit || Config.concUnit || "";
            this.els.conc.innerText = `${data.conc} ${unit}`;
            this.els.conc.style.color = (data.conc >= this.thresholds.c) ? 'red' : 'black';
        } else {
            this.els.conc.innerText = "-";
            this.els.conc.style.color = 'black';
        }
    }

    setInterfaceMode(mode, statusText, statusColor = 'gray', statusClass = 'offline') {
        this.currentMode = mode;
        this.mapManager.timeOrder = mode === 'recording' || (this.isPlaying || !this.isLiveMode);
        this.updateScreenshotAvailability();
        const thresholdInputs = Object.values(this.els.inputs);
        this.els.statusText.innerText = statusText;
        this.els.statusText.style.color = statusColor;
        this.els.statusDot.className = `status-dot st-${statusClass}`;

        this.els.btnStart.classList.add('hidden');
        this.els.btnUpload.classList.add('hidden');
        this.els.btnDownload.classList.add('hidden');
        this.els.btnOpenSettings.classList.add('hidden');
        this.els.btnOpenSettings.classList.remove('invisible');
        
        thresholdInputs.forEach(input => input.disabled = false);
        this.els.controlBar.style.display = 'none'; 

        switch (mode) {
            case 'recording':
                this.els.controlBar.style.display = ''; 
                this.els.btnStart.innerText = "停止";
                this.els.btnStart.classList.remove('hidden');
                this.els.btnStart.classList.add('btn-primary-large', 'btn-stop'); 
                
                this.els.btnOpenSettings.classList.remove('hidden'); 
                this.els.btnOpenSettings.classList.add('invisible'); 
                
                if (this.els.playbackPanel) this.els.playbackPanel.style.display = 'none';
                if (this.isPlaying) this.stopPlayback();
                this.isLiveMode = true; 
                this.isRecording = true;
                break;

            case 'idle':
                this.els.controlBar.style.display = '';
                this.els.btnStart.innerText = "開始";
                this.els.btnStart.classList.remove('hidden');
                this.els.btnStart.classList.remove('btn-stop');
                this.els.btnStart.classList.add('btn-primary-large');
                
                this.els.btnUpload.classList.remove('hidden');
                this.els.btnDownload.classList.remove('hidden');
                this.els.btnOpenSettings.classList.remove('hidden');
                
                if (this.els.playbackPanel) this.els.playbackPanel.style.display = this.historyUnitError ? 'none' : 'flex';
                
                this.isRecording = false;
                this.mapManager.requestSort();
                break;

            case 'offline':
                this.isRecording = false;
                this.els.controlBar.style.display = ''; 
                this.els.btnUpload.classList.remove('hidden'); 
                this.els.btnDownload.classList.remove('hidden'); 
                this.els.btnOpenSettings.classList.remove('hidden');
                
                if (this.els.playbackPanel) this.els.playbackPanel.style.display = this.historyUnitError ? 'none' : 'flex';
                this.mapManager.requestSort();
                break;

            case 'switching':
                this.els.controlBar.style.display = 'none';
                this.els.btnOpenSettings.classList.add('hidden');
                this.els.btnUpload.classList.add('hidden');
                this.els.btnDownload.classList.add('hidden');
                thresholdInputs.forEach(input => input.disabled = true);
                break;
        }

        if (Config.userRole !== 'admin') {
            // 強制隱藏會影響後端運作的按鈕
            this.els.btnStart.classList.add('hidden');
            this.els.btnOpenSettings.classList.add('hidden');
            if (mode === 'offline') {
                this.els.btnUpload.classList.remove('hidden');
                this.els.btnDownload.classList.remove('hidden');
                this.els.controlBar.style.display = '';
            } else {
                this.els.btnUpload.classList.add('hidden');
                this.els.btnDownload.classList.add('hidden');
                this.els.controlBar.style.display = 'none';
            }
            
            if (this.els.thresholdTitle) {
                const unitText = Config.concUnit ? ` (${escapeHtml(Config.concUnit)})` : "";
                this.els.thresholdTitle.innerHTML = `濃度閾值設定${unitText} <span style="font-size: 11px; color: #007bff; font-weight: normal;">(本地端預覽)</span>`;
            }
        }
    }

    // 截圖：地圖 + 右側閾值與趨勢圖，存成 PNG 到下載資料夾
    updateScreenshotAvailability() {
        const btn = this.mapManager.screenshotBtn;
        if (!btn) return;
        const blocked = this.currentMode === 'recording' || this.currentMode === 'switching' || this.screenshotBusy || this.captureBlockedByLastStatus || this.commandPending === 'start';
        btn.classList.toggle('leaflet-disabled', !!blocked);
        btn.setAttribute('aria-disabled', String(!!blocked));
        btn.title = blocked ? (this.screenshotBusy ? '截圖中...' : '測繪期間無法截圖') : '截圖（地圖 + 閾值 + 趨勢圖），存成 PNG';
    }
    async takeScreenshot() {
        const btn = this.mapManager.screenshotBtn;
        if (this.currentMode === 'recording' || this.currentMode === 'switching' || this.captureBlockedByLastStatus || this.commandPending === 'start') return;
        if (!btn || btn.classList.contains('leaflet-disabled')) return;   // 截圖進行中不重複觸發
        this.screenshotBusy = true;
        this.updateScreenshotAvailability();
        try {
            const result = await MapScreenshot.capture({
                map: this.mapManager.map,
                thresholds: this.thresholds,
                unit: Config.concUnit,
                colors: Config.COLORS,
                chart: this.chart,
                chartTitle: this.chartTitleTextEl ? this.chartTitleTextEl.innerText : '歷史濃度趨勢',
                maxText: (this.els.concMax && this.els.concMax.style.display !== 'none') ? this.els.concMax.innerText : '',
                mainPanel: this.els.mainPanel
            });
            if (this.currentMode === "recording" || this.currentMode === "switching" || this.captureBlockedByLastStatus || this.commandPending === "start") return;
            await MapScreenshot.download(result.canvas, Config.dbRootPath);
            if (result.failedTiles > 0) {
                alert(`截圖已儲存，但有 ${result.failedTiles} 張底圖圖磚無法擷取（圖資來源未允許或網路逾時），該處會顯示為灰色。`);
            }
        } catch (err) {
            console.error('截圖失敗:', err);
            alert('截圖失敗：' + (err && err.message ? err.message : err));
        } finally {
            this.screenshotBusy = false;
            this.updateScreenshotAvailability();
        }
    }
    triggerUploadProcess() { const input = document.createElement('input'); input.type = 'file'; input.accept = '.csv'; input.style.display = 'none'; input.onchange = (e) => { const file = e.target.files[0]; if (file) this.parseAndUploadCSV(file); }; document.body.appendChild(input); input.click(); document.body.removeChild(input); }
    parseAndUploadCSV(file) { 
        const btn = this.els.btnUpload; 
        const originalText = btn.innerText; 
        btn.disabled = true; btn.innerText = "上傳中..."; 
        let projectName = file.name.replace(/\.csv$/i, "").replace(/[.#$\[\]\/\\]/g, "_").trim(); 
        if (!projectName) { alert("檔名無效"); btn.disabled = false; btn.innerText = originalText; return; } 
        
        const reader = new FileReader(); 
        reader.onload = async (e) => { 
            try { 
                const buffer = e.target.result; 
                let text;
                try { text = new TextDecoder("utf-8", { fatal: true }).decode(buffer); }
                catch (_) { text = new TextDecoder("big5").decode(buffer); }
                // 如果發現 UTF-8 解碼失敗的菱形替換字元，就切換成台灣 Excel 預設的 Big5 解碼
                if (text.includes('\uFFFD')) {
                    text = new TextDecoder("big5").decode(buffer);
                } 
                
                const parseCSV = (str) => {
                    str = str.replace(/^\uFEFF/, '');
                    const first = str.split(/\r?\n/)[0];
                    const delimiter = first.includes('\t') ? '\t' : first.includes(';') ? ';' : ',';
                    const out = []; let row = [], field = '', quoted = false, closed = false;
                    const add = () => { row.push(field); field = ''; closed = false; };
                    const end = () => { add(); if (row.some(v => v.trim() !== '')) out.push(row); row = []; };
                    for (let i = 0; i < str.length; i++) {
                        const c = str[i];
                        if (quoted) {
                            if (c === '"' && str[i+1] === '"') { field += '"'; i++; }
                            else if (c === '"') { quoted = false; closed = true; }
                            else field += c;
                        } else if (c === delimiter) add();
                        else if (c === '\n' || c === '\r') { if (c === '\r' && str[i+1] === '\n') i++; end(); }
                        else if (c === '"' && field === '' && !closed) quoted = true;
                        else if (c === '"' || closed) throw new Error('CSV 引號格式錯誤');
                        else field += c;
                    }
                    if (quoted) throw new Error('CSV 引號未閉合');
                    if (row.length || field !== '' || closed) end();
                    return out;
                };
                const rows = parseCSV(text);
                if (rows.length < 2) throw new Error('CSV 為空或格式錯誤');
                const header = rows[0].map(v=>v.trim().toLowerCase());
                const required = ['timestamp','lat','lon','conc','conc_unit','status'];
                if (new Set(header).size !== header.length || required.some(k=>!header.includes(k))) throw new Error('CSV 缺少必要欄位或欄位名稱重複');
                const columns = [...required,'wind_speed','wind_dir','temperature','humidity','note','images','station_name','wind_time'];
                const uploadData = {}, uploadEvents = {};
                const canWriteNotes = Config.userRole === 'admin';
                let skippedNoteRows = 0, count = 0, lastRecord = null;
                const number = (v, name, lo=-Infinity, hi=Infinity) => {
                    if (v === '') return null;
                    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(v)) throw new Error(name+' 格式錯誤');
                    const n=Number(v); if (!Number.isFinite(n)||n<lo||n>hi) throw new Error(name+' 超出有效範圍'); return n;
                };
                const timestamp = v => {
                    const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(v);
                    if (!m) throw new Error('timestamp 格式錯誤');
                    const [y,mo,d,h,mi,se] = m.slice(1).map(x=>Number(x||0));
                    const dt = new Date(Date.UTC(y,mo-1,d,h,mi,se));
                    if (dt.getUTCFullYear()!==y || dt.getUTCMonth()+1!==mo || dt.getUTCDate()!==d || dt.getUTCHours()!==h || dt.getUTCMinutes()!==mi || dt.getUTCSeconds()!==se) throw new Error('timestamp 日期或時間不存在');
                    return `${y}-${String(mo).padStart(2,'0')}-${String(d).padStart(2,'0')} ${[h,mi,se].map(n=>String(n).padStart(2,'0')).join(':')}`;
                };
                for (let i=1;i<rows.length;i++) {
                    try {
                        if (rows[i].length!==header.length) throw new Error('欄位數量不符');
                        const cols=columns.map(k=>header.includes(k)?rows[i][header.indexOf(k)].trim():'');
                        if (cols[5] === 'Unmatched') continue;
                        const timestampStr=timestamp(cols[0]);
                        const lat=number(cols[1],'lat',-90,90), lon=number(cols[2],'lon',-180,180);
                        if ((lat===null)!==(lon===null)) throw new Error('經緯度須同時存在或同時留空');
                        let conc=number(cols[3],'conc');
                        const status=cols[5] || (lat===null?'GPS Lost':conc===null?'Conc Lost':'A');
                        if (!['A','V','GPS Lost','Conc Lost','All Lost','Connecting'].includes(status)) throw new Error('status 無效');
                        if (['Conc Lost','All Lost','Connecting'].includes(status)) conc=null;
                        if (status==='A' && (lat===null||conc===null)) throw new Error('正常量測缺少座標或濃度');
                        const record={timestamp:timestampStr,lat,lon,conc,conc_unit:cols[4],status};
                        for (const [idx,k,lo,hi] of [[6,'wind_speed',0,Infinity],[7,'wind_dir',0,360],[8,'temperature',-Infinity,Infinity],[9,'humidity',0,100]]) {
                            const n=number(cols[idx],k,lo,hi); if(n!==null) record[k]=n;
                        }
                        if(cols[12]) record.station_name=cols[12]; if(cols[13]) record.wind_time=cols[13];
                        const key=`record_${Date.now()}_${String(i).padStart(6,'0')}`;
                        uploadData[key]=record; count++;
                        if (status==='A' && lat!==null && lon!==null && (!lastRecord || timestampStr>=lastRecord.timestamp)) lastRecord=record;
                        let note=cols[10], imagesStr=cols[11];
                        if (!canWriteNotes && (note || (imagesStr && imagesStr!=='[]'))) { skippedNoteRows++; continue; }
                        if (imagesStr==='[]') imagesStr='';
                        if (note || imagesStr) {
                            let images=[];
                            if (imagesStr) {
                                images=JSON.parse(imagesStr);
                                if(!Array.isArray(images)||images.some(v=>typeof v!=='string'||!/^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(v))) throw new Error('images 不是有效圖片陣列');
                            }
                            uploadEvents[`event_${Date.now()}_${String(i).padStart(6,'0')}`]={timestamp:timestampStr,lat,lon,note,images};
                        }
                    } catch(err) { throw new Error(`CSV 第 ${i+1} 筆（含標題）: ${err.message}`); }
                }
                if (count === 0) throw new Error("無有效數據");
                const importedUnit = historyMeasurementUnit(uploadData);
                if (!importedUnit) throw new Error('CSV 無可辨識濃度單位的量測資料。');
                const importedInstrument = instrumentForUnit(importedUnit);
                for (const record of Object.values(uploadData)) {
                    if (record.conc != null) record.conc_unit = importedUnit;
                }
                // Validate the destination even if the filename points to another project.
                await checkProjectMeasurementUnit(this.db, projectName, importedUnit);


                const noteNotice = (!canWriteNotes && skippedNoteRows > 0)
                    ? `\n\n（您不是管理員：CSV 內 ${skippedNoteRows} 筆註記/照片不會上傳，雲端既有的註記也不會被更動。）`
                    : '';
                if (!confirm(`即將上傳至專案「${projectName}」。若該專案已有歷史資料，將會被覆蓋（既有註記及照片保留）。請先確定後端已停止且沒有待補傳資料。\n確定要繼續嗎？` + noteNotice)) {
                    btn.disabled = false;
                    btn.innerText = originalText;
                    return;
                }
                const targetStatus = (await get(ref(this.db, `${projectName}/status`))).val();
                const targetHeartbeat = (await get(ref(this.db, `${projectName}/heartbeat`))).val();
                if (targetStatus && ['active','connecting','gps_lost','conc_lost','all_lost','switching'].includes(targetStatus.state)
                    && Number.isFinite(targetHeartbeat) && Date.now()-targetHeartbeat < 30000) throw new Error('目標專案仍在測繪或切換中，請先停止');
                await checkProjectMeasurementUnit(this.db, projectName, importedUnit, true);
                const updates = {}; 
                updates[`${projectName}/history`] = uploadData; 
                
                // Preserve existing annotations/photos. Only import nonempty fields; no bulk delete.
                if (canWriteNotes && Object.keys(uploadEvents).length) {
                    const existing = (await get(ref(this.db, `${projectName}/events`))).val() || {};
                    for (const [id,event] of Object.entries(uploadEvents)) {
                        const found = Object.entries(existing).find(([,old])=>old && old.timestamp===event.timestamp);
                        if (found) {
                            const [oldId,old] = found;
                            // Existing notes/photos take precedence; fill only missing content.
                            const merged = {...old, note:old.note || event.note,
                                images:Array.isArray(old.images)&&old.images.length?old.images:(typeof old.image==='string'?[old.image]:event.images)};
                            updates[`${projectName}/events/${oldId}`]=merged;
                        } else updates[`${projectName}/events/${id}`]=event;
                    }
                }
                updates[`${projectName}/latest`] = lastRecord || null;

                update(ref(this.db), updates).then(() => { 
                    const isDiff = (projectName !== Config.dbRootPath); 
                    if (isDiff) { 
                        alert(`上傳成功，切換至: ${projectName}`); 
                        if (Config.userRole === 'admin') {
                            set(ref(this.db, `${Config.dbRootPath}/control/config_update`), { project_name: projectName, conc_instrument: importedInstrument }); 
                        }
                        const url = new URL(window.location.href); 
                        url.searchParams.set('path', projectName); 
                        if (Config.userRole === 'admin') {
                            url.searchParams.set('role', 'admin');
                        }
                        localStorage.setItem('should_fit_bounds', 'true'); 
                        window.location.href = url.toString(); 
                    } 
                    else { 
                        localStorage.setItem('should_fit_bounds', 'true'); 
                        alert("上傳成功"); 
                        location.reload(); 
                    } 
                }).catch(err => { 
                    alert("上傳失敗: " + err.message); 
                    btn.disabled = false; 
                    btn.innerText = originalText;
                }); 
            } catch (err) { 
                alert("解析失敗: " + err.message); 
                btn.disabled = false; 
                btn.innerText = originalText; 
            } 
        }; 
        reader.onerror = reader.onabort = () => { alert("CSV 讀取失敗"); btn.disabled=false; btn.innerText=originalText; };
        reader.readAsArrayBuffer(file); 
    }

    async downloadHistoryAsCSV() { 
        const btn = this.els.btnDownload;
        const originalText = btn.innerText; 
        btn.disabled = true; 
        btn.innerText = "下載中..."; 
        try { 
            // 同時抓取歷史軌跡與註記事件
            const [historySnap, eventsSnap] = await Promise.all([
                get(ref(this.db, `${Config.dbRootPath}/history`)),
                get(ref(this.db, `${Config.dbRootPath}/events`))
            ]);

            if (!historySnap.exists()) { alert("無歷史資料"); return; } 
            
            const data = historySnap.val(); 
            const eventsData = eventsSnap.exists() ? eventsSnap.val() : {};

            // 建立事件字典，用時間戳記來對應
            const eventsMap = {};
            Object.values(eventsData).forEach(ev => {
                eventsMap[ev.timestamp] = ev;
            });

            // 新增 note 與 images 欄位
            let csvContent = "\uFEFFtimestamp,lat,lon,conc,conc_unit,status,wind_speed,wind_dir,temperature,humidity,note,images,station_name,wind_time\n"; 
            
            const sortedData = Object.values(data).sort((a, b) => {
                const timeA = a.timestamp || "";
                const timeB = b.timestamp || "";
                return timeA.localeCompare(timeB);
            });

            // CSV 逸出處理函式（處理逗號與換行）
            const escapeCSV = (str) => {
                if (!str) return "";
                return `"${String(str).replace(/"/g, '""')}"`;
            };

            sortedData.forEach(row => { 
                const t = row.timestamp || ""; 
                const lat = (row.lat !== undefined && row.lat !== null) ? row.lat : ""; 
                const lon = (row.lon !== undefined && row.lon !== null) ? row.lon : ""; 
                const conc = (row.conc !== undefined && row.conc !== null) ? row.conc : "";
                const unit = row.conc_unit || Config.concUnit; 
                const st = row.status || ""; 
                // 擷取風速與風向資料
                const w_spd = (row.wind_speed !== undefined && row.wind_speed !== null) ? row.wind_speed : "";
                const w_dir = (row.wind_dir !== undefined && row.wind_dir !== null) ? row.wind_dir : "";
                // 新增：擷取溫濕度資料
                const temp = (row.temperature !== undefined && row.temperature !== null) ? row.temperature : "";
                const humd = (row.humidity !== undefined && row.humidity !== null) ? row.humidity : "";
                // 抓取對應的註記與圖片
                const ev = eventsMap[t];
                const rawNote = ev && ev.note ? String(ev.note) : "";
                const note = /^\s*=/.test(rawNote) ? "'" + rawNote : rawNote;
                // 將圖片陣列轉為 JSON 字串方便儲存
                const images = ev && Array.isArray(ev.images) ? JSON.stringify(ev.images) : (ev && typeof ev.image === "string" ? JSON.stringify([ev.image]) : "");

                csvContent += `${t},${lat},${lon},${conc},${unit},${st},${w_spd},${w_dir},${temp},${humd},${escapeCSV(note)},${escapeCSV(images)},${escapeCSV(row.station_name)},${escapeCSV(row.wind_time)}\n`; 
            }); 
            
            const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' }); 
            const url = URL.createObjectURL(blob); 
            const link = document.createElement("a"); 
            link.href = url; link.download = `${Config.dbRootPath}.csv`; 
            link.click(); 
            setTimeout(() => URL.revokeObjectURL(url), 10000); 
        } catch (error) { 
            console.error(error); 
            alert("下載失敗"); 
        } finally { 
            btn.disabled = false; 
            btn.innerText = originalText; 
        } 
    }

    async toggleRecordingCommand() {
        if (this.commandPending) return;
        const command = this.isRecording ? 'stop' : 'start';
        this.commandPending=command;
        this.commandBaseline=this.lastBackendStatusSignature;
        this.els.btnStart.disabled=true;
        this.updateScreenshotAvailability();
        this.commandTimer=setTimeout(()=>{
            this.commandPending=null; this.els.btnStart.disabled=false; this.updateScreenshotAvailability();
            alert('尚未確認後端'+(command==='start'?'開始':'停止')+'，請確認連線及 Python 日誌。');
        }, 90000);
        try { await set(ref(this.db, `${Config.dbRootPath}/control/command`), command); }
        catch(err) { clearTimeout(this.commandTimer); this.commandPending=null; this.els.btnStart.disabled=false; this.updateScreenshotAvailability(); alert('指令傳送失敗：'+err.message); }
    }
    startClock() {
        setInterval(() => {
            if (this.currentMode === 'recording' && this.isLiveMode && this.lastMeasurementReceived && Date.now() - this.lastMeasurementReceived > 5000) {
                if (!['conc_lost','all_lost'].includes(this.liveSensorState)) {
                    this.els.conc.innerText = '等待新配對資料';
                    this.els.conc.style.color = 'gray';
                    if (this.liveSensorState !== 'gps_lost') { this.els.coords.innerText='等待新配對資料'; this.els.coords.style.color='gray'; }
                    this.updateWindCompass({});
                }
            }
        }, 1000);
    }
    getColor(value) { if (value < this.thresholds.a) return Config.COLORS.GREEN; if (value < this.thresholds.b) return Config.COLORS.YELLOW; if (value < this.thresholds.c) return Config.COLORS.ORANGE; return Config.COLORS.RED; }
    
    saveThresholdSettings(isSilent = false) { 
        if (!this.historyUnitReady || this.historyUnitError || !this.configLoaded ||
            !(this.historyUnit || this.configSynced) || !this.thrByInstLoaded || !this.thrActiveLoaded) {
            if (!isSilent) alert('尚未確認專案濃度單位與閾值，請確認資料後再設定。');
            return;
        }
        const { a: elA, b: elB, c: elC } = this.els.inputs;
        const msgBox = this.els.msgBox;
        [elA, elB, elC].forEach(el => el.classList.remove('input-error'));
        if (!isSilent) msgBox.innerText = "";

        const valA = parseFloat(elA.value);
        const valB = parseFloat(elB.value);
        const valC = parseFloat(elC.value);
        
        let error = null;
        if (isNaN(valA) || isNaN(valB) || isNaN(valC)) { error = "請填入完整數值"; } 
        else if (valA >= valB) { elA.classList.add('input-error'); error = "綠色閾值需小於黃色閾值"; } 
        else if (valB >= valC) { elB.classList.add('input-error'); error = "黃色閾值需小於橙色閾值"; }

        if (error) {
            if (!isSilent) { msgBox.innerText = error; msgBox.style.color = "red"; }
            return; 
        }

        this.thresholds = { a: valA, b: valB, c: valC };
        this.updateThresholdDisplay();
        this.mapManager.refreshColors(this.getColor.bind(this));
        if (this.chart) this.chart.update('none');

        if (Config.userRole === 'admin') {
            update(ref(this.db, `${Config.dbRootPath}/settings`), {
                thresholds: { a: valA, b: valB, c: valC },
                [`thresholds_by_instrument/${Config.concInstrument}`]: { a: valA, b: valB, c: valC }
            })
                .then(() => {
                    if (!isSilent) { msgBox.innerText = "已同步至雲端"; msgBox.style.color = "green"; setTimeout(() => msgBox.innerText = "", 2000); }
                })
                .catch(err => {
                    if (!isSilent) { msgBox.innerText = "雲端儲存失敗"; msgBox.style.color = "red"; }
                });
        } else {
            // Guest 視角，只提示本地畫面更新成功
            if (!isSilent) { msgBox.innerText = "本地畫面已更新"; msgBox.style.color = "#007bff"; setTimeout(() => msgBox.innerText = "", 2000); }
        }
    }
}

async function main() {
    const firebaseConfig = { apiKey: Config.apiKey, authDomain: `${Config.firebaseProjectId}.firebaseapp.com`, databaseURL: Config.dbURL || `https://${Config.firebaseProjectId}-default-rtdb.asia-southeast1.firebasedatabase.app`, projectId: Config.firebaseProjectId };
    const app = initializeApp(firebaseConfig);
    const db = getDatabase(app);
    let initLat = 25.0330;
    let initLon = 121.5654;
    try {
        const snap = await get(ref(db, `${Config.dbRootPath}/latest`));
        if (snap.exists() && snap.val().lat != null && snap.val().lon != null) {
            initLat = snap.val().lat;
            initLon = snap.val().lon;
        }
    } catch (e) {
        console.warn("無法取得初始座標", e);
    }
    
    const mapManager = new MapManager(initLat, initLon);
    const uiManager = new UIManager(mapManager, db);
    let backendState = 'offline';
    let lastGpsData = null;
    let lastValidPosition = null; 
    let hasInitialCentered = false; 

    let lastHeartbeatReceivedTime = Date.now();
    let isHeartbeatLost = true;  // 預設為 true：一開始不信任連線，直到驗證 heartbeat
    let serverOffset = 0;
    onValue(ref(db, ".info/serverTimeOffset"), snap => { serverOffset = Number(snap.val()) || 0; uiManager.serverTimeOffset=serverOffset; });
    let cachedStatusData = null; // 用來暫存 firebase 傳來的狀態
    let refreshTimer = null;
    const scheduleRefresh = () => {   // 載入大量註記時合併成一次重繪
        if (refreshTimer) return;
        refreshTimer = setTimeout(() => {
            refreshTimer = null;
            mapManager.refreshColors(uiManager.getColor.bind(uiManager));
        }, 100);
    };

    const applyStatus = (data) => {
        if (!data || data.state === 'offline') {
            backendState='offline';
            if (uiManager.commandPending==='stop') { clearTimeout(uiManager.commandTimer); uiManager.commandPending=null; uiManager.els.btnStart.disabled=false; }
            uiManager.liveSensorState='offline';
            uiManager.setInterfaceMode('offline', "未連接 Controller", "gray", "offline");
            uiManager.updateRealtimeData({}); 
            uiManager.updateWindCompass({});
            return;
        }
        backendState = data.state;
        const recording = ['active','connecting','gps_lost','conc_lost','all_lost'].includes(data.state);
        const signature=JSON.stringify([data.state,data.message]);
        uiManager.lastBackendStatusSignature=signature;
        if ((uiManager.commandPending==='start' && (recording || (['stopped','timeout'].includes(data.state) && signature!==uiManager.commandBaseline))) ||
            (uiManager.commandPending==='stop' && ['stopped','timeout','offline'].includes(data.state))) {
            clearTimeout(uiManager.commandTimer); uiManager.commandPending=null; uiManager.els.btnStart.disabled=false;
        }
        const previousSensorState = uiManager.liveSensorState;
        if (recording && uiManager.currentMode !== 'recording') {
            uiManager.lastMeasurementReceived = Date.now();
            uiManager.updateRealtimeData({}); uiManager.updateWindCompass({});
        }
        uiManager.liveSensorState = data.state;
        const msg = data.message || "未知狀態";
        switch (data.state) {
            case 'active': uiManager.setInterfaceMode('recording', msg, '#28a745', 'active'); break;
            case 'gps_lost':
            case 'conc_lost':
            case 'all_lost':
            case 'connecting': uiManager.setInterfaceMode('recording', msg, '#ebb400', 'connecting'); break;
            case 'timeout': uiManager.setInterfaceMode('idle', msg, '#dc3545', 'timeout'); uiManager.updateRealtimeData({}); uiManager.updateWindCompass({}); break;
            case 'stopped': 
                uiManager.setInterfaceMode('idle', msg, 'gray', 'stopped');
                uiManager.updateRealtimeData({});
                uiManager.updateWindCompass({});
                break;
            case 'switching': uiManager.setInterfaceMode('switching', msg, 'gray', 'offline'); break;
            default: uiManager.setInterfaceMode('offline', msg, 'gray', 'offline'); break;
        }
        // Device status is independent of history, so a missing match never fakes a disconnect.
        if (data.state === 'conc_lost' || data.state === 'all_lost') {
            uiManager.els.conc.innerText = 'Conc 訊號中斷';
            uiManager.els.conc.style.color = 'gray';
        } else if (previousSensorState === 'conc_lost' || previousSensorState === 'all_lost') {
            if (uiManager.els.conc.innerText === 'Conc 訊號中斷') uiManager.els.conc.innerText = '-';
        }
        if (data.state === 'gps_lost' || data.state === 'all_lost') {
            mapManager.updateCurrentPosition(null,null,false);
            uiManager.els.coords.innerText = 'GPS 訊號中斷';
            uiManager.els.coords.style.color = 'gray';
        }
    };

    onValue(ref(db, `${Config.dbRootPath}/heartbeat`), (snapshot) => {
        if (snapshot.exists()) {
            const backendTimestamp = snapshot.val();
            const now = Date.now();
            
            if (!Number.isFinite(backendTimestamp) || Math.abs(now + serverOffset - backendTimestamp) > 30000) {
                isHeartbeatLost = true; backendState = 'offline';
                uiManager.setInterfaceMode(isSwitching()?'switching':'offline','未連接 Controller','gray','offline');
                uiManager.updateRealtimeData({});
                return;
            }

            // 正常的更新邏輯：記錄前端收到訊號的當下時間
            lastHeartbeatReceivedTime = now;
            
            if (isHeartbeatLost) {
                isHeartbeatLost = false;
                // console.log("Heartbeat 驗證成功，套用最新狀態");
                // 既然確認存活，就把剛才可能被攔截的真實狀態套用上去
                if (cachedStatusData) applyStatus(cachedStatusData);
            }
        }
    });
    // 2. 設置看門狗定期檢查心跳是否逾時
    setInterval(() => {
        const now = Date.now();
        const diff = now - lastHeartbeatReceivedTime;

        // 若超過 30 秒沒收到心跳
        // 判定為「非正常關閉 (直接關閉 IDE 或斷線)」
        if (diff > 30000 && !isHeartbeatLost && backendState !== 'offline') {
            isHeartbeatLost = true;
            backendState = 'offline';
            // 強制呼叫 uiManager 更新 UI，呈現斷線視覺
            uiManager.setInterfaceMode('offline', "未連接 Controller", "gray", "offline");
            uiManager.updateRealtimeData({});
            uiManager.updateWindCompass({}); 
        }
    }, 10000); 

    onValue(ref(db, `${Config.dbRootPath}/status/available_ports`), (snapshot) => {
        const ports = snapshot.val() || [];
        const selectEl = document.getElementById('set-conc-serial');
        if (selectEl) {
            const currentVal = selectEl.value;
            selectEl.innerHTML = '';

            if (ports.length > 0) {
                ports.forEach(p => {
                    const opt = document.createElement('option');
                    opt.value = p;
                    opt.innerText = (p === Config.concSerial) ? `${p} (目前設定)` : p;
                    selectEl.appendChild(opt);
                });
                
                if (ports.includes(currentVal)) {
                    selectEl.value = currentVal; // 維持使用者剛才選的
                } else if (ports.includes(Config.concSerial)) {
                    selectEl.value = Config.concSerial; // 顯示 config 裡面儲存的
                } else {
                    selectEl.selectedIndex = 0; // 若都沒中，預設選單純的第一個設備
                }
            } else {
                const opt = document.createElement('option');
                opt.value = "";
                opt.innerText = "未偵測到設備";
                selectEl.appendChild(opt);
                selectEl.value = "";
            }
        }
    });

    onValue(ref(db, `${Config.dbRootPath}/status/available_cameras`), (snapshot) => {
        const cams = snapshot.val() || [];
        const selectEl = document.getElementById('set-camera-index');
        if (selectEl) {
            const currentVal = selectEl.value;
            selectEl.innerHTML = '';

            const optNone = document.createElement('option');
            optNone.value = "none";
            optNone.innerText = "無 (不開啟鏡頭)";
            selectEl.appendChild(optNone);

            if (cams.length > 0) {
                cams.forEach(c => {
                    const opt = document.createElement('option');
                    opt.value = c.index;
                    opt.innerText = c.name;
                    selectEl.appendChild(opt);
                });
                
                if (currentVal === "none") {
                    selectEl.value = "none";
                } else {
                    const availableIndices = cams.map(c => c.index.toString());
                    if (availableIndices.includes(currentVal)) {
                        selectEl.value = currentVal;
                    } else if (Config.cameraEnabled && availableIndices.includes(Config.cameraIndex.toString())) {
                        selectEl.value = Config.cameraIndex.toString();
                    } else {
                        selectEl.value = "none";
                    }
                }
            } else {
                if (currentVal !== "none") selectEl.value = "none";
            }

            const uiBtn = document.getElementById('btn-preview-camera');
            if (uiBtn) {
                if (selectEl.value !== "none") uiBtn.disabled = false; 
                else uiBtn.disabled = true;                          
            }
        }
    });

    onValue(ref(db, `${Config.dbRootPath}/settings/current_config`), (snapshot) => { uiManager.syncConfigFromBackend(snapshot.val()); });
    onValue(ref(db, `${Config.dbRootPath}/settings/thresholds`), (snapshot) => { uiManager.syncThresholdsFromBackend(snapshot.val()); });
    onValue(ref(db, `${Config.dbRootPath}/settings/thresholds_by_instrument`), (snapshot) => { uiManager.syncThresholdsByInstrument(snapshot.val()); });
    
    let historyLoaded = false, unitLockLoaded = false;
    let historyData = {}, unitLock = null;
    const plottedKeys = new Map();
    const clearPlottedHistory = () => {
        mapManager.historyLayer.clearLayers();
        mapManager.allMarkers = [];
        mapManager.coordsArray = [];
        mapManager.timestampToLayer.clear();
        mapManager.pathLine.setLatLngs([]);
        mapManager.lastHighlightedLayer = null;
        mapManager.selectedPointData = null;
        mapManager.map.closePopup();
        mapManager.map.closeTooltip();
        plottedKeys.clear();
    };
    const applyHistory = () => {
        if (!historyLoaded || !unitLockLoaded) return;
        const wasUnitError = uiManager.historyUnitError;
        const previousUnit = uiManager.historyUnit;
        if (!uiManager.syncHistoryUnit(historyData, unitLock)) {
            if (uiManager.isPlaying) uiManager.stopPlayback();
            uiManager.isLiveMode = true;
            uiManager.sortedHistoryData = [];
            uiManager.updateChart({});
            uiManager.updateRealtimeData({});
            if (uiManager.els.playbackPanel) uiManager.els.playbackPanel.style.display = 'none';
            clearPlottedHistory();
            return;
        }
        // If a legacy project is emptied and later re-used, do not recolor old
        // markers of its former instrument using the new unit's thresholds.
        if (previousUnit && previousUnit !== uiManager.historyUnit) {
            clearPlottedHistory();
            if (uiManager.isPlaying) uiManager.stopPlayback();
            uiManager.isLiveMode = true;
        }
        if (wasUnitError && uiManager.els.playbackPanel && ['idle','offline'].includes(uiManager.currentMode)) {
            uiManager.els.playbackPanel.style.display = 'flex';
        }
        // Add only new history keys, as the former onChildAdded listener did.
        // Wait for the unit decision before plotting so PID and TSI are never mixed.
        if ([...plottedKeys].some(([key, old]) => !historyData[key] || JSON.stringify(historyData[key]) !== old)) {
            if (uiManager.isPlaying) uiManager.stopPlayback();
            uiManager.isLiveMode = true;
            clearPlottedHistory();
        }
        for (const [key, row] of Object.entries(historyData || {}).filter(([,row])=>row).sort((a,b)=>byTime(a[1],b[1]))) {
            if (row && !plottedKeys.has(key)) {
                mapManager.addHistoryPoint(row, uiManager.getColor.bind(uiManager));
                plottedKeys.set(key, JSON.stringify(row));
            }
        }
        uiManager.updateChart(historyData || {});
        mapManager.requestSort();
        let latestWithPos = null;
        for (const d of Object.values(historyData || {})) {
            if (d && d.lat != null && d.lon != null && (!latestWithPos || d.timestamp > latestWithPos.timestamp)) latestWithPos = d;
        }
        lastValidPosition = latestWithPos ? {lat:latestWithPos.lat,lon:latestWithPos.lon} : null;
        if (!lastValidPosition && uiManager.currentMode !== "recording") mapManager.updateCurrentPosition(null,null,false);
        if (!hasInitialCentered && lastValidPosition) {
            mapManager.updateCurrentPosition(lastValidPosition.lat, lastValidPosition.lon, true);
            hasInitialCentered = true;
        }
        if (localStorage.getItem('should_fit_bounds') === 'true') {
            if (lastValidPosition) {
                mapManager.updateCurrentPosition(lastValidPosition.lat, lastValidPosition.lon, true);
                mapManager.map.setZoom(Config.ZOOM_LEVEL);
            }
            localStorage.removeItem('should_fit_bounds');
        }
    };
    onValue(ref(db, `${Config.dbRootPath}/history`), snapshot => {
        historyData = snapshot.val() || {};
        historyLoaded = true;
        applyHistory();
    });
    onValue(ref(db, `${Config.dbRootPath}/settings/measurement_unit`), snapshot => {
        unitLock = snapshot.val();
        unitLockLoaded = true;
        applyHistory();
    });

    onValue(ref(db, `${Config.dbRootPath}/status`), (snapshot) => {
        const data = snapshot.val();
        cachedStatusData = data;
        uiManager.captureBlockedByLastStatus = !!data && ['active','connecting','gps_lost','conc_lost','all_lost','switching'].includes(data.state);
        uiManager.updateScreenshotAvailability();
        uiManager.setWarning(uiManager.els.backupWarning, data && data.backup_warning);
        if (isSwitching()) {
            if (data && data.state === 'stopped') {
                // 代表後端已經初始化完畢，正式切換完成！此時才移除旗標並解除鎖定
                localStorage.removeItem('is_switching');
            } else {
                // 否則強制保持切換中的提示，不讓「未連接 Controller」閃爍
                uiManager.setInterfaceMode('switching', "專案切換中... (約 1 分鐘)", "gray", "offline");
                uiManager.updateRealtimeData({});
                uiManager.updateWindCompass({});
                return;
            }
        }
        
        if (isHeartbeatLost) {
            uiManager.setInterfaceMode('offline', "未連接 Controller", "gray", "offline");
            uiManager.updateRealtimeData({});
            uiManager.updateWindCompass({});
            return;
        }

        applyStatus(data);
    });

    onValue(ref(db, `${Config.dbRootPath}/latest`), (snapshot) => {
        const data = snapshot.val();
        if (!data) { lastGpsData=null; return; }
        if (data) {
            lastGpsData = data;
            if (data.lat != null && data.lon != null) {
                lastValidPosition = { lat: data.lat, lon: data.lon };
            }
            if (!isHeartbeatLost && uiManager.currentMode === 'recording' && uiManager.isLiveMode && uiManager.isFreshMeasurement(data)) {
                if (!['gps_lost','all_lost'].includes(uiManager.liveSensorState)) mapManager.updateCurrentPosition(data.lat,data.lon,document.getElementById('autoCenter').checked);
                uiManager.lastMeasurementReceived = Date.now();
                uiManager.updateRealtimeData(data);
                // 🔥 在 Live 模式下更新最新風標
                uiManager.updateWindCompass(data);
            }
        }
    });


    
    onChildAdded(ref(db, `${Config.dbRootPath}/events`), (snapshot) => { 
        if (snapshot.val()) {
            const id = snapshot.key;
            const data = snapshot.val();
            uiManager.cacheEvent(id, data);
            mapManager.eventsByTime[data.timestamp] = { id, ...data };
            
            mapManager.renderEventPin(data, (ts) => uiManager.sortedHistoryData.find(d => d.timestamp === ts));
            scheduleRefresh();
            
            if (mapManager.selectedPointData && mapManager.selectedPointData.timestamp === data.timestamp) {
                mapManager.sharedPopup.setContent(mapManager._getPopupContent(mapManager.selectedPointData));
            }
        }
    });

    onChildChanged(ref(db, `${Config.dbRootPath}/events`), (snapshot) => { 
        if (snapshot.val()) {
            const id = snapshot.key;
            const data = snapshot.val();
            uiManager.cacheEvent(id, data);
            mapManager.eventsByTime[data.timestamp] = { id, ...data };
            
            mapManager.renderEventPin(data, (ts) => uiManager.sortedHistoryData.find(d => d.timestamp === ts));

            if (mapManager.selectedPointData && mapManager.selectedPointData.timestamp === data.timestamp) {
                mapManager.sharedPopup.setContent(mapManager._getPopupContent(mapManager.selectedPointData));
            }
        }
    });

    onChildRemoved(ref(db, `${Config.dbRootPath}/events`), (snapshot) => { 
        if (snapshot.val()) {
            const id = snapshot.key;
            const data = snapshot.val();
            const ts = data.timestamp;

            delete uiManager.eventsById[id];
            delete uiManager.eventsByTime[ts];
            delete mapManager.eventsByTime[ts];

            mapManager.removeEventPin(ts);
            
            scheduleRefresh();

            if (mapManager.selectedPointData && mapManager.selectedPointData.timestamp === ts) {
                mapManager.sharedPopup.setContent(mapManager._getPopupContent(mapManager.selectedPointData));
            }
        }
    });

    const autoCenterBox = document.getElementById('autoCenter');
    if (autoCenterBox) mapManager.map.on('dragstart', () => { autoCenterBox.checked = false; });
    if (autoCenterBox) { 
        autoCenterBox.addEventListener('change', (e) => { 
            if (e.target.checked) {
                if (lastGpsData && lastGpsData.lat != null) {
                    mapManager.forceCenter(lastGpsData.lat, lastGpsData.lon);
                } else if (lastValidPosition) {
                    mapManager.forceCenter(lastValidPosition.lat, lastValidPosition.lon);
                }
            }
        }); 
    }

    let mapResizeTimer;
    window.addEventListener('resize', () => {
        clearTimeout(mapResizeTimer);
        mapResizeTimer = setTimeout(() => {
            // 假設你的 map 實例可以被存取，或者透過 window 全域，這裡以 mapManager 為例
            if (mapManager && mapManager.map) {
                mapManager.map.invalidateSize();
            }
        }, 200);
    });
}

main();