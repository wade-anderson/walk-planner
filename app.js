// --- Configuration ---
const DB_NAME = 'WalkPlannerDB';
const DB_VERSION = 1;
const STORE_NAME = 'walks';
const APP_VERSION = '1.5.2';
const SAFETY_WIND_MAX = 30; // Max safety wind speed in mph across full temperature range

// --- State ---
let db;
let map;
let marker;
let currentLatLng = null; // {lat, lng}
let editingId = null;
let weatherIntervals = []; // Remaining variable for legacy scope fallback if necessary
const weatherCache = {};
const tideCache = {};
let lastFetchTime = null;
// Set by the [Update] button: asks the server to refetch from Open-Meteo (if its copy is >5 min old).
let forceForecastRefresh = false;

// In server mode the server fetches and caches weather/tide; the page just reads it from there.
function forecastUrl(kind, lat, lng) {
    if (useServerStorage()) {
        return `api/${kind}?lat=${lat}&lng=${lng}${forceForecastRefresh ? '&refresh=1' : ''}`;
    }
    return kind === 'weather'
        ? `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&current=temperature_2m,apparent_temperature,wind_speed_10m,weather_code&hourly=apparent_temperature,wind_speed_10m,weather_code,is_day&timezone=auto&temperature_unit=fahrenheit&wind_speed_unit=mph`
        : `https://marine-api.open-meteo.com/v1/marine?latitude=${lat}&longitude=${lng}&hourly=sea_level_height_msl&timezone=auto`;
}

// When the data was fetched from Open-Meteo (server-provided), else now.
function fetchedAtOf(res) {
    const h = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('X-Fetched-At') : null;
    const t = h ? new Date(h) : null;
    return t && !isNaN(t) ? t : new Date();
}

let userSettings = {
    tempMin: 68,
    tempMax: 80,
    windMax: 15,
    tideWindow: 2,
    noRain: true,
    allowNotifications: false
};

function loadSettings() {
    const stored = localStorage.getItem('walkSettings');
    if (stored) {
        try {
            userSettings = { ...userSettings, ...JSON.parse(stored) };
        } catch(e) { }
    }
    const setTempMinInput = document.getElementById('set-temp-min');
    const setTempMaxInput = document.getElementById('set-temp-max');
    const setWindMaxInput = document.getElementById('set-wind-max');
    const setTideWindowInput = document.getElementById('set-tide-window');
    const setNoRainInput = document.getElementById('set-no-rain');
    const setNotificationsInput = document.getElementById('set-notifications');
    
    if (setTempMinInput) setTempMinInput.value = userSettings.tempMin;
    if (setTempMaxInput) setTempMaxInput.value = userSettings.tempMax;
    if (setWindMaxInput) setWindMaxInput.value = userSettings.windMax;
    if (setTideWindowInput) setTideWindowInput.value = userSettings.tideWindow;
    if (setNoRainInput) setNoRainInput.checked = userSettings.noRain;
    if (setNotificationsInput) {
        setNotificationsInput.checked = userSettings.allowNotifications;
    }
}

function saveSettings() {
    const setTempMinInput = document.getElementById('set-temp-min');
    const setTempMaxInput = document.getElementById('set-temp-max');
    const setWindMaxInput = document.getElementById('set-wind-max');
    const setTideWindowInput = document.getElementById('set-tide-window');
    const setNoRainInput = document.getElementById('set-no-rain');
    const setNotificationsInput = document.getElementById('set-notifications');

    if (setTempMinInput) userSettings.tempMin = parseFloat(setTempMinInput.value);
    if (setTempMaxInput) userSettings.tempMax = parseFloat(setTempMaxInput.value);
    if (setWindMaxInput) userSettings.windMax = parseFloat(setWindMaxInput.value);
    if (setTideWindowInput) userSettings.tideWindow = parseInt(setTideWindowInput.value, 10);
    if (setNoRainInput) userSettings.noRain = setNoRainInput.checked;
    
    if (setNotificationsInput) {
        if (setNotificationsInput.checked && !userSettings.allowNotifications) {
            requestNotificationPermission();
        }
        userSettings.allowNotifications = setNotificationsInput.checked;
    }
    
    localStorage.setItem('walkSettings', JSON.stringify(userSettings));
    syncSettingsToServer();
}

async function requestNotificationPermission() {
    if (!('Notification' in window)) {
        console.warn('This browser does not support desktop notifications');
        return;
    }

    const permission = await Notification.requestPermission();
    if (permission === 'granted') {
        console.log('Notification permission granted.');
    }
}

async function checkAndSendGoNotification(walk) {
    if (!userSettings.allowNotifications || !('Notification' in window) || Notification.permission !== 'granted') return;

    const today = new Date().toISOString().split('T')[0];
    if (walk.lastNotifiedDate === today) return;

    new Notification('Walk Planner', {
        body: `${walk.name} is a GO! Enjoy your walk.`,
        icon: 'icon.png'
    });

    walk.lastNotifiedDate = today;
    await updateWalk(walk);
}

// --- DOM Elements ---
const form = document.getElementById('walk-form');
const nameInput = document.getElementById('walk-name');
const isBeachInput = document.getElementById('is-beach');
const latDisplay = document.getElementById('loc-lat');
const lngDisplay = document.getElementById('loc-lng');
const walksList = document.getElementById('walks-list');
const cancelBtn = document.getElementById('cancel-btn');
const saveBtn = document.getElementById('save-btn');
const editorDeleteBtn = document.getElementById('editor-delete-btn');

// View Elements
const listView = document.getElementById('list-view');
const editorView = document.getElementById('editor-view');
const settingsView = document.getElementById('settings-view');
const dataView = document.getElementById('data-view');
const infoView = document.getElementById('info-view');

const addWalkBtn = document.getElementById('add-walk-btn');
const settingsBackBtn = document.getElementById('settings-back-btn');
const manageDataBtn = document.getElementById('manage-data-btn');
const dataBackBtn = document.getElementById('data-back-btn');
const infoBackBtn = document.getElementById('info-back-btn');
const infoEditBtn = document.getElementById('info-edit-btn');
const infoTitle = document.getElementById('info-title');
const infoCurrentBody = document.getElementById('info-current-body');
const forecastLog = document.getElementById('forecast-log');

// --- Initialization ---
async function initApp() {
    if (useServerStorage()) await loadServerSettings();
    loadSettings();
    initMap();
    await initDB();
    setupEventListeners();
    await renderWalks();
    
    // Set version number
    const versionEl = document.getElementById('app-version');
    if (versionEl) versionEl.textContent = `v${APP_VERSION}`;
    
    // Explicit global synchronization fallback interval
    // Server mode: re-read the server's cached forecast every 15 min (cheap, no Open-Meteo call),
    // and when a phone brings the page back to the foreground with data over 15 min old.
    const refreshMs = useServerStorage() ? 15 * 60 * 1000 : 3600000;
    setInterval(() => triggerGlobalUpdate(), refreshMs);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && useServerStorage() && lastFetchTime
            && Date.now() - lastFetchTime.getTime() > refreshMs) {
            triggerGlobalUpdate();
        }
    });

    // Register Service Worker for PWA / Offline support
    if ('serviceWorker' in navigator) {
        window.addEventListener('load', () => {
            navigator.serviceWorker.register('./sw.js')
                .then(reg => console.log('SW: Registered', reg))
                .catch(err => console.error('SW: Failed', err));
        });

        let refreshing = false;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (!refreshing) {
                refreshing = true;
                window.location.reload();
            }
        });
    }
}

// --- Map Logic ---
function initMap() {
    // Default to a central location (London) until a walk or the user's location is shown
    map = L.map('map', {zoomControl: false}).setView([51.505, -0.09], 13);
    
    // Add Zoom control to bottom right so it doesn't clash with our UI
    L.control.zoom({ position: 'bottomright' }).addTo(map);

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '© OpenStreetMap'
    }).addTo(map);

    // Location is only asked for when "Add New Walk" opens the map (see setupEventListeners),
    // not on page load: the map isn't shown until then.
    map.on('locationerror', function(e) {
        console.warn('Geolocation access denied or failed. Using default fixed location.');
    });

    map.on('click', function(e) {
        setMapLocation(e.latlng.lat, e.latlng.lng);
    });
}

function setMapLocation(lat, lng, panTo = false) {
    currentLatLng = { lat, lng };
    
    // Update Display
    latDisplay.textContent = `Lat: ${lat.toFixed(4)}`;
    lngDisplay.textContent = `Lng: ${lng.toFixed(4)}`;

    // Manage Marker
    if (marker) {
        marker.setLatLng([lat, lng]);
    } else {
        marker = L.marker([lat, lng]).addTo(map);
    }

    if (panTo) {
        map.setView([lat, lng], 15); // Enforces a zoom-in behavior
    }
}

// --- Server storage ---
// When the page is served by server.js it sets window.SERVER_STORAGE = true and walks and settings
// are stored on the server (api/walks, api/settings) instead of in this browser. Without the flag
// (tests, opening index.html directly) the app uses IndexedDB and localStorage as before.
const useServerStorage = () => typeof window !== 'undefined' && window.SERVER_STORAGE === true && typeof fetch === 'function';

async function api(method, path, body) {
    const opts = { method, cache: 'no-store' };
    if (body !== undefined) {
        opts.headers = { 'Content-Type': 'application/json' };
        opts.body = JSON.stringify(body);
    }
    let res;
    try {
        res = await fetch('api/' + path, opts);
    } catch (e) {
        if (method !== 'GET') alert('Could not reach the server. Your last change was not saved.');
        throw e;
    }
    if (!res.ok) {
        if (method !== 'GET') alert('The server could not save your change (HTTP ' + res.status + ').');
        throw new Error('Server returned HTTP ' + res.status);
    }
    return res.json();
}

async function loadServerSettings() {
    try {
        const s = await api('GET', 'settings');
        if (s && typeof s === 'object' && Object.keys(s).length) {
            localStorage.setItem('walkSettings', JSON.stringify(s));
        } else {
            localStorage.removeItem('walkSettings');
        }
    } catch (e) {
        console.error('Could not load settings from the server', e);
    }
}

function syncSettingsToServer(reset) {
    if (!useServerStorage()) return Promise.resolve();
    return (reset ? api('DELETE', 'settings') : api('PUT', 'settings', userSettings)).catch(console.error);
}

// --- IndexedDB Logic ---
function initDB() {
    if (useServerStorage()) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);

        request.onerror = (e) => {
            console.error('IndexedDB Error:', e.target.error);
            reject('Could not open IndexedDB');
        };

        request.onsuccess = (e) => {
            db = e.target.result;
            resolve();
        };

        request.onupgradeneeded = (e) => {
            let db = e.target.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
                db.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true });
            }
        };
    });
}

function addWalk(walk) {
    if (useServerStorage()) return api('POST', 'walks', walk).then(r => r.id);
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORE_NAME], 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.add(walk);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

function updateWalk(walk) {
    if (useServerStorage()) return api('PUT', 'walks/' + walk.id, walk).then(() => walk.id);
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORE_NAME], 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.put(walk);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

function deleteWalk(id) {
    if (useServerStorage()) return api('DELETE', 'walks/' + id).then(() => undefined);
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORE_NAME], 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.delete(id);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
    });
}

function getAllWalks() {
    if (useServerStorage()) return api('GET', 'walks');
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORE_NAME], 'readonly');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

function clearAllWalks() {
    if (useServerStorage()) return api('DELETE', 'walks').then(() => undefined);
    return new Promise((resolve, reject) => {
        const transaction = db.transaction([STORE_NAME], 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.clear();
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
    });
}

// --- Weather Logic (Open-Meteo) ---
const wmoCodes = {
    0: 'Clear sky',
    1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast',
    45: 'Fog', 48: 'Depositing rime fog',
    51: 'Light drizzle', 53: 'Moderate drizzle', 55: 'Dense drizzle',
    61: 'Slight rain', 63: 'Moderate rain', 65: 'Heavy rain',
    71: 'Slight snow', 73: 'Moderate snow', 75: 'Heavy snow',
    95: 'Thunderstorm'
};

async function fetchInlineWeather(lat, lng, elementId, retries = 3) {
    const el = document.getElementById(elementId);
    if (!el) return;
    
    try {
        const safeLat = Number(lat) || 0;
        const safeLng = Number(lng) || 0;
        const url = forecastUrl('weather', safeLat, safeLng);
        const res = await fetch(url);
        if (!res.ok) throw new Error('Weather fetch failed');
        const data = await res.json();

        const current = data.current;
        const temp = `${Math.round(current.temperature_2m)}°F`;
        const feelsLike = Math.round(current.apparent_temperature);
        const code = current.weather_code;
        const desc = wmoCodes[code] || 'Unknown';
        const wind = current.wind_speed_10m;

        el.innerHTML = `
            <span class="temp">${temp}</span>
            <span class="details">Feels like ${feelsLike}°F • ${desc} • Wind: ${wind} mph</span>
        `;
        
        return { feelsLike, wind, weatherCode: code, hourly: data.hourly, fetchedAt: fetchedAtOf(res) };
    } catch (err) {
        if (retries > 0) {
            el.innerHTML = `<div class="spinner" style="width:15px; height:15px; margin: 0;"></div><span class="details" style="margin-left: 8px;">...</span>`;
            return new Promise((resolve) => {
                setTimeout(() => {
                    resolve(fetchInlineWeather(lat, lng, elementId, retries - 1));
                }, 1000);
            });
        } else {
            console.error('Weather retries exhausted:', err);
            el.innerHTML = `<span class="details" style="color:var(--danger-color)">Weather unavailable</span>`;
            return null;
        }
    }
}

async function fetchInlineTide(lat, lng, elementId) {
    const el = document.getElementById(elementId);
    if (!el) return;
    
    try {
        const safeLat = Number(lat) || 0;
        const safeLng = Number(lng) || 0;
        const url = forecastUrl('tide', safeLat, safeLng);
        const res = await fetch(url);
        if (!res.ok) throw new Error('Marine fetch failed');
        const data = await res.json();

        // data.hourly.sea_level might not be available for deeply inland coordinates
        if (!data.hourly || !data.hourly.sea_level_height_msl || data.hourly.sea_level_height_msl.every(v => v === null)) {
             el.innerHTML = `<span class="details" style="color:var(--text-muted)">No tide data (inland location)</span>`;
             return;
        }

        const times = data.hourly.time;
        const levels = data.hourly.sea_level_height_msl;
        
        const now = new Date();
        let nextLowIdx = -1;
        let isTideSafe = false;
        
        const lowTideIndices = [];
        for (let i = 1; i < times.length - 1; i++) {
            if (levels[i] <= levels[i-1] && levels[i] <= levels[i+1]) {
                lowTideIndices.push(i);
            }
        }
        
        let currentHourIdx = -1;
        for (let i = 0; i < times.length; i++) {
            if (new Date(times[i]) > now) {
                currentHourIdx = i - 1;
                if (currentHourIdx < 0) currentHourIdx = 0;
                break;
            }
        }
        
        if (currentHourIdx !== -1) {
            isTideSafe = lowTideIndices.some(lowIdx => Math.abs(currentHourIdx - lowIdx) <= userSettings.tideWindow);
            
            const futureLows = lowTideIndices.filter(idx => idx > currentHourIdx);
            if (futureLows.length > 0) {
                nextLowIdx = futureLows[0];
            }
        }
        
        if (nextLowIdx !== -1) {
            const lowTime = new Date(times[nextLowIdx]);
            let prettyTime = lowTime.toLocaleTimeString([], {hour: 'numeric'});
            el.innerHTML = `
                <span class="temp" style="font-size:1.3rem;">🌊</span>
                <span class="details" style="color: #60a5fa; font-weight: 500;">Next low tide: ${prettyTime}</span>
            `;
        } else {
            el.innerHTML = `<span class="details" style="color:var(--text-muted)">Tide data unavailable</span>`;
        }
        
        return { isTideSafe, lowTideIndices, times };
    } catch (err) {
        console.error('Tide Error', err);
        el.innerHTML = `<span class="details" style="color:var(--danger-color)">Marine data error</span>`;
        return null;
    }
}

function evaluateHourStatus(hourly, i, walk, tideData) {
    const isDaylight = hourly.is_day && hourly.is_day[i] === 1;
    if (!isDaylight) {
        return { isDaylight: false, isHourGo: false, temp: null, wind: null, wCode: null, tideDescStr: '' };
    }

    const temp = hourly.apparent_temperature ? hourly.apparent_temperature[i] : null;
    const wind = hourly.wind_speed_10m ? hourly.wind_speed_10m[i] : null;
    const wCode = hourly.weather_code ? hourly.weather_code[i] : null;

    const isTempOk = temp !== null && temp >= userSettings.tempMin && temp <= userSettings.tempMax;
    const tempMid = (userSettings.tempMin + userSettings.tempMax) / 2;
    const isBottomHalf = temp !== null && temp <= tempMid;
    const isWindOverSafety = wind !== null && wind > SAFETY_WIND_MAX;
    const isWindUnderMax = wind !== null && wind < userSettings.windMax;
    const isWindOk = !isWindOverSafety && (!isBottomHalf || isWindUnderMax);
    const isWeatherOk = !userSettings.noRain || (wCode !== null && wCode < 50);

    let isHourGo = isTempOk && isWindOk && isWeatherOk;
    let tideDescStr = "";

    if (walk && walk.isBeach) {
        if (tideData && tideData.lowTideIndices && tideData.times) {
            const timeStr = hourly.time ? hourly.time[i] : null;
            const tideIdx = timeStr ? tideData.times.indexOf(timeStr) : -1;
            if (tideIdx !== -1) {
                const isTideValid = tideData.lowTideIndices.some(lowIdx => Math.abs(tideIdx - lowIdx) <= userSettings.tideWindow);
                if (!isTideValid) {
                    isHourGo = false;
                    tideDescStr = " • High Tide";
                } else {
                    tideDescStr = " • Low Tide";
                }
            } else {
                isHourGo = false;
                tideDescStr = " • Tide Unavailable";
            }
        } else {
            isHourGo = false;
            tideDescStr = " • Tide Unavailable";
        }
    }

    return { isDaylight: true, isHourGo, temp, wind, wCode, tideDescStr };
}

async function evaluateWalkStatus(walk, li) {
    const weatherData = await fetchInlineWeather(walk.lat, walk.lng, `weather-${walk.id}`);
    if (weatherData) weatherCache[walk.id] = weatherData;
    
    let tideData = null;
    if (walk.isBeach) {
        tideData = await fetchInlineTide(walk.lat, walk.lng, `tide-${walk.id}`);
        if (tideData) tideCache[walk.id] = tideData;
    }

    if (!weatherData) return false;

    // Default unassigned order
    li.style.order = 3;
    li.classList.remove('walk-go', 'walk-nogo');

    if (weatherData) {
        let isGo = true;
        
        // Rule: Feels like temperature is between settings boundaries
        if (weatherData.feelsLike < userSettings.tempMin || weatherData.feelsLike > userSettings.tempMax) isGo = false;
        
        // Rule: Wind speed is below max settings only if temperature is in the bottom half of the specified range
        const tempMid = (userSettings.tempMin + userSettings.tempMax) / 2;
        const isBottomHalf = weatherData.feelsLike <= tempMid;
        if (isBottomHalf && weatherData.wind >= userSettings.windMax) isGo = false;
        
        // Rule: Max safety wind speed (30 mph) in effect for the full temperature range
        if (weatherData.wind > SAFETY_WIND_MAX) isGo = false;
        
        // Rule: It should not be raining per settings
        if (userSettings.noRain && weatherData.weatherCode >= 50) isGo = false;

        // Rule: If it's a beach walk, the tide should be low or incoming currently
        if (walk.isBeach) {
            if (!tideData || !tideData.isTideSafe) isGo = false;
        }

        if (isGo) {
            li.classList.add('walk-go');
            li.style.order = 1;
            checkAndSendGoNotification(walk);
        } else {
            li.classList.add('walk-nogo');
            li.style.order = 2;
        }

        if (weatherData.hourly && weatherData.hourly.time) {
            const hourly = weatherData.hourly;
            const daysOfWeek = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
            
            const dayStatusMap = {};
            const orderedDates = [];
            
            for (let i = 0; i < hourly.time.length; i++) {
                const timeStr = hourly.time[i];
                const dateStr = timeStr.substring(0, 10);
                
                if (!dayStatusMap.hasOwnProperty(dateStr)) {
                    dayStatusMap[dateStr] = false;
                    orderedDates.push(dateStr);
                }
                
                if (dayStatusMap[dateStr]) continue;
                
                const hourStatus = evaluateHourStatus(hourly, i, walk, tideData);
                if (!hourStatus.isDaylight) continue;
                
                if (hourStatus.isHourGo) {
                    dayStatusMap[dateStr] = true;
                }
            }
            
            let forecastHtml = `<div class="forecast-row">`;
            const renderDays = Math.min(7, orderedDates.length);
            for (let j = 0; j < renderDays; j++) {
                const dateStr = orderedDates[j];
                const dateObj = new Date(dateStr + "T00:00:00");
                const dayName = daysOfWeek[dateObj.getDay()];
                const tintClass = dayStatusMap[dateStr] ? 'forecast-go' : 'forecast-nogo';
                forecastHtml += `<div class="forecast-badge ${tintClass}">${dayName}</div>`;
            }
            forecastHtml += `</div>`;
            
            let forecastContainer = li.querySelector('.forecast-container');
            if (!forecastContainer) {
                forecastContainer = document.createElement('div');
                forecastContainer.className = 'forecast-container';
                li.appendChild(forecastContainer);
            }
            forecastContainer.innerHTML = forecastHtml;
        }
        
        return true;
    }
}

// --- UI & Event Listeners ---
function setupEventListeners() {
    settingsBackBtn.addEventListener('click', async () => {
        saveSettings();
        settingsView.classList.add('hidden');
        listView.classList.remove('hidden');
        await renderWalks();
    });

    manageDataBtn.addEventListener('click', () => {
        settingsView.classList.add('hidden');
        dataView.classList.remove('hidden');
    });

    dataBackBtn.addEventListener('click', () => {
        dataView.classList.add('hidden');
        settingsView.classList.remove('hidden');
    });

    form.addEventListener('submit', handleFormSubmit);
    cancelBtn.addEventListener('click', () => {
        resetForm();
        showListView();
    });
    addWalkBtn.addEventListener('click', () => {
        resetForm();
        showEditorView();
        if (map) {
            map.locate({setView: true, maxZoom: 14});
        }
    });

    infoBackBtn.addEventListener('click', () => {
        infoView.classList.add('hidden');
        listView.classList.remove('hidden');
    });

    let deleteConfirm = false;
    editorDeleteBtn.addEventListener('click', async () => {
        if (!editingId) return; // Should not happen

        if (!deleteConfirm) {
            editorDeleteBtn.textContent = 'Sure?';
            deleteConfirm = true;
            
            // Reset back to normal after 3 seconds
            setTimeout(() => {
                if (editorDeleteBtn.isConnected) {
                    deleteConfirm = false;
                    editorDeleteBtn.textContent = 'Delete';
                }
            }, 3000);
        } else {
            // Confirmed delete
            await deleteWalk(editingId);
            resetForm();
            await renderWalks();
            showListView();
            deleteConfirm = false; // reset for next time
            editorDeleteBtn.textContent = 'Delete';
        }
    });

    // --- Data Management UI Events ---
    const exportBtn = document.getElementById('export-btn');
    const importBtn = document.getElementById('import-btn');
    const importFile = document.getElementById('import-file');
    const deleteAllBtn = document.getElementById('delete-all-btn');



    exportBtn.addEventListener('click', async () => {
        const walks = await getAllWalks();
        const exportData = {
            version: APP_VERSION,
            settings: userSettings,
            walks: walks
        };
        const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.setAttribute("href", url);
        anchor.setAttribute("download", `walk_planner_backup_${new Date().toISOString().split('T')[0]}.json`);
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        URL.revokeObjectURL(url);
    });

    importBtn.addEventListener('click', () => importFile.click());

    importFile.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (!file) return;
        
        const reader = new FileReader();
        reader.onload = async (event) => {
            try {
                const importedData = JSON.parse(event.target.result);
                
                // 1. Wipe current walk data as requested
                await clearAllWalks();

                let walksToImport = [];
                
                // 2. Detect Format
                if (importedData.walks && Array.isArray(importedData.walks)) {
                    // NEW Consolidated Format
                    walksToImport = importedData.walks;
                    
                    if (importedData.settings && typeof importedData.settings === 'object') {
                        const s = importedData.settings;
                        if (s.tempMin !== undefined) userSettings.tempMin = Number(s.tempMin) || 68;
                        if (s.tempMax !== undefined) userSettings.tempMax = Number(s.tempMax) || 80;
                        if (s.windMax !== undefined) userSettings.windMax = Number(s.windMax) || 15;
                        if (s.tideWindow !== undefined) userSettings.tideWindow = parseInt(s.tideWindow, 10) || 2;
                        if (s.noRain !== undefined) userSettings.noRain = Boolean(s.noRain);
                        if (s.allowNotifications !== undefined) userSettings.allowNotifications = Boolean(s.allowNotifications);
                        localStorage.setItem('walkSettings', JSON.stringify(userSettings));
                        await syncSettingsToServer();
                        loadSettings(); // Refresh UI with imported settings
                    }
                } else if (Array.isArray(importedData)) {
                    // LEGACY Format (just an array of walks)
                    walksToImport = importedData;
                } else {
                    throw new Error("Invalid backup format");
                }

                // 3. Import walks
                for (const walk of walksToImport) {
                    if (!walk || typeof walk !== 'object') continue;
                    const cleanWalk = {
                        name: String(walk.name || 'Unnamed Walk').substring(0, 100),
                        isBeach: Boolean(walk.isBeach),
                        lat: Number(walk.lat) || 0,
                        lng: Number(walk.lng) || 0,
                        updatedAt: Number(walk.updatedAt) || Date.now()
                    };
                    await addWalk(cleanWalk);
                }

                await renderWalks();
                alert("Backup data restored successfully!");
            } catch (err) {
                console.error(err);
                alert("Error importing backup data. Ensure the file is a valid JSON backup.");
            }
            importFile.value = ''; // reset so we can upload same file again if desired
        };
        reader.readAsText(file);
    });

    let deleteAllConfirm = false;
    deleteAllBtn.addEventListener('click', async () => {
        if (!deleteAllConfirm) {
            deleteAllBtn.textContent = 'Are you sure?';
            deleteAllConfirm = true;
            setTimeout(() => {
                if (deleteAllBtn.isConnected) {
                    deleteAllConfirm = false;
                    deleteAllBtn.textContent = 'Delete all walks and settings';
                }
            }, 3000);
        } else {
            // Wipe everything
            await clearAllWalks();
            localStorage.removeItem('walkSettings');
            await syncSettingsToServer(true);
            
            // Reset state to defaults
            userSettings = {
                tempMin: 68,
                tempMax: 80,
                windMax: 15,
                tideWindow: 2,
                noRain: true,
                allowNotifications: false
            };
            loadSettings(); // Reload UI with defaults
            
            await renderWalks();
            deleteAllConfirm = false;
            deleteAllBtn.textContent = 'Delete all walks and settings';
            alert("All walks and settings have been cleared.");
            
            // Return to settings
            dataView.classList.add('hidden');
            listView.classList.remove('hidden');
        }
    });
}

function showListView() {
    editorView.classList.add('hidden');
    listView.classList.remove('hidden');
}

function showEditorView() {
    listView.classList.add('hidden');
    editorView.classList.remove('hidden');
    if (map) {
        setTimeout(() => map.invalidateSize(), 10);
    }
}

async function handleFormSubmit(e) {
    e.preventDefault();

    if (!currentLatLng) {
        alert("Please click on the map to set a location for your walk.");
        return;
    }

    const walkData = {
        name: nameInput.value.trim(),
        isBeach: isBeachInput.checked,
        lat: currentLatLng.lat,
        lng: currentLatLng.lng,
        updatedAt: Date.now()
    };

    if (editingId) {
        walkData.id = editingId;
        await updateWalk(walkData);
    } else {
        await addWalk(walkData);
    }

    resetForm();
    await renderWalks();
    showListView();
}

function resetForm() {
    form.reset();
    isBeachInput.checked = false;
    editingId = null;
    currentLatLng = null;
    latDisplay.textContent = 'Lat: --';
    lngDisplay.textContent = 'Lng: --';
    if (marker) {
        map.removeLayer(marker);
        marker = null;
    }
    saveBtn.textContent = 'Save';
    editorDeleteBtn.classList.add('hidden');
    editorDeleteBtn.textContent = 'Delete';
}

async function renderWalks() {
    walksList.innerHTML = '';
    const walks = await getAllWalks();

    // Sort by newest first
    walks.sort((a, b) => b.updatedAt - a.updatedAt);

    if (walks.length === 0) {
        walksList.innerHTML = '<li style="color:var(--text-muted);font-size:0.9rem;text-align:center;">No walks saved yet. Click Add New Walk!</li>';
        renderGlobalFetchTracker();
        return;
    }

    const networkPromises = [];

    walks.forEach((walk, index) => {
        const li = document.createElement('li');
        li.className = 'walk-item';
        
        let tideHtml = '';
        if (walk.isBeach) {
            tideHtml = `
            <div class="inline-weather" id="tide-${walk.id}" style="margin-top: 4px; padding-top:4px; border:none; min-height:30px;">
                <div class="spinner" style="width:15px; height:15px; margin: 0;"></div><span class="details" style="margin-left: 8px;">Loading tide...</span>
            </div>`;
        }

        li.innerHTML = `
            <div class="walk-item-header">
                <span class="walk-title">${escapeHTML(walk.name)}</span>
            </div>
            <div class="inline-weather" id="weather-${walk.id}">
                <div class="spinner"></div><span class="details">Loading weather...</span>
            </div>
            ${tideHtml}
        `;

        li.addEventListener('click', (e) => {
            // Prevent interference if we click inside something heavily nested
            e.stopPropagation();
            openInformationView(walk);
        });

        walksList.appendChild(li);
        
        // Stagger requests to avoid Open-Meteo rate limiting (approx 200ms per walk)
        const delay = index * 200;
        const delayedEvaluation = new Promise(resolve => {
            setTimeout(() => resolve(evaluateWalkStatus(walk, li)), delay);
        });
        networkPromises.push(delayedEvaluation);
    });
    
    // Evaluate orchestrated network states across the entire domain!
    const results = await Promise.all(networkPromises);
    forceForecastRefresh = false;
    if (!results.includes(false) && results.length > 0) {
        // Show the age of the oldest data on screen (server mode: when the server got it).
        const times = walks.map(w => weatherCache[w.id] && weatherCache[w.id].fetchedAt).filter(Boolean);
        lastFetchTime = times.length ? new Date(Math.min(...times.map(t => t.getTime()))) : new Date();
    }
    renderGlobalFetchTracker();
}

async function triggerGlobalUpdate(event) {
    // A click on [Update] asks for fresh data; the timer just re-reads the server's cache.
    if (event) forceForecastRefresh = true;
    const tracker = document.getElementById('global-fetch-tracker');
    if (tracker) tracker.innerHTML = `Executing synchronization...`;
    await renderWalks();
}

function renderGlobalFetchTracker() {
    const tracker = document.getElementById('global-fetch-tracker');
    if (!tracker) return;
    if (lastFetchTime) {
        const tStr = lastFetchTime.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        tracker.innerHTML = `Last fetched: ${tStr} <span style="font-weight:700; color:var(--text-main); margin-left: 5px;">[Update]</span>`;
    } else {
        tracker.innerHTML = `Network pending... <span style="font-weight:700; color:var(--text-main); margin-left: 5px;">[Update]</span>`;
    }
}

function startEditing(walk) {
    editingId = walk.id;
    nameInput.value = walk.name;
    isBeachInput.checked = walk.isBeach || false;
    
    saveBtn.textContent = 'Save';
    editorDeleteBtn.classList.remove('hidden');
    showEditorView();

    // Delay the map targeting until after the view is unhidden to prevent offset bugs
    setTimeout(() => {
        if (map) {
            setMapLocation(walk.lat, walk.lng, true);
        }
    }, 20);
}

function escapeHTML(str) {
    if (typeof str !== 'string') return '';
    return str.replace(/[&<>"']/g, function(m) {
        switch (m) {
            case '&': return '&amp;';
            case '<': return '&lt;';
            case '>': return '&gt;';
            case '"': return '&quot;';
            case "'": return '&#039;';
            default: return m;
        }
    });
}

function resetViewScroll() {
    const panel = infoView.querySelector('.info-panel');
    if (panel) panel.scrollTop = 0;
    if (forecastLog) forecastLog.scrollTop = 0;
}

function openInformationView(walk) {
    listView.classList.add('hidden');
    infoView.classList.remove('hidden');
    
    // Initial reset
    resetViewScroll();
    
    infoTitle.textContent = walk.name;
    infoEditBtn.onclick = () => {
        infoView.classList.add('hidden');
        startEditing(walk);
    };

    const wData = weatherCache[walk.id];
    const tData = tideCache[walk.id];
    
    if (wData) {
        const desc = wmoCodes[wData.weatherCode] || 'Unknown';
        let tideStr = walk.isBeach ? (tData && tData.isTideSafe !== undefined ? `<br>Tide constraint: ${tData.isTideSafe ? 'Safe' : 'Unfavorable'}` : `<br>Tide pending...`) : '';
        infoCurrentBody.innerHTML = `
            <div style="font-size: 1.1rem; font-weight: 600;">Feels like ${wData.feelsLike}°F</div>
            <div style="color: var(--text-muted); font-size: 0.85rem; margin-top: 4px;">Wind: ${wData.wind} mph • ${desc} ${tideStr}</div>
        `;

        if (wData.hourly && wData.hourly.time) {
            const hourly = wData.hourly;
            const daysOfWeek = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
            let currentDayStr = "";
            let htmlAssembler = "";
            let currentDayDetailsHtml = "";
            
            for (let i = 0; i < hourly.time.length; i++) {
                const hourStatus = evaluateHourStatus(hourly, i, walk, tData);
                if (!hourStatus.isDaylight) continue; // Skip non-daylight hours entirely
                
                const timeStr = hourly.time[i]; 
                const dateStr = timeStr.substring(0, 10);
                
                if (dateStr !== currentDayStr) {
                    if (currentDayStr !== "") {
                        htmlAssembler += `</div>`;
                        htmlAssembler += `<button class="detail-btn" onclick="toggleDailyDetails(this)">Detail</button>`;
                        htmlAssembler += `<div class="daily-detailed-list hidden">${currentDayDetailsHtml}</div>`;
                        htmlAssembler += `</div>`;
                        currentDayDetailsHtml = "";
                    } 
                    const dateObj = new Date(dateStr + "T00:00:00");
                    const fullDayName = `${daysOfWeek[dateObj.getDay()]}, ${dateObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
                    
                    let tideLabelHtml = '';
                    if (walk.isBeach && tData && tData.lowTideIndices) {
                        const dayLowTides = [];
                        tData.lowTideIndices.forEach(idx => {
                            const tStr = tData.times[idx];
                            if (tStr.startsWith(dateStr)) {
                                const wIdx = hourly.time.indexOf(tStr);
                                if (wIdx !== -1 && hourly.is_day[wIdx] === 1) {
                                    const tideTime = new Date(tStr);
                                    let prettyTide = tideTime.toLocaleTimeString([], {hour: 'numeric', minute:'2-digit'});
                                    dayLowTides.push(prettyTide);
                                }
                            }
                        });
                        
                        if (dayLowTides.length > 0) {
                            tideLabelHtml = `<span class="day-tide-label">Low Tide: ${dayLowTides.join(', ')}</span>`;
                        } else {
                            tideLabelHtml = `<span class="day-tide-label">No Daylight Low Tide</span>`;
                        }
                    }
                    
                    htmlAssembler += `<div class="day-group"><h3><span>${fullDayName}</span>${tideLabelHtml}</h3><div class="hour-pill-container">`;
                    currentDayStr = dateStr;
                }
                
                const { isHourGo, temp, wind, wCode, tideDescStr } = hourStatus;
                const tintClass = isHourGo ? 'hour-go' : 'hour-nogo';

                const hourDateObj = new Date(timeStr);
                let hourNum = hourDateObj.getHours() % 12;
                if (hourNum === 0) hourNum = 12;
                const compactTime = hourNum.toString();
                
                htmlAssembler += `<div class="hour-pill ${tintClass}">${compactTime}</div>`;
                
                const codeDesc = wmoCodes[wCode] || 'Clear';
                const prettyStr = hourDateObj.toLocaleTimeString([], {hour: 'numeric'});
                
                currentDayDetailsHtml += `
                    <div class="hour-record ${tintClass}">
                        <div class="hour-time">${prettyStr}</div>
                        <div class="hour-details">
                            <span>${Math.round(temp)}°F • ${Math.round(wind)}mph • ${codeDesc}${tideDescStr}</span>
                        </div>
                    </div>
                `;
            }
            if (currentDayStr !== "") {
                htmlAssembler += `</div>`;
                htmlAssembler += `<button class="detail-btn" onclick="toggleDailyDetails(this)">Detail</button>`;
                htmlAssembler += `<div class="daily-detailed-list hidden">${currentDayDetailsHtml}</div>`;
                htmlAssembler += `</div>`;
            }
            forecastLog.innerHTML = htmlAssembler;
            resetViewScroll();
        } else {
            forecastLog.innerHTML = `<p style="color:var(--text-muted);">Forecast calculating...</p>`;
            resetViewScroll();
        }
    } else {
        infoCurrentBody.innerHTML = `<p style="color:var(--text-muted);">Calculating live conditions...</p>`;
        forecastLog.innerHTML = `<p style="color:var(--text-muted);">Calculating live forecasts...</p>`;
        resetViewScroll();
    }

    // Double RAF safety reset to ensure layout is complete and browser scroll restoration is bypassed
    requestAnimationFrame(() => {
        requestAnimationFrame(resetViewScroll);
    });
}

// UI details accordion handler
function toggleDailyDetails(btn) {
    const targetList = btn.nextElementSibling;
    const isCurrentlyHidden = targetList.classList.contains('hidden');
    
    // Auto collapse all other days explicitly
    document.querySelectorAll('.daily-detailed-list').forEach(list => list.classList.add('hidden'));
    document.querySelectorAll('.detail-btn').forEach(b => b.textContent = 'Detail');
    
    if (isCurrentlyHidden) {
        targetList.classList.remove('hidden');
        btn.textContent = 'Hide Details';
    }
}

// Start
document.addEventListener('DOMContentLoaded', initApp);

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        escapeHTML, fetchInlineWeather, evaluateWalkStatus, evaluateHourStatus, initDB, addWalk, updateWalk, deleteWalk, getAllWalks, clearAllWalks, saveSettings, loadSettings, userSettings, initApp, initMap, fetchInlineTide, SAFETY_WIND_MAX
    };
}
